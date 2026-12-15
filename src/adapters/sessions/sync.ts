import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { Fault, inputDigest, requireThat, uuid } from '../../domain/records.js'
import { clearText, task, type ParserContext, type SessionBatch } from '../../domain/session.js'
import { current, type Binding } from '../../store/bindings.js'
import { derive, evidence } from '../../store/episodes.js'
import { RecallDrift, stamp } from '../../store/recall-catalog.js'
import { transaction } from '../../store/session-index.js'
import { advanceCursor, checkpoint, checkStoredPrefix, importSession, previewSession, storeSession, type PreviewOverlay } from '../../store/sessions.js'
import { discoverEntries } from './discover.js'
import { activeSyncWithProof, blockedSources, createActiveGuard, emptySources, enableSync, saveSyncState, type SyncSourceStatus, type SyncState, type TrackedFile } from './sync-state.js'
import { reconcileAgy } from './agy-sync.js'
import { scheduledTarget } from './schedule.js'
export { enableSync, syncStatus, pauseSync, disableSync } from './sync-state.js'
import { readIncremental, readSource, type IncrementalCheckpoint } from './read.js'
import {
  confirmBoundary, reconcileBoundaries, recordPendingBoundary,
  type BoundaryStage, type HeldRange, type BoundaryFailure, type RecoveredBoundaryEvent, type SessionTerminalHint
} from './boundary.js'
export { reconcileBoundaries } from './boundary.js'

const DEFAULT_BUSY_TIMEOUT_MS = 2000
const SCHEDULED_BUSY_TIMEOUT_MS = 100

export type SyncStage =
  | 'before_session_commit'
  | 'before_collection_state_save'
  | 'before_derivation_state_save'
  | BoundaryStage

export type SyncHooks = {
  onStage?: (stage: SyncStage) => void
}

const integer=z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative())
const options=z.union([
  z.strictObject({boundary:z.enum(['switch','end','idle']),task:task.refine(clearText),
    from:integer,ids:z.array(uuid).min(1).max(12)}),
  z.strictObject({interval:integer.pipe(z.number().min(1).max(3600)),
    cycles:integer.pipe(z.number().min(2).max(86400))}),
  z.strictObject({})
])
const runOptions=z.union([
  z.strictObject({source:z.string().min(1).optional(),dryRun:z.boolean().optional(),
    idleMs:z.number().int().positive().optional(),now:z.number().int().positive().optional(),
    interval:integer.pipe(z.number().min(1).max(3600)),cycles:integer.pipe(z.number().min(2).max(86400))}),
  z.strictObject({source:z.string().min(1).optional(),dryRun:z.boolean().optional(),
    idleMs:z.number().int().positive().optional(),now:z.number().int().positive().optional()})
])

function candidatePriority(source:string) {
  if (source==='codex_jsonl' || source==='claude' || source==='qwen') return 0
  if (source==='claude_subagents' || source==='qwen_subagents') return 1
  if (source==='codex_archive_jsonl') return 2
  if (source==='codex_zst') return 3
  if (source==='codex_archive_zst') return 4
  return 5
}

export async function startSync(binding:Binding,source:string,apply?:string) {
  const plan=enableSync(binding,source,apply,true)
  if (plan.status==='preview') return plan
  return {...plan,run:await runSync(binding,{source},'start')}
}

export async function runSync(binding:Binding,raw:object={},trigger:'start'|'manual'|'scheduled'='manual',hooks?:SyncHooks) {
  const startedAt=performance.now()
  const parsed=runOptions.safeParse(Object.fromEntries(Object.entries(raw).filter(([,v])=>v!==undefined)))
  requireThat(parsed.success)
  const config=parsed.data
  const cycles='cycles' in config ? config.cycles : 1
  const interval='interval' in config ? config.interval : 0
  const dryRun=!!config.dryRun
  const scheduled=trigger==='scheduled'
  const busyTimeoutMs=scheduled?SCHEDULED_BUSY_TIMEOUT_MS:DEFAULT_BUSY_TIMEOUT_MS

  let totalAdded=0,totalDeferred=0,totalHeld=0,totalExcluded=0,totalUnchanged=0
  let readBytes=0,incrementalReads=0,fullReads=0,fallbacks=0
  let boundariesRecovered=0,boundariesAlreadyConfirmed=0,boundariesSkippedNoEvidence=0,boundariesConflicts=0
  const proposals:string[]=[]
  let heldRanges:HeldRange[]=[]
  let boundaryFailed:BoundaryFailure[]=[]
  let boundaryEvents:RecoveredBoundaryEvent[]=[]
  const storedSessions=new Set<string>()
  const dryRunOverlay:PreviewOverlay|undefined=dryRun?new Map():undefined
  let blocked=blockedSources(binding)
  let lastSources:Record<string,SyncSourceStatus>=emptySources([],blocked)
  let lastScopeDigest:string|null=null
  let cyclesRun=0
  let yielded=false

  for (let cycle=0;cycle<cycles;cycle++) {
    if (cycle>0) await wait(interval*1000)
    const active=activeSyncWithProof(binding,config.source)
    const saved=active.state
    const manifestProof=active.manifest
    if (scheduled) requireThat(saved.schedule?.target===scheduledTarget(binding),'SCHEDULE_DISABLED',3)
    const guard=createActiveGuard(binding,saved,manifestProof)
    lastScopeDigest=saved.scope_digest!
    blocked=blockedSources(binding,saved)
    const candidates=discoverEntries(saved.entries).sort((a,b)=>
      candidatePriority(a.source)-candidatePriority(b.source) || b.bytes-a.bytes || a.file_key.localeCompare(b.file_key))
    const now=new Date().toISOString()
    const nextFiles:Record<string,TrackedFile>={}
    const sources=emptySources(saved.entries,blocked,saved.sources)
    const syncedSessionsBySource=new Map<string,Set<string>>()
    const partialSessionsBySource=new Map<string,Set<string>>()
    let cycleAdded=0,cycleDeferred=0,cycleHeld=0,cycleExcluded=0,cycleUnchanged=0

    const recordSourceSession=(bucket:Map<string,Set<string>>,source:string,sessionKey:string)=>{
      const set=bucket.get(source)??new Set<string>()
      set.add(sessionKey)
      bucket.set(source,set)
    }

    const finalizeYield=(persistCollection:boolean,collectedBase?:SyncState)=>{
      for (const [src,set] of syncedSessionsBySource) sources[src]!.synced_sessions=set.size
      for (const [src,set] of partialSessionsBySource) sources[src]!.partial_sessions=set.size
      if (!dryRun) {
        if (collectedBase) {
          try {
            saveSyncState(binding,{
              ...collectedBase,
              collection:collectedBase.collection?{...collectedBase.collection,status:'partial'}:collectedBase.collection,
              derivation:{
                status:'pending',failed:0,recovered:0,conflicts:0,reasons:['CONTENTION_YIELD'],
                last_success_at:saved.derivation?.last_success_at
              }
            },collectedBase,true,{busyTimeoutMs:0,manifestProof})
          } catch (error) {
            if (!(error instanceof Fault) || !['BUSY','SYNC_PAUSED','SYNC_DISABLED','SCOPE_CHANGED','SYNC_STATE_CHANGED','UNBOUND'].includes(error.code)) {
              throw error
            }
          }
        } else if (persistCollection) {
          for (const [fk,tf] of Object.entries(saved.files)) {
            if (!(fk in nextFiles)) nextFiles[fk]=tf
          }
          try {
            saveSyncState(binding,{
              ...saved,
              updated_at:now,
              last_run_at:now,
              ...(saved.schedule && scheduled?{schedule:{...saved.schedule,last_invocation_at:now}}:{}),
              collection:{status:'partial',added_events:cycleAdded,held:cycleHeld,partial:Math.max(1,cycleDeferred),trigger},
              derivation:{status:'pending',failed:0,recovered:0,conflicts:0,reasons:['CONTENTION_YIELD'],
                last_success_at:saved.derivation?.last_success_at},
              sources,
              files:nextFiles
            },saved,true,{busyTimeoutMs:0,manifestProof})
          } catch (error) {
            if (!(error instanceof Fault) || !['BUSY','SYNC_PAUSED','SYNC_DISABLED','SCOPE_CHANGED','SYNC_STATE_CHANGED','UNBOUND'].includes(error.code)) {
              throw error
            }
          }
        }
      }
      totalAdded+=cycleAdded
      totalDeferred+=cycleDeferred
      totalHeld+=cycleHeld
      totalExcluded+=cycleExcluded
      totalUnchanged+=cycleUnchanged
      lastSources=sources
      cyclesRun++
      yielded=true
    }

    const agy=await reconcileAgy(binding,saved,candidates.filter(item=>item.host==='agy'),dryRun,dryRunOverlay,{
      checkApproval:guard,
      busyTimeoutMs,
      yieldOnBusy:scheduled,
      beforeSessionCommit:()=>hooks?.onStage?.('before_session_commit')
    })
    readBytes+=agy.bytes
    fullReads+=agy.reads
    cycleAdded+=agy.added
    for (const id of agy.stored) storedSessions.add(id)
    for (const file of agy.files) {
      nextFiles[file.file_key]=file
      const stats=sources[file.source]!
      stats.files++
      if (file.status==='synced') {
        recordSourceSession(syncedSessionsBySource,file.source,file.session_key!)
        if (!dryRun) stats.last_success_at=now
      } else if (file.status==='excluded') cycleExcluded++
      else if (file.status==='partial') {
        cycleDeferred++
        stats.last_error=file.reason
        if (file.session_key) recordSourceSession(partialSessionsBySource,file.source,file.session_key)
      } else if (file.status==='held') {
        cycleHeld++
        stats.held_files++
        stats.last_error=file.reason
      }
    }
    if (agy.yielded) {
      finalizeYield(true)
      break
    }

    let collectionYielded=false
    for (const item of candidates) {
      if (item.host==='agy') continue
      const prior=saved.files[item.file_key]
      const srcStats=sources[item.source]!
      if (!item.unavailable) srcStats.files++

      if (item.reason) {
        nextFiles[item.file_key]={
          file_key:item.file_key,host:item.host,source:item.source,mark:item.mark,
          status:'held',reason:item.reason
        }
        srcStats.held_files++
        srcStats.last_error=item.reason
        cycleHeld++
        continue
      }

      // Fast path 1: unchanged synced file -> 0 bytes read.
      if (prior && prior.status==='synced' && prior.mark===item.mark && prior.session_key) {
        let sessionState:ReturnType<typeof checkpoint>
        try {
          sessionState=checkpoint(binding,prior.session_key,busyTimeoutMs)
        } catch (error) {
          if (scheduled && error instanceof Fault && error.code==='BUSY') {
            cycleDeferred++
            srcStats.last_error='CONTENTION_YIELD'
            nextFiles[item.file_key]={...prior,status:'partial',reason:'CONTENTION_YIELD'}
            recordSourceSession(partialSessionsBySource,prior.source,prior.session_key)
            collectionYielded=true
            break
          }
          throw error
        }
        if (sessionState?.excluded) {
          nextFiles[item.file_key]={...prior,status:'excluded',reason:'EXCLUDED',cursor:undefined,parser:undefined}
          cycleExcluded++
          continue
        }
        if (sessionState && sessionState.count>0) {
          nextFiles[item.file_key]=prior
          recordSourceSession(syncedSessionsBySource,prior.source,prior.session_key)
          cycleUnchanged++
          continue
        }
      }

      // Fast path 2: plain JSONL with verified persisted checkpoint + parser context.
      let incCheckpoint:IncrementalCheckpoint|undefined
      const isCompressed=/\.jsonl\.zst$/i.test(item.path)
      if (!isCompressed && prior && prior.cursor?.format==='jsonl' && prior.parser &&
          prior.session_key && prior.next!==undefined) {
        const sessionKey=prior.session_key
        // A previous copy in this cycle can advance the preview without moving the stored cursor.
        const previewAdvanced=dryRunOverlay?.has(sessionKey) &&
          [...syncedSessionsBySource.values()].some(keys=>keys.has(sessionKey))
        let sessionState:ReturnType<typeof checkpoint>|undefined
        try {
          sessionState=previewAdvanced ? undefined : checkpoint(binding,sessionKey,busyTimeoutMs)
        } catch (error) {
          if (scheduled && error instanceof Fault && error.code==='BUSY') {
            cycleDeferred++
            srcStats.last_error='CONTENTION_YIELD'
            nextFiles[item.file_key]={...prior,status:'partial',reason:'CONTENTION_YIELD'}
            recordSourceSession(partialSessionsBySource,prior.source,sessionKey)
            collectionYielded=true
            break
          }
          throw error
        }
        if (sessionState && !sessionState.excluded && sessionState.cursor?.format==='jsonl' &&
            sessionState.cursor.position===prior.cursor.position &&
            sessionState.cursor.fingerprint===prior.cursor.fingerprint &&
            sessionState.next===prior.next) {
          incCheckpoint={cursor:prior.cursor,parser:prior.parser,start:prior.next,fileIdHash:prior.file_id_hash}
        }
      }

      let result:Awaited<ReturnType<typeof readIncremental>>|undefined
      let readError:Fault|undefined
      for (let attempt=0;attempt<2;attempt++) {
        try {
          result=await readIncremental(binding,item.host,item.path,incCheckpoint)
          readError=undefined
          break
        } catch (error) {
          if (error instanceof Fault && error.code==='SOURCE_CHANGED' && error.exit===2) {
            readError=error
            continue
          }
          if (error instanceof Fault && error.exit===2) {
            readError=error
            break
          }
          throw error
        }
      }

      if (readError || !result) {
        const code=readError?.code??'SOURCE_READ_FAILED'
        // Shared host roots routinely contain sessions from other projects.
        if (code==='PROJECT_MISMATCH') {
          cycleExcluded++
          nextFiles[item.file_key]={file_key:item.file_key,host:item.host,source:item.source,
            mark:item.mark,status:'excluded',reason:code}
          continue
        }
        if (code==='SOURCE_CHANGED' && readError?.exit===2) {
          // Concurrent append mid-read: defer without advancing confirmed cursor.
          cycleDeferred++
          nextFiles[item.file_key]=prior
            ? {...prior,status:'partial',reason:'CONCURRENT_WRITE'}
            : {file_key:item.file_key,host:item.host,source:item.source,mark:item.mark,status:'partial',reason:'CONCURRENT_WRITE'}
          if (prior?.session_key) recordSourceSession(partialSessionsBySource,item.source,prior.session_key)
          continue
        }
        cycleHeld++
        srcStats.held_files++
        srcStats.last_error=code
        nextFiles[item.file_key]={
          ...(prior??{}),file_key:item.file_key,host:item.host,source:item.source,
          mark:item.mark,status:'held',reason:code
        }
        continue
      }

      readBytes+=result.metrics.read_bytes
      if (result.metrics.mode==='incremental') incrementalReads++
      else fullReads++
      if (result.metrics.fallback_reason && result.metrics.fallback_reason!=='NO_CHECKPOINT' &&
          result.metrics.fallback_reason!=='NON_JSONL') {
        fallbacks++
      }

      // Subagent classification refinement (same rule as batch.ts).
      let sourceCategory=item.source
      if ((item.host==='claude'||item.host==='qwen') &&
          (result.parser?.child || result.batch?.events.some(e=>e.parent_session_id||e.parent_session_key))) {
        sourceCategory=item.host+'_subagents'
        if (sourceCategory!==item.source) {
          srcStats.files--
          sources[sourceCategory]!.files++
        }
      }
      const catStats=sources[sourceCategory]!

      if (result.unknownParent) {
        cycleHeld++
        catStats.held_files++
        catStats.last_error='PARENT_UNKNOWN'
        nextFiles[item.file_key]={
          ...(prior??{}),file_key:item.file_key,host:item.host,source:sourceCategory,
          mark:item.mark,session_key:result.session_key,status:'held',reason:'PARENT_UNKNOWN'
        }
        continue
      }

      if (!result.report.terminal_turn) {
        cycleDeferred++
        recordSourceSession(partialSessionsBySource,sourceCategory,result.session_key)
        nextFiles[item.file_key]={
          file_key:item.file_key,host:item.host,source:sourceCategory,
          mark:prior?.mark??item.mark,
          ...(prior?.file_id_hash?{file_id_hash:prior.file_id_hash}:{}),
          session_key:result.session_key,
          status:'partial',reason:'INCOMPLETE_TURN',
          ...(prior?.cursor?{cursor:prior.cursor}:{}),
          ...(prior?.next!==undefined?{next:prior.next}:{}),
          ...(prior?.parser?{parser:prior.parser}:{}),
          ...(prior?.last_synced_at?{last_synced_at:prior.last_synced_at}:{})
        }
        continue
      }

      const writeOpts={
        busyTimeoutMs,
        beforeCommit:()=>hooks?.onStage?.('before_session_commit')
      }
      try {
        if (result.batch) {
          const savedResult=dryRun
            ? previewSession(binding,result.batch,dryRunOverlay)
            : storeSession(binding,result.batch,result.parser,guard,writeOpts)
          if (savedResult.status==='excluded') {
            cycleExcluded++
            nextFiles[item.file_key]={
              file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
              session_key:result.session_key,status:'excluded',reason:'EXCLUDED'
            }
            continue
          }
          if (savedResult.added>0) {
            cycleAdded+=savedResult.added
            if (!dryRun) storedSessions.add(result.session_key)
          }
          const confirmed=dryRun?undefined:checkpoint(binding,result.session_key,busyTimeoutMs)
          nextFiles[item.file_key]=dryRun
            ? {file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
                session_key:result.session_key,status:'synced'}
            : {
                file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
                file_id_hash:result.fileIdHash,session_key:result.session_key,status:'synced',
                cursor:result.cursor,next:confirmed?.next??(result.batch.start+result.batch.events.length),
                ...(result.cursor.format==='jsonl' && result.parser?{parser:result.parser}:{}),
                last_synced_at:now
              }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          if (!dryRun) catStats.last_success_at=now
        } else if (prior?.cursor && result.cursor.format==='jsonl') {
          if (!dryRun && result.cursor.position>prior.cursor.position) {
            advanceCursor(binding,result.session_key,prior.cursor.fingerprint,result.cursor,result.parser,guard,writeOpts)
          }
          nextFiles[item.file_key]=dryRun
            ? {file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
                session_key:result.session_key,status:'synced'}
            : {
                ...prior,source:sourceCategory,mark:result.mark,file_id_hash:result.fileIdHash,
                status:'synced',reason:undefined,cursor:result.cursor,
                ...(result.parser?{parser:result.parser}:{}),last_synced_at:now
              }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          if (!dryRun) catStats.last_success_at=now
        }
      } catch (error) {
        if (scheduled && error instanceof Fault && error.code==='BUSY') {
          cycleDeferred++
          catStats.last_error='CONTENTION_YIELD'
          nextFiles[item.file_key]={
            file_key:item.file_key,host:item.host,source:sourceCategory,
            mark:prior?.mark??item.mark,
            ...(prior?.file_id_hash?{file_id_hash:prior.file_id_hash}:{}),
            session_key:result.session_key,
            status:'partial',reason:'CONTENTION_YIELD',
            ...(prior?.cursor?{cursor:prior.cursor}:{}),
            ...(prior?.next!==undefined?{next:prior.next}:{}),
            ...(prior?.parser?{parser:prior.parser}:{}),
            ...(prior?.last_synced_at?{last_synced_at:prior.last_synced_at}:{})
          }
          recordSourceSession(partialSessionsBySource,sourceCategory,result.session_key)
          collectionYielded=true
          break
        }
        if (!(error instanceof Fault) || error.exit!==3) throw error
        if (['SYNC_PAUSED','SYNC_DISABLED','SYNC_STATE_CHANGED','SCOPE_CHANGED','UNBOUND'].includes(error.code)) throw error
        // Distinguish a verified shorter archived copy (new file_key) from genuine truncation/conflict.
        const shrunkSameFile=!!(prior && prior.session_key===result.session_key &&
          prior.cursor && result.report.source_bytes<prior.cursor.position)
        let prefixStatus:'match'|'conflict'|'not_stored'|'excluded'='conflict'
        if (!shrunkSameFile && error.code==='SOURCE_CHANGED' && result.batch && result.batch.start===0) {
          try {
            prefixStatus=checkStoredPrefix(binding,result.batch,dryRunOverlay,busyTimeoutMs)
          } catch (prefixErr) {
            if (scheduled && prefixErr instanceof Fault && prefixErr.code==='BUSY') {
              cycleDeferred++
              catStats.last_error='CONTENTION_YIELD'
              nextFiles[item.file_key]={
                ...(prior??{}),file_key:item.file_key,host:item.host,source:sourceCategory,
                mark:prior?.mark??item.mark,session_key:result.session_key,
                status:'partial',reason:'CONTENTION_YIELD'
              }
              recordSourceSession(partialSessionsBySource,sourceCategory,result.session_key)
              collectionYielded=true
              break
            }
            throw prefixErr
          }
        }
        if (!shrunkSameFile && error.code==='SOURCE_CHANGED' && result.batch && result.batch.start===0 &&
            prefixStatus==='match') {
          nextFiles[item.file_key]={
            file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
            ...(dryRun?{}:{file_id_hash:result.fileIdHash,last_synced_at:now}),
            session_key:result.session_key,status:'synced'
          }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          if (!dryRun) catStats.last_success_at=now
          continue
        }
        cycleHeld++
        catStats.held_files++
        catStats.last_error=error.code
        nextFiles[item.file_key]={
          ...(prior??{}),file_key:item.file_key,host:item.host,source:sourceCategory,
          mark:item.mark,session_key:result.session_key,status:'held',reason:error.code
        }
      }
    }
    if (collectionYielded) {
      finalizeYield(true)
      break
    }

    for (const [src,set] of syncedSessionsBySource) sources[src]!.synced_sessions=set.size
    for (const [src,set] of partialSessionsBySource) sources[src]!.partial_sessions=set.size

    let collected:SyncState|undefined
    if (!dryRun) {
      const status=cycleHeld?'held':cycleDeferred?'partial':
        Object.values(sources).some(s=>s.enabled && s.blocked_reason)?'blocked':'complete'
      const nextState:SyncState={
        ...saved,
        updated_at:now,
        last_run_at:now,
        ...(status==='complete'?{last_success_at:now}:{}),
        ...(saved.schedule && scheduled?{schedule:{...saved.schedule,last_invocation_at:now}}:{}),
        collection:{status,added_events:cycleAdded,held:cycleHeld,partial:cycleDeferred,trigger},
        derivation:{status:'pending',failed:0,recovered:0,conflicts:0,reasons:[],
          last_success_at:saved.derivation?.last_success_at},
        sources,
        files:nextFiles
      }
      try {
        collected=saveSyncState(binding,nextState,saved,true,{
          busyTimeoutMs,
          manifestProof,
          beforeCommit:()=>hooks?.onStage?.('before_collection_state_save')
        })
      } catch (error) {
        if (scheduled && error instanceof Fault && error.code==='BUSY') {
          finalizeYield(false)
          break
        }
        throw error
      }
    }

    const terminalBySession=new Map<string,SessionTerminalHint>()
    for (const tf of Object.values(nextFiles)) {
      if (!tf.session_key) continue
      const archived=tf.source.includes('archive') || tf.source.endsWith('_zst')
      const prev=terminalBySession.get(tf.session_key)
      if (tf.status==='synced') {
        terminalBySession.set(tf.session_key,{terminal:tf.host!=='agy',archived:archived || !!prev?.archived})
      } else if (tf.status==='partial' && !prev) {
        terminalBySession.set(tf.session_key,{terminal:false,archived:false})
      }
    }
    const derivationGuard=collected?createActiveGuard(binding,collected,manifestProof):undefined
    let boundaryReport:ReturnType<typeof reconcileBoundaries>
    try {
      boundaryReport=reconcileBoundaries(binding,{
        idleMs:config.idleMs,
        now:config.now,
        dryRun,
        terminalBySession,
        checkApproval:derivationGuard,
        busyTimeoutMs,
        abortOnBusy:scheduled,
        onStage:hooks?.onStage
      })
    } catch (error) {
      if (scheduled && error instanceof Fault && error.code==='BUSY') {
        finalizeYield(false,collected)
        break
      }
      throw error
    }
    proposals.push(...boundaryReport.proposal_ids)
    heldRanges=boundaryReport.held
    if (collected) {
      const {failed,recovered,conflicts}=boundaryReport
      const status=failed.length?'failed':conflicts?'conflict':'complete'
      try {
        saveSyncState(binding,{...collected,derivation:{
          status,failed:failed.length,recovered,conflicts,reasons:[...new Set([...failed.map(f=>f.code),...heldRanges.map(h=>h.reason)])],
          proposed:boundaryReport.proposal_ids.length,held:heldRanges.length,
          last_success_at:status==='complete'?new Date().toISOString():saved.derivation?.last_success_at
        }},collected,true,{
          busyTimeoutMs,
          manifestProof,
          beforeCommit:()=>hooks?.onStage?.('before_derivation_state_save')
        })
      } catch (error) {
        if (scheduled && error instanceof Fault && error.code==='BUSY') {
          finalizeYield(false)
          break
        }
        throw error
      }
    }
    if (dryRun) {
      boundariesRecovered=boundaryReport.recovered
      boundariesAlreadyConfirmed=boundaryReport.already_confirmed
      boundariesSkippedNoEvidence=boundaryReport.skipped_no_evidence
      boundariesConflicts=boundaryReport.conflicts
      boundaryFailed=boundaryReport.failed
      boundaryEvents=boundaryReport.events
    } else {
      boundariesRecovered+=boundaryReport.recovered
      boundariesAlreadyConfirmed=boundaryReport.already_confirmed
      boundariesSkippedNoEvidence=boundaryReport.skipped_no_evidence
      boundariesConflicts+=boundaryReport.conflicts
      boundaryFailed.push(...boundaryReport.failed)
      boundaryEvents.push(...boundaryReport.events)
    }

    totalAdded+=cycleAdded
    totalDeferred+=cycleDeferred
    totalHeld+=cycleHeld
    totalExcluded+=cycleExcluded
    totalUnchanged+=cycleUnchanged
    lastSources=sources
    cyclesRun++
  }

  return {
    status:yielded?'partial' as const:dryRun?'preview' as const:'synced' as const,
    ...(yielded?{reason:'CONTENTION_YIELD' as const}:{}),
    project_id:binding.project_id,
    scope_digest:lastScopeDigest,
    cycles_run:cyclesRun,
    stored_sessions:storedSessions.size,
    added_events:totalAdded,
    deferred:totalDeferred,
    held:totalHeld,
    excluded:totalExcluded,
    unchanged_files:totalUnchanged,
    sources:lastSources,
    blocked,
    boundaries:{
      proposal_ids:proposals,held:heldRanges,
      recovered:boundariesRecovered,
      already_confirmed:boundariesAlreadyConfirmed,
      skipped_no_evidence:boundariesSkippedNoEvidence,
      conflicts:boundariesConflicts,
      failed:boundaryFailed,
      events:boundaryEvents
    },
    metrics:{
      read_bytes:readBytes,
      incremental_reads:incrementalReads,
      full_reads:fullReads,
      fallbacks,
      elapsed_ms:Number((performance.now()-startedAt).toFixed(3))
    }
  }
}

// Single-file sync (preserves existing CLI contract & boundary derivation; polling loop uses byte-offset incremental reads).
export async function syncSource(binding:Binding,host:SessionBatch['host'],source:string,raw:object,apply?:string) {
  const startedAt=performance.now()
  const parsed=options.safeParse(Object.fromEntries(Object.entries(raw).filter(([,v])=>v!==undefined)))
  requireThat(parsed.success)
  const config=parsed.data
  const path=resolve(source)
  const first=await readSource(binding,host,source)
  requireThat(first.batch.cursor.format==='jsonl','UNSUPPORTED_FORMAT')
  requireThat(first.report.terminal_turn,'INCOMPLETE_TURN',3)
  const checks='boundary' in config ?
    transaction(binding,false,p=>config.ids.map(id=>evidence(p,config.task,id))) : []
  const scope=inputDigest('session sync',[config,path,first.mark,first.sourceDigest,checks])
  const plan=importSession(binding,first.batch,scope)
  const total=plan.existing+plan.added
  if ('boundary' in config) {
    requireThat(config.from<total && first.batch.events.slice(config.from).every(e=>!e.task_id || e.task_id===config.task))
  }
  if (apply===undefined) return {...first.report,...plan,config}
  requireThat(plan.digest===apply,'CONFLICT',3)
  importSession(binding,first.batch,scope,apply,first.parser)
  if ('boundary' in config) {
    const input={ranges:[{session_key:plan.session_key,first_seq:config.from,last_seq:total-1}],evidence_ids:config.ids}
    const entry={boundary:config.boundary,task_id:config.task,first_seq:config.from,last_seq:total-1,evidence_ids:config.ids}
    recordPendingBoundary(binding,plan.session_key,entry)
    try {
      const preview=derive(binding,config.task,input)
      const result=derive(binding,config.task,input,preview.digest)
      confirmBoundary(binding,plan.session_key,{...entry,episode_id:result.episode_id})
      return {status:'stored',session_key:plan.session_key,added:plan.added,boundary:config.boundary,derivation:result}
    } catch (error) {
      throw new Fault(error instanceof Fault?'DERIVE_'+error.code:'DERIVE_FAILED',4,plan.session_key)
    }
  }
  let added=plan.added,deferred=0,observed=first.mark
  let prevCursor=first.batch.cursor
  let prevParser:ParserContext|undefined=first.parser
  let prevNext=first.batch.events.length
  let readBytes=first.metrics.read_bytes,incrementalReads=0,fullReads=1,fallbacks=0
  if ('cycles' in config) for (let n=1;n<config.cycles;n++) {
    await wait(config.interval*1000)
    const live=current()
    requireThat(live.binding_id===binding.binding_id && live.project_id===binding.project_id &&
      live.root===binding.root,'UNBOUND',3)
    let mark:string
    try {
      mark=stamp(path)
    } catch (error) {
      if (error instanceof RecallDrift) throw new Fault('SOURCE_CHANGED',3)
      throw error
    }
    if (mark===observed) continue
    const incCheckpoint:IncrementalCheckpoint|undefined=prevParser?{
      cursor:prevCursor,parser:prevParser,start:prevNext,fileIdHash:first.fileIdHash
    }:undefined
    const next=await readIncremental(binding,host,path,incCheckpoint)
    readBytes+=next.metrics.read_bytes
    if (next.metrics.mode==='incremental') incrementalReads++
    else {
      fullReads++
      if (next.metrics.fallback_reason) fallbacks++
    }
    requireThat(next.fileId===first.fileId && next.session_key===first.session_key,'SOURCE_CHANGED',3)
    if (next.metrics.fallback_reason==='TRUNCATED' || next.metrics.fallback_reason==='TAIL_HASH_MISMATCH') {
      throw new Fault('SOURCE_CHANGED',3)
    }
    observed=next.mark
    if (!next.report.terminal_turn) {deferred++;continue}
    if (next.batch) {
      const saved=storeSession(binding,next.batch,next.parser)
      requireThat(saved.status==='stored','EXCLUDED',3)
      added+=saved.added
      prevNext=next.batch.start+next.batch.events.length
    } else if (next.cursor.position>prevCursor.position) {
      advanceCursor(binding,plan.session_key,prevCursor.fingerprint,next.cursor,next.parser)
    }
    prevCursor=next.cursor
    prevParser=next.parser
  }
  return {status:'stored',host,session_key:plan.session_key,added,deferred,
    metrics:{read_bytes:readBytes,incremental_reads:incrementalReads,full_reads:fullReads,fallbacks,
      elapsed_ms:Number((performance.now()-startedAt).toFixed(3))}}
}
