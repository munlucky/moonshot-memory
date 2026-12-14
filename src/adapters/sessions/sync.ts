import { lstatSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { Fault, inputDigest, requireThat, uuid } from '../../domain/records.js'
import { clearText, cursor, key, parserContext, task, type ParserContext, type SessionBatch } from '../../domain/session.js'
import { current, forServer, home, type Binding } from '../../store/bindings.js'
import { derive, evidence } from '../../store/episodes.js'
import { stage } from '../../store/files.js'
import { stamp } from '../../store/recall-catalog.js'
import { transaction } from '../../store/session-index.js'
import { advanceCursor, checkpoint, checkStoredPrefix, importSession, storeSession } from '../../store/sessions.js'
import { discoverEntries, readManifest, scopeSchema, type ScopeEntry } from './discover.js'
import { agyReasons, readIncremental, readSource, type IncrementalCheckpoint } from './read.js'
import {
  confirmBoundary, reconcileBoundaries, recordPendingBoundary,
  type BoundaryFailure, type RecoveredBoundaryEvent, type SessionTerminalHint
} from './boundary.js'
export { reconcileBoundaries } from './boundary.js'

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

const ALL_SOURCES=['codex_jsonl','codex_zst','codex_archive_jsonl','codex_archive_zst',
  'claude','claude_subagents','qwen','qwen_subagents','agy_cli','agy_app'] as const

const syncSourceStatus=z.strictObject({
  enabled:z.boolean(),
  blocked_reason:z.string().optional(),
  files:z.number().int().nonnegative(),
  synced_sessions:z.number().int().nonnegative(),
  held_files:z.number().int().nonnegative(),
  partial_sessions:z.number().int().nonnegative(),
  last_success_at:z.string().optional(),
  last_error:z.string().optional()
})
type SyncSourceStatus=z.infer<typeof syncSourceStatus>

const trackedFile=z.strictObject({
  file_key:key,
  host:z.enum(['codex','claude','qwen','agy']),
  source:z.string(),
  mark:z.string(),
  file_id_hash:key.optional(),
  session_key:key.optional(),
  status:z.enum(['synced','partial','held','excluded','blocked']),
  reason:z.string().optional(),
  cursor:cursor.optional(),
  next:z.number().int().nonnegative().optional(),
  parser:parserContext.optional(),
  last_synced_at:z.string().optional()
})
type TrackedFile=z.infer<typeof trackedFile>

const syncStateSchema=z.strictObject({
  schema_version:z.literal(1),
  project_id:uuid,
  binding_id:uuid,
  status:z.enum(['active','paused','disabled']),
  updated_at:z.string(),
  manifest_path:z.string().optional(),
  manifest_digest:key.optional(),
  scope_digest:key.optional(),
  entries:z.array(scopeSchema.element),
  last_run_at:z.string().optional(),
  last_success_at:z.string().optional(),
  sources:z.record(z.string(),syncSourceStatus),
  files:z.record(key,trackedFile)
})
type SyncState=z.infer<typeof syncStateSchema>

function verifyBinding(binding:Binding) {
  const live=forServer(undefined,binding.root)
  requireThat(live.binding_id===binding.binding_id && live.project_id===binding.project_id,'UNBOUND',3)
}

function enabledSet(entries:ScopeEntry[]) {
  const set=new Set<string>()
  for (const e of entries) {
    if (e.source==='codex') {set.add('codex_jsonl');set.add('codex_zst')}
    else if (e.source==='codex_archive') {set.add('codex_archive_jsonl');set.add('codex_archive_zst')}
    else if (e.source==='claude') {set.add('claude');set.add('claude_subagents')}
    else if (e.source==='qwen') {set.add('qwen');set.add('qwen_subagents')}
    else set.add(e.source)
  }
  return set
}

function emptySources(entries:ScopeEntry[],prior?:Record<string,SyncSourceStatus>) {
  const enabled=enabledSet(entries)
  const out:Record<string,SyncSourceStatus>={}
  for (const name of ALL_SOURCES) {
    const blocked_reason=name==='agy_cli'?agyReasons.cli:name==='agy_app'?agyReasons.app:undefined
    const prev=prior?.[name]
    out[name]={
      enabled:enabled.has(name),
      ...(blocked_reason?{blocked_reason}:{}),
      files:0,synced_sessions:0,held_files:0,partial_sessions:0,
      ...(prev?.last_success_at?{last_success_at:prev.last_success_at}:{}),
      ...(prev?.last_error?{last_error:prev.last_error}:{})
    }
  }
  return out
}

function syncStatePath(binding:Binding) {
  return join(home(),'projects',binding.project_id,'collection','sync-state.json')
}

function loadSyncState(binding:Binding):SyncState|undefined {
  const path=syncStatePath(binding)
  const stat=lstatSync(path,{throwIfNoEntry:false})
  if (!stat) return undefined
  requireThat(stat.isFile() && stat.nlink===1,'RECOVERY_REQUIRED',4)
  const parsed=syncStateSchema.parse(JSON.parse(readFileSync(path,'utf8')))
  requireThat(parsed.project_id===binding.project_id,'RECOVERY_REQUIRED',4)
  return parsed
}

function saveSyncState(binding:Binding,state:SyncState) {
  const validated=syncStateSchema.parse(state)
  transaction(binding,true,p=>{
    const dir=join(p.root,'collection')
    if (!lstatSync(dir,{throwIfNoEntry:false})) mkdirSync(dir,{mode:0o700})
    requireThat(lstatSync(dir).isDirectory(),'RECOVERY_REQUIRED',4)
    const path=join(dir,'sync-state.json')
    renameSync(stage(path,JSON.stringify(validated)+'\n'),path)
  })
}

function entryKey(e:ScopeEntry) {
  return e.source+':'+(process.platform==='win32'?e.root.toLowerCase():e.root)
}

function scopeDiff(prev:ScopeEntry[]|undefined,next:ScopeEntry[]) {
  const oldSet=new Set((prev??[]).map(entryKey))
  const newSet=new Set(next.map(entryKey))
  let added=0,removed=0
  for (const k of newSet) if (!oldSet.has(k)) added++
  for (const k of oldSet) if (!newSet.has(k)) removed++
  return {changed:added>0 || removed>0 || !prev,expanded:added>0,added_entries:added,removed_entries:removed}
}

function isSameScope(a:ScopeEntry[],b:ScopeEntry[]) {
  if (a.length!==b.length) return false
  return a.every((e,i)=>e.source===b[i]!.source && entryKey(e)===entryKey(b[i]!))
}

// Persistent opt-in continuous sync scope activation / expansion review (no daemon, no implicit home discovery).
export function enableSync(binding:Binding,manifest:string,apply?:string) {
  verifyBinding(binding)
  const {file,entries,manifestDigest}=readManifest(manifest)
  const candidates=discoverEntries(entries)
  const existing=loadSyncState(binding)
  const scopeDigest=inputDigest('sync scope entries',entries)
  const expansion=scopeDiff(existing && existing.status!=='disabled'?existing.entries:undefined,entries)
  const enabled=[...enabledSet(entries)].sort()
  const inventory=Object.fromEntries(ALL_SOURCES.map(s=>[s,{files:0,unavailable:0,source_bytes:0}]))
  for (const c of candidates) {
    const bucket=inventory[c.source]!
    if (c.unavailable) {bucket.unavailable++;continue}
    bucket.files++
    bucket.source_bytes+=c.bytes
  }
  const digest=inputDigest('sync enable',[binding.binding_id,binding.root,home(),file,manifestDigest,entries,
    existing?.status??'none',existing?.scope_digest??null])
  const blocked={agy_cli:agyReasons.cli,agy_app:agyReasons.app}
  if (apply===undefined) {
    return {status:'preview' as const,project_id:binding.project_id,state:'active' as const,
      scope_digest:scopeDigest,enabled_sources:enabled,blocked,expansion,inventory,digest}
  }
  requireThat(apply===digest,'CONFLICT',3)
  const recheck=readManifest(manifest)
  requireThat(recheck.manifestDigest===manifestDigest && isSameScope(recheck.entries,entries),'SOURCE_CHANGED',3)
  verifyBinding(binding)
  const allowedKeys=new Set(candidates.map(c=>c.file_key))
  const preservedFiles:Record<string,TrackedFile>={}
  if (existing) {
    for (const [fk,tf] of Object.entries(existing.files)) {
      if (allowedKeys.has(fk)) preservedFiles[fk]=tf
    }
  }
  const now=new Date().toISOString()
  const nextState:SyncState={
    schema_version:1,
    project_id:binding.project_id,
    binding_id:binding.binding_id,
    status:'active',
    updated_at:now,
    manifest_path:file,
    manifest_digest:manifestDigest,
    scope_digest:scopeDigest,
    entries,
    ...(existing?.last_run_at?{last_run_at:existing.last_run_at}:{}),
    ...(existing?.last_success_at?{last_success_at:existing.last_success_at}:{}),
    sources:emptySources(entries,existing?.sources),
    files:preservedFiles
  }
  saveSyncState(binding,nextState)
  return {status:'enabled' as const,project_id:binding.project_id,state:'active' as const,
    scope_digest:scopeDigest,enabled_sources:enabled,blocked,expansion}
}

export function syncStatus(binding:Binding) {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  const blocked={agy_cli:agyReasons.cli,agy_app:agyReasons.app}
  if (!saved) {
    return {project_id:binding.project_id,state:'disabled' as const,scope_digest:null,
      tracked_files:0,sources:emptySources([]),blocked}
  }
  return {
    project_id:binding.project_id,
    state:saved.status,
    scope_digest:saved.scope_digest??null,
    updated_at:saved.updated_at,
    last_run_at:saved.last_run_at??null,
    last_success_at:saved.last_success_at??null,
    tracked_files:Object.keys(saved.files).length,
    sources:saved.sources,
    blocked
  }
}

export function pauseSync(binding:Binding) {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  requireThat(saved && saved.status!=='disabled','SYNC_DISABLED',3)
  if (saved.status==='active') {
    saveSyncState(binding,{...saved,status:'paused',updated_at:new Date().toISOString()})
  }
  return {status:'paused' as const,project_id:binding.project_id,scope_digest:saved.scope_digest??null}
}

export function disableSync(binding:Binding) {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  if (saved && saved.status!=='disabled') {
    saveSyncState(binding,{
      schema_version:1,
      project_id:binding.project_id,
      binding_id:binding.binding_id,
      status:'disabled',
      updated_at:new Date().toISOString(),
      entries:[],
      sources:emptySources([]),
      files:{}
    })
  }
  return {status:'disabled' as const,project_id:binding.project_id}
}

function candidatePriority(source:string) {
  if (source==='codex_jsonl' || source==='claude' || source==='qwen') return 0
  if (source==='claude_subagents' || source==='qwen_subagents') return 1
  if (source==='codex_archive_jsonl') return 2
  if (source==='codex_zst') return 3
  if (source==='codex_archive_zst') return 4
  return 5
}

export async function runSync(binding:Binding,raw:object={}) {
  const startedAt=performance.now()
  const parsed=runOptions.safeParse(Object.fromEntries(Object.entries(raw).filter(([,v])=>v!==undefined)))
  requireThat(parsed.success)
  const config=parsed.data
  const cycles='cycles' in config ? config.cycles : 1
  const interval='interval' in config ? config.interval : 0
  const dryRun=!!config.dryRun

  let totalAdded=0,totalDeferred=0,totalHeld=0,totalExcluded=0,totalUnchanged=0
  let readBytes=0,incrementalReads=0,fullReads=0,fallbacks=0
  let boundariesRecovered=0,boundariesAlreadyConfirmed=0,boundariesSkippedNoEvidence=0,boundariesConflicts=0
  const boundaryFailed:BoundaryFailure[]=[]
  const boundaryEvents:RecoveredBoundaryEvent[]=[]
  const storedSessions=new Set<string>()
  let lastSources:Record<string,SyncSourceStatus>=emptySources([])
  let lastScopeDigest:string|null=null
  let cyclesRun=0

  for (let cycle=0;cycle<cycles;cycle++) {
    if (cycle>0) await wait(interval*1000)
    verifyBinding(binding)
    const saved=loadSyncState(binding)
    if (!saved || saved.status==='disabled') throw new Fault('SYNC_DISABLED',3)
    if (saved.status==='paused') throw new Fault('SYNC_PAUSED',3)
    requireThat(saved.manifest_path && saved.manifest_digest && saved.scope_digest,'SCOPE_CHANGED',3)
    if (config.source!==undefined) {
      requireThat(resolve(config.source)===saved.manifest_path,'SCOPE_CHANGED',3)
    }
    let liveManifest:ReturnType<typeof readManifest>
    try {
      liveManifest=readManifest(saved.manifest_path)
    } catch {
      throw new Fault('SCOPE_CHANGED',3)
    }
    requireThat(liveManifest.manifestDigest===saved.manifest_digest &&
      isSameScope(liveManifest.entries,saved.entries) &&
      inputDigest('sync scope entries',liveManifest.entries)===saved.scope_digest,'SCOPE_CHANGED',3)

    lastScopeDigest=saved.scope_digest
    const candidates=discoverEntries(saved.entries).sort((a,b)=>
      candidatePriority(a.source)-candidatePriority(b.source) || b.bytes-a.bytes || a.file_key.localeCompare(b.file_key))
    const now=new Date().toISOString()
    const nextFiles:Record<string,TrackedFile>={}
    const sources=emptySources(saved.entries,saved.sources)
    const syncedSessionsBySource=new Map<string,Set<string>>()
    const partialSessionsBySource=new Map<string,Set<string>>()
    let cycleAdded=0,cycleDeferred=0,cycleHeld=0,cycleExcluded=0,cycleUnchanged=0

    const recordSourceSession=(bucket:Map<string,Set<string>>,source:string,sessionKey:string)=>{
      const set=bucket.get(source)??new Set<string>()
      set.add(sessionKey)
      bucket.set(source,set)
    }

    for (const item of candidates) {
      const prior=saved.files[item.file_key]
      const srcStats=sources[item.source]!
      if (!item.unavailable) srcStats.files++

      if (item.reason) {
        const isAgy=item.host==='agy'
        nextFiles[item.file_key]={
          file_key:item.file_key,host:item.host,source:item.source,mark:item.mark,
          status:isAgy?'blocked':'held',reason:item.reason
        }
        if (!isAgy) {
          srcStats.held_files++
          srcStats.last_error=item.reason
          cycleHeld++
        }
        continue
      }

      // Fast path 1: unchanged synced file -> 0 bytes read.
      if (prior && prior.status==='synced' && prior.mark===item.mark && prior.session_key) {
        const sessionState=checkpoint(binding,prior.session_key)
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
        const sessionState=checkpoint(binding,prior.session_key)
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
      if (item.host!=='codex' && (result.parser?.child || result.batch?.events.some(e=>e.parent_session_id||e.parent_session_key))) {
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

      if (dryRun) {
        recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
        if (result.batch) {
          const existingSession=checkpoint(binding,result.session_key)
          if (existingSession?.excluded) cycleExcluded++
          else if (result.batch.start>0) cycleAdded+=result.batch.events.length
          else if (!existingSession) cycleAdded+=result.batch.events.length
          else if (result.batch.events.length>existingSession.count) cycleAdded+=result.batch.events.length-existingSession.count
        }
        continue
      }

      try {
        if (result.batch) {
          // If seen_complete was false on incremental read and duplicates exist, do safe full reconcile.
          let savedResult=storeSession(binding,result.batch,result.parser)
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
            storedSessions.add(result.session_key)
          }
          const confirmed=checkpoint(binding,result.session_key)
          nextFiles[item.file_key]={
            file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
            file_id_hash:result.fileIdHash,session_key:result.session_key,status:'synced',
            cursor:result.cursor,next:confirmed?.next??(result.batch.start+result.batch.events.length),
            ...(result.cursor.format==='jsonl' && result.parser?{parser:result.parser}:{}),
            last_synced_at:now
          }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          catStats.last_success_at=now
        } else if (prior?.cursor && result.cursor.format==='jsonl') {
          if (result.cursor.position>prior.cursor.position) {
            advanceCursor(binding,result.session_key,prior.cursor.fingerprint,result.cursor,result.parser)
          }
          nextFiles[item.file_key]={
            ...prior,source:sourceCategory,mark:result.mark,file_id_hash:result.fileIdHash,
            status:'synced',reason:undefined,cursor:result.cursor,
            ...(result.parser?{parser:result.parser}:{}),last_synced_at:now
          }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          catStats.last_success_at=now
        }
      } catch (error) {
        if (!(error instanceof Fault) || error.exit!==3) throw error
        // Distinguish a verified shorter archived copy (new file_key) from genuine truncation/conflict.
        const shrunkSameFile=!!(prior && prior.session_key===result.session_key &&
          prior.cursor && result.report.source_bytes<prior.cursor.position)
        if (!shrunkSameFile && error.code==='SOURCE_CHANGED' && result.batch && result.batch.start===0 &&
            checkStoredPrefix(binding,result.batch)==='match') {
          nextFiles[item.file_key]={
            file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
            file_id_hash:result.fileIdHash,session_key:result.session_key,status:'synced',last_synced_at:now
          }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          catStats.last_success_at=now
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

    for (const [src,set] of syncedSessionsBySource) sources[src]!.synced_sessions=set.size
    for (const [src,set] of partialSessionsBySource) sources[src]!.partial_sessions=set.size

    if (!dryRun) {
      const nextState:SyncState={
        ...saved,
        updated_at:now,
        last_run_at:now,
        ...(cycleHeld===0?{last_success_at:now}:saved.last_success_at?{last_success_at:saved.last_success_at}:{}),
        sources,
        files:nextFiles
      }
      saveSyncState(binding,nextState)
    }

    const terminalBySession=new Map<string,SessionTerminalHint>()
    for (const tf of Object.values(nextFiles)) {
      if (!tf.session_key) continue
      const archived=tf.source.includes('archive') || tf.source.endsWith('_zst')
      const prev=terminalBySession.get(tf.session_key)
      if (tf.status==='synced') {
        terminalBySession.set(tf.session_key,{terminal:true,archived:archived || !!prev?.archived})
      } else if (tf.status==='partial' && !prev) {
        terminalBySession.set(tf.session_key,{terminal:false,archived:false})
      }
    }
    const boundaryReport=reconcileBoundaries(binding,{
      idleMs:config.idleMs,
      now:config.now,
      dryRun,
      terminalBySession
    })
    boundariesRecovered+=boundaryReport.recovered
    boundariesAlreadyConfirmed=boundaryReport.already_confirmed
    boundariesSkippedNoEvidence=boundaryReport.skipped_no_evidence
    boundariesConflicts+=boundaryReport.conflicts
    boundaryFailed.push(...boundaryReport.failed)
    boundaryEvents.push(...boundaryReport.events)

    totalAdded+=cycleAdded
    totalDeferred+=cycleDeferred
    totalHeld+=cycleHeld
    totalExcluded+=cycleExcluded
    totalUnchanged+=cycleUnchanged
    lastSources=sources
    cyclesRun++
  }

  return {
    status:dryRun?'preview' as const:'synced' as const,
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
    blocked:{agy_cli:agyReasons.cli,agy_app:agyReasons.app},
    boundaries:{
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
    if (stamp(path)===observed) continue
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
