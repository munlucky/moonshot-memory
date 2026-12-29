import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setImmediate as turn, setTimeout as wait } from 'node:timers/promises'
import { z } from '../../domain/z.js'
import { Fault, inputDigest, order, requireThat, uuid } from '../../domain/records.js'
import { clearText, task, type ParserContext, type SessionBatch } from '../../domain/session.js'
import { current, home, syncSiblings, loadBindingHistory, normalizeAttributionPath, uniqueCommits, type Binding } from '../../store/bindings.js'
import { derive, evidence } from '../../store/episodes.js'
import { readEarly, replaceFile, stage, stageAsync, type EarlyBytes } from '../../store/files.js'
import type { Project } from '../../store/project.js'
import { fingerprint, RecallDrift, stamp } from '../../store/recall-catalog.js'
import { release, transaction, type EarlyStates, type Kept } from '../../store/session-index.js'
import { openGroup, proveStates, Ungrouped } from '../../store/state-proof.js'
import { advanceCursor, checkpoint, checkStoredPrefix, importSession, previewSession, storeSession, type PreviewOverlay } from '../../store/sessions.js'
import { candidateRecheck, discoverEntries, discoverTogether, separateScopes, type Candidate } from './discover.js'
import { activeSyncWithProof, approvalWindow, blockedSources, createActiveGuard, emptySources, enableSync, prepareState, saveSyncState, type ReadyState, type SyncSourceStatus, type SyncState, type TrackedFile } from './sync-state.js'
import { reconcileAgy } from './agy-sync.js'
import { scheduledTarget } from './schedule.js'
export { enableSync, syncStatus, pauseSync, disableSync } from './sync-state.js'
import { readIncremental, readSource, requirePlaced, SHORT, type IncrementalCheckpoint } from './read.js'
import { decideCollection, resolveTerminalHint, TERMINAL_CONFIRMED_REASON } from './decision.js'
import { faultAttribution } from './transcript.js'
import { checkSyncReplay, prepareCheckpoint, sameCursor, unchangedCheckpoints } from './checkpoint.js'
import {
  confirmBoundary, reconcileBoundaries, recordPendingBoundary, settledBoundaries,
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
  onFileRead?: (path: string, bytes: number) => void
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

const fastPathEntrySchema=z.strictObject({
  reason:z.enum([
    'CWD_DELETED_UNKNOWN',
    'PROJECT_MISMATCH',
    'CWD_SIBLING_WORKTREE_APPROVED',
    'CWD_SIBLING_WORKTREE_UNAPPROVED'
  ]),
  mark:z.string(),
  cwd:z.string().optional(),
  commit:z.string().optional(),
  canonical_cwd:z.string().optional(),
  git_mark:z.string().optional(),
  history_fingerprint:z.string().optional(),
  worktree_fingerprint:z.string().optional(),
  approval_stamp:z.string()
})
type FastPathEntry=z.infer<typeof fastPathEntrySchema>

const fastPathCacheSchema=z.strictObject({
  schema_version:z.literal(1),
  project_id:uuid,
  binding_id:uuid,
  entries:z.record(z.string(),fastPathEntrySchema)
})

function fastPathCachePath(binding:Binding) {
  return join(home(),'projects',binding.project_id,'fastpath-'+binding.binding_id+'.json')
}

type FastPath={entries:Record<string,FastPathEntry>,raw?:string}
function loadFastPathCache(binding:Binding):FastPath {
  const path=fastPathCachePath(binding)
  const stat=lstatSync(path,{throwIfNoEntry:false})
  if (!stat || !stat.isFile() || stat.nlink!==1) return {entries:{}}
  try {
    const raw=readFileSync(path,'utf8')
    const parsed=fastPathCacheSchema.parse(JSON.parse(raw))
    if (parsed.project_id!==binding.project_id || parsed.binding_id!==binding.binding_id) return {entries:{}}
    return {entries:parsed.entries,raw}
  } catch {
    return {entries:{}}
  }
}

function saveFastPathCache(binding:Binding,entries:Record<string,FastPathEntry>,saved?:string) {
  const projectDir=join(home(),'projects',binding.project_id)
  if (!lstatSync(projectDir,{throwIfNoEntry:false})) {
    mkdirSync(projectDir,{recursive:true,mode:0o700})
  }
  const path=fastPathCachePath(binding)
  const payload=JSON.stringify(fastPathCacheSchema.parse({
    schema_version:1,
    project_id:binding.project_id,
    binding_id:binding.binding_id,
    entries
  }))+'\n'
  if (payload===saved) return
  replaceFile(stage(path,payload),path)
}

function statMark(path:string):string {
  const stat=lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (!stat) return ''
  const kind=stat.isSymbolicLink()?'L':stat.isDirectory()?'D':'F'
  return `${kind}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
}

// Git creates and removes lock files in .git all the time, so its times say nothing about which repository it is.
// A replaced directory has another identity. A pointer file keeps its content mark.
function gitMark(path:string):string {
  const stat=lstatSync(path,{bigint:true,throwIfNoEntry:false})
  // Some file systems do not keep the time of creation. There the older mark stays.
  return stat?.isDirectory() && stat.birthtimeNs ? `D:${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : statMark(path)
}

// The same file with more in it. A host appends to a session while it is open.
function grew(path:string,mark:string) {
  const stat=lstatSync(path,{bigint:true,throwIfNoEntry:false})
  const [size,,,dev,ino]=mark.split(':')
  return !!stat?.isFile() && String(stat.dev)===dev && String(stat.ino)===ino && stat.size>BigInt(size!)
}

type AttributionContext={
  approvalStamp:string
  historyFingerprint:string
  worktreeFingerprint:string
}

async function computeAttributionContext(binding:Binding,saved:SyncState):Promise<AttributionContext> {
  const history=loadBindingHistory(binding)
  const approvalStamp=inputDigest('fastpath approval',[
    saved.manifest_path??null,
    saved.manifest_digest??null,
    saved.scope_digest??null,
    saved.agy_support??null
  ])
  const rootGitMark=gitMark(join(binding.root,'.git'))
  const historyFingerprint=inputDigest('fastpath history v2',[
    binding.binding_id,
    binding.project_id,
    normalizeAttributionPath(binding.root),
    binding.git??null,
    rootGitMark,
    [...history.current_roots].sort(),
    [...history.current_relay_paths].sort(),
    [...history.other_roots].sort(),
    [...history.other_relay_paths].sort(),
    [...history.overlapping_paths].sort()
  ])
  const siblings=(await syncSiblings(binding)).map(s=>({
    root:normalizeAttributionPath(s.root),
    binding_id:s.binding_id??null,
    approved:s.approved,
    conflict:s.conflict,
    git_mark:gitMark(join(s.root,'.git'))
  }))
  const worktreeFingerprint=inputDigest('fastpath worktrees',[
    historyFingerprint,
    siblings
  ])
  return {approvalStamp,historyFingerprint,worktreeFingerprint}
}

// Many files name the same folder. Look at it once in a cycle.
function existingPaths() {
  const seen=new Map<string,boolean>()
  return (cached:FastPathEntry):boolean=>{
    const {cwd,canonical_cwd,git_mark}=cached
    if (!cwd) return true
    if (!canonical_cwd) return false
    const key=JSON.stringify([cwd,canonical_cwd,git_mark])
    let valid=seen.get(key)
    if (valid===undefined) {
      try {
        const liveCanonical=realpathSync.native(cwd)
        valid=normalizeAttributionPath(liveCanonical)===normalizeAttributionPath(canonical_cwd) &&
          gitMark(join(liveCanonical,'.git'))===(git_mark??'')
      } catch { valid=false }
      seen.set(key,valid)
    }
    return valid
  }
}

// A file that was carried over is the same object.
function sameFiles(saved:Record<string,TrackedFile>,next:Record<string,TrackedFile>) {
  const ids=Object.keys(next)
  return ids.length===Object.keys(saved).length && ids.every(id=>next[id]===saved[id])
}

// Open the next short transcripts together. One batch is ready while the following one is being opened.
const EARLY_FILES=32
function earlyReader(candidates:Candidate[],saved:SyncState,kept:Kept,approved:()=>void) {
  type Batch={items:Candidate[],until:number,reads:Promise<(EarlyBytes|undefined)[]>}
  const ready=new Map<Candidate,EarlyBytes>()
  let covered=0,next:Batch|undefined
  const wanted=(item:Candidate)=>{
    if (item.reason || item.sidecar || item.host==='agy' || item.bytes>SHORT || !/\.jsonl$/i.test(item.path)) return false
    const prior=saved.files[item.file_key]
    return !prior || !prior.cursor && (prior.mark!==item.mark || prior.status==='partial')
  }
  const start=(from:number):Batch=>{
    const items:Candidate[]=[]
    let until=from
    for (;until<candidates.length && items.length<EARLY_FILES;until++) if (wanted(candidates[until]!)) items.push(candidates[until]!)
    if (items.length<2) return {items:[],until,reads:Promise.resolve([])}
    approved()
    const reads=readEarly(items.map(item=>item.path),SHORT)
    kept.reading=reads
    return {items,until,reads}
  }
  return async (item:Candidate,index:number)=>{
    if (candidates[index]!==item) return
    while (index>=covered) {
      const batch=next ?? start(index)
      next=undefined
      ready.clear()
      covered=batch.until
      const bytes=await batch.reads
      batch.items.forEach((file,i)=>{
        const got=bytes[i]
        // Only the very file that was discovered, in the folder that was resolved then.
        if (got && fingerprint(got.stat)===file.mark) ready.set(file,got)
      })
      if (batch.items.length===EARLY_FILES && index<covered && covered<candidates.length) next=start(covered)
    }
    const found=ready.get(item)
    ready.delete(item)
    return found
  }
}

function candidatePriority(source:string) {
  if (source==='codex_jsonl' || source==='claude' || source==='qwen') return 0
  if (source==='claude_subagents' || source==='qwen_subagents') return 1
  if (source==='codex_archive_jsonl') return 2
  if (source==='codex_zst') return 3
  if (source==='codex_archive_zst') return 4
  return 5
}

// True only for a result that goes on to the replay of its completed prefix, whose guard looks at the path again.
function replays(item:Candidate,result:Awaited<ReturnType<typeof readIncremental>>) {
  return !result.child && (item.source==='codex_jsonl' || item.source==='claude') &&
    'completedPosition' in result && result.completedPosition>0 &&
    decideCollection({host:item.host,child:false,unknownParent:result.unknownParent,pendingBytes:result.report.pending_bytes,
      terminalTurn:result.report.terminal_turn,validEventCount:result.report.events,hasPriorCursor:false}).reason==='INCOMPLETE_TURN'
}

export async function startSync(binding:Binding,source:string,apply?:string) {
  const plan=enableSync(binding,source,apply,true)
  if (plan.status==='preview') return plan
  return {...plan,run:await runSync(binding,{source},'start')}
}

export async function runSync(binding:Binding,raw:object={},trigger:'start'|'manual'|'scheduled'='manual',hooks?:SyncHooks) {
  const kept:Kept={}
  const run=async ()=>{
    try { return await runCycles(binding,raw,trigger,hooks,kept) } finally {
      release(kept)
      await kept.reading
    }
  }
  const {dryRun,cycles}=raw as {dryRun?:unknown,cycles?:unknown}
  if (dryRun!==true || cycles!==undefined || hooks) return run()
  const group=kept.group=openGroup(binding)
  try { return await run() } catch (error) {
    // An error found in files that have changed since says nothing about them.
    if (!(error instanceof Ungrouped) && await group.holds()) throw error
  }
  kept.group=kept.leased=undefined
  return run()
}

async function runCycles(binding:Binding,raw:object,trigger:'start'|'manual'|'scheduled',hooks:SyncHooks|undefined,kept:Kept) {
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
    const approval=approvalWindow(guard,kept)
    kept.lease=approval.lease
    lastScopeDigest=saved.scope_digest!
    blocked=blockedSources(binding,saved)
    const unchangedSource=candidateRecheck(saved.entries)
    if (!separateScopes(saved.entries)) kept.group=undefined
    const group=kept.group
    // The system looks at the state files and at the transcripts at the same time.
    const states:EarlyStates=new Map()
    const known=Object.values(saved.files).filter(f=>f.session_key && f.host!=='agy' && f.status!=='held')
    const proof=known.length>8 ? proveStates(binding,known.map(f=>f.session_key!),busyTimeoutMs,kept) : undefined
    kept.reading=proof?.ready
    const candidates=(await discoverTogether(saved.entries)).sort((a,b)=>
      candidatePriority(a.source)-candidatePriority(b.source) || b.bytes-a.bytes || order(a.file_key,b.file_key))
    const now=new Date().toISOString()
    const nextFiles:Record<string,TrackedFile>={}
    const prefixChecks:((p:Project)=>void)[]=[]
    const sources=emptySources(saved.entries,blocked,saved.sources)
    const syncedSessionsBySource=new Map<string,Set<string>>()
    const partialSessionsBySource=new Map<string,Set<string>>()
    const observedTerminalByFile=new Map<string,boolean>()
    const {entries:priorFastPath,raw:savedFastPath}=loadFastPathCache(binding)
    const nextFastPath:Record<string,FastPathEntry>={}
    let attributionCtx:Promise<AttributionContext>|undefined
    const isCachedExistingPathValid=existingPaths()
    const getAttributionCtx=()=>(attributionCtx??=computeAttributionContext(binding,saved))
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

    // Batch both cached and new IDs. Only replay files with a unique commit.
    const pending=new Map<typeof candidates[number],FastPathEntry>()
    let accepted=new Set<string>()
    let checkedBindings:string|undefined
    function* files() {
      yield* candidates
      if (!pending.size) return
      checkedBindings=statMark(join(home(),'bindings.json'))
      accepted=uniqueCommits(binding,[...new Set([...pending.values()].map(entry=>entry.commit!))])
      for (const [item,entry] of pending) {
        if (accepted.has(entry.commit!)) {
          yield item
          continue
        }
        nextFiles[item.file_key]={...saved.files[item.file_key],file_key:item.file_key,host:item.host,
          source:item.source,mark:item.mark,status:'held',reason:entry.reason}
        nextFastPath[item.file_key]=entry
        cycleHeld++
        sources[item.source]!.held_files++
        sources[item.source]!.last_error=entry.reason
      }
    }
    // No early read may still hold a state file when a session is stored.
    await proof?.ready
    const unchanged=unchangedCheckpoints(binding,candidates,saved,dryRun,busyTimeoutMs,kept,states,proof)
    // A preview settles its approval before it returns. A write checks it inside each of its transactions.
    const rooted=()=>{
      if (dryRun) approval.defer()
      return true
    }
    const readAhead=earlyReader(candidates,saved,kept,dryRun?approval.defer:guard)
    let collectionYielded=false,candidateIndex=-1,turnAt=performance.now()
    for (const item of files()) {
      candidateIndex++
      if (item.host==='agy') continue
      const prior=saved.files[item.file_key]
      const srcStats=sources[item.source]!
      if (item.sidecar) {
        if (prior && prior.status==='excluded' && prior.reason===item.reason && prior.mark===item.mark) {
          nextFiles[item.file_key]=prior
        } else {
          nextFiles[item.file_key]={
            file_key:item.file_key,host:item.host,source:item.source,mark:item.mark,
            status:'excluded',reason:item.reason??'SIDECAR_META_JSON'
          }
        }
        cycleExcluded++
        continue
      }
      if (!item.unavailable && !pending.has(item)) srcStats.files++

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

      if (prior?.session_key && prior.mark===item.mark) {
        let confirmed:ReturnType<typeof unchanged.confirm>
        await unchanged.ahead(item,candidateIndex)
        try {
          confirmed=unchanged.confirm(item,candidateIndex)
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
        if (confirmed==='excluded') {
          if (prior.status==='excluded' && prior.source!==item.source && sources[prior.source]) {
            srcStats.files--
            sources[prior.source]!.files++
          }
          nextFiles[item.file_key]=prior.status==='excluded' ? prior :
            {...prior,status:'excluded',reason:'EXCLUDED',cursor:undefined,parser:undefined}
          cycleExcluded++
          continue
        }
        if (confirmed) {
          nextFiles[item.file_key]=prior
          const partial=confirmed==='partial'
          recordSourceSession(partial?partialSessionsBySource:syncedSessionsBySource,prior.source,prior.session_key)
          if (partial) cycleDeferred++
          cycleUnchanged++
          continue
        }
      }

      // Fast path 1c: CWD_DELETED_UNKNOWN quarantine skip under verified safe conditions -> 0 bytes read.
      if (!pending.has(item) && prior && prior.status==='held' && prior.reason==='CWD_DELETED_UNKNOWN' && prior.mark===item.mark) {
        const cached=priorFastPath[item.file_key]
        if (cached && cached.reason==='CWD_DELETED_UNKNOWN' && cached.mark===item.mark && cached.cwd) {
          const ctx=await getAttributionCtx()
          if (cached.history_fingerprint===ctx.historyFingerprint &&
              cached.approval_stamp===ctx.approvalStamp &&
              !lstatSync(cached.cwd,{throwIfNoEntry:false})) {
            if (cached.commit) {
              pending.set(item,cached)
              continue
            }
            nextFiles[item.file_key]=prior
            nextFastPath[item.file_key]=cached
            cycleHeld++
            srcStats.held_files++
            srcStats.last_error=prior.reason
            continue
          }
        }
      }

      // Fast path 1d: PROJECT_MISMATCH / CWD_SIBLING_WORKTREE_* skip only when live worktree/approval fingerprint matches -> 0 bytes read.
      if (prior && prior.status==='excluded' &&
          (prior.reason==='PROJECT_MISMATCH' || prior.reason==='CWD_SIBLING_WORKTREE_APPROVED' ||
           prior.reason==='CWD_SIBLING_WORKTREE_UNAPPROVED') &&
          prior.mark===item.mark) {
        const cached=priorFastPath[item.file_key]
        if (cached && cached.reason===prior.reason && cached.mark===item.mark) {
          const ctx=await getAttributionCtx()
          if (cached.worktree_fingerprint===ctx.worktreeFingerprint &&
              cached.approval_stamp===ctx.approvalStamp &&
              isCachedExistingPathValid(cached)) {
            nextFiles[item.file_key]=prior
            nextFastPath[item.file_key]=cached
            cycleExcluded++
            continue
          }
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
          sessionState=previewAdvanced ? undefined : checkpoint(binding,sessionKey,busyTimeoutMs,kept)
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
        if (sessionState && sameCursor(prior,sessionState)) {
          const unchangedPartial=prior.status==='partial' && prior.reason==='INCOMPLETE_TURN' && prior.mark===item.mark &&
            (item.source==='codex_jsonl'||item.source==='claude') && !prior.parser.child &&
            prior.parser.finished===false && sessionState.parser?.finished===false
          // Keep the Codex incremental cursor check even for an unchanged open turn.
          if (unchangedPartial && item.host==='claude') {
            nextFiles[item.file_key]=prior
            recordSourceSession(partialSessionsBySource,prior.source,sessionKey)
            cycleDeferred++
            cycleUnchanged++
            continue
          }
          incCheckpoint={cursor:prior.cursor,parser:prior.parser,start:prior.next,fileIdHash:prior.file_id_hash,
            partialMark:unchangedPartial?prior.mark:undefined}
        }
      }

      // Short files are read without the thread pool. Let timers and signals of the host process run too.
      if (performance.now()-turnAt>=50) {
        await turn()
        turnAt=performance.now()
      }
      let result:Awaited<ReturnType<typeof readIncremental>>|undefined
      let readError:Fault|undefined
      let early=incCheckpoint?undefined:await readAhead(item,candidateIndex)
      for (let attempt=0;attempt<2;attempt++) {
        try {
          result=await readIncremental(binding,item.host,item.path,incCheckpoint,
            hooks?.onFileRead ? bytes=>hooks.onFileRead!(item.path,bytes) : undefined,accepted,{early,rooted,grouped:!!group})
          if (early) group?.item(item.path,item.mark)
          // The guard of a replayed prefix resolves the folder. Any other result needs that now.
          if (early && !group && !replays(item,result)) requirePlaced(item.path)
          readError=undefined
          break
        } catch (caught) {
          let error=caught
          result=undefined
          if (early && error instanceof Fault && error.exit===2) {
            if (error.code==='SOURCE_CHANGED') {
              // The file is no longer the one that was read ahead. Read it as if there had been no early bytes.
              early=undefined
              attempt--
              continue
            }
            try { requirePlaced(item.path) } catch (moved) { error=moved }
          }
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
        const {cwd:observedCwd,commit}=faultAttribution(readError)??{}
        // Shared host roots routinely contain sessions from other projects or sibling checkouts.
        // A sibling with its own collection slot is never collected here.
        if (code==='PROJECT_MISMATCH' || code==='CWD_SIBLING_WORKTREE_APPROVED' ||
            code==='CWD_SIBLING_WORKTREE_UNAPPROVED') {
          cycleExcluded++
          nextFiles[item.file_key]={file_key:item.file_key,host:item.host,source:item.source,
            mark:item.mark,status:'excluded',reason:code}
          const ctx=await getAttributionCtx()
          if (observedCwd) {
            try {
              const canonicalCwd=realpathSync.native(observedCwd)
              nextFastPath[item.file_key]={
                reason:code,
                mark:item.mark,
                cwd:observedCwd,
                canonical_cwd:canonicalCwd,
                git_mark:gitMark(join(canonicalCwd,'.git')),
                worktree_fingerprint:ctx.worktreeFingerprint,
                approval_stamp:ctx.approvalStamp
              }
            } catch { /* do not cache if path vanished mid-read */ }
          } else if (code==='PROJECT_MISMATCH') {
            nextFastPath[item.file_key]={
              reason:code,
              mark:item.mark,
              worktree_fingerprint:ctx.worktreeFingerprint,
              approval_stamp:ctx.approvalStamp
            }
          }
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
        if (code==='CWD_DELETED_UNKNOWN' && observedCwd && !lstatSync(observedCwd,{throwIfNoEntry:false})) {
          const ctx=await getAttributionCtx()
          const entry:FastPathEntry={
            reason:'CWD_DELETED_UNKNOWN',
            mark:item.mark,
            cwd:observedCwd,
            commit,
            history_fingerprint:ctx.historyFingerprint,
            approval_stamp:ctx.approvalStamp
          }
          if (entry.commit && !pending.has(item)) {
            pending.set(item,entry)
            continue
          }
          nextFastPath[item.file_key]=entry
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
          (result.child || result.parser?.child || result.batch?.events.some(e=>e.parent_session_id||e.parent_session_key))) {
        sourceCategory=item.host+'_subagents'
        if (sourceCategory!==item.source) {
          srcStats.files--
          sources[sourceCategory]!.files++
        }
      }
      const catStats=sources[sourceCategory]!

      const isChild=result.child || sourceCategory===item.host+'_subagents'
      const hasPriorCursor=Boolean(prior?.cursor && result.cursor.format==='jsonl')
      const decision=decideCollection({
        host:item.host,
        child:isChild,
        unknownParent:result.unknownParent,
        pendingBytes:result.report.pending_bytes,
        terminalTurn:result.report.terminal_turn,
        validEventCount:result.report.events,
        hasPriorCursor
      })

      if (prior && incCheckpoint?.partialMark===result.mark && result.metrics.mode==='incremental') {
        nextFiles[item.file_key]=prior
        recordSourceSession(partialSessionsBySource,sourceCategory,result.session_key)
        cycleDeferred++
        cycleUnchanged++
        continue
      }
      const collectPrefix=decision.reason==='INCOMPLETE_TURN' && !isChild &&
        (sourceCategory==='codex_jsonl'||sourceCategory==='claude') && /\.jsonl$/i.test(item.path) &&
        (!('completedPosition' in result) || result.completedPosition>0)
      if (!decision.canStore && !decision.canAdvanceCursor && !collectPrefix) {
        if (decision.reason==='PARENT_UNKNOWN' || decision.reason==='NO_PUBLIC_EVENTS') {
          cycleHeld++
          catStats.held_files++
          catStats.last_error=decision.reason
          nextFiles[item.file_key]={
            ...(prior??{}),file_key:item.file_key,host:item.host,source:sourceCategory,
            mark:item.mark,session_key:result.session_key,status:'held',reason:decision.reason
          }
          continue
        }
        cycleDeferred++
        recordSourceSession(partialSessionsBySource,sourceCategory,result.session_key)
        nextFiles[item.file_key]={
          file_key:item.file_key,host:item.host,source:sourceCategory,
          mark:prior?.mark??item.mark,
          ...(prior?.file_id_hash?{file_id_hash:prior.file_id_hash}:{}),
          session_key:result.session_key,
          status:'partial',reason:decision.reason??'INCOMPLETE_TURN',
          ...(prior?.cursor?{cursor:prior.cursor}:{}),
          ...(prior?.next!==undefined?{next:prior.next}:{}),
          ...(prior?.parser?{parser:prior.parser}:{}),
          ...(prior?.last_synced_at?{last_synced_at:prior.last_synced_at}:{})
        }
        continue
      }

      const {recheckRoot}=result
      const recheck=(approved:()=>void)=>()=>{
        approved()
        if (checkedBindings!==undefined)
          requireThat(checkedBindings===statMark(join(home(),'bindings.json')),'SYNC_STATE_CHANGED',3)
        try { recheckRoot?.() } catch { throw new Fault('SYNC_STATE_CHANGED',3) }
      }
      const checkApproval=recheck(approval.check)
      const writeOpts={kept,busyTimeoutMs,beforeCommit:()=>hooks?.onStage?.('before_session_commit')}
      const terminalReason=!result.parser && sourceCategory==='claude_subagents' && decision.terminal
        ? TERMINAL_CONFIRMED_REASON
        : undefined
      try {
        const prefix=collectPrefix && (item.host==='codex'||item.host==='claude')
          ? await prepareCheckpoint(binding,item.host,item.path,saved,checkApproval,{
              cycle:{kept,dryRun,item,unchanged:group ? found=>{group.item(found.path,found.mark);return true} : unchangedSource,defer:recheck(approval.defer)},busyTimeoutMs,accepted,validated:'completedPosition' in result?result:undefined,
              rooted,
              onRead:bytes=>{readBytes+=bytes;hooks?.onFileRead?.(item.path,bytes)}
            })
          : undefined
        const checkSource=()=>{
          if (prefix) requireThat(prefix.result.partial && prefix.result.mark===result.mark &&
            prefix.result.session_key===result.session_key,'SOURCE_CHANGED',3)
        }
        if (!dryRun) checkSource()
        const batch=prefix?.result.batch??result.batch
        if ((decision.canStore || prefix) && batch) {
          const savedResult=dryRun
            ? previewSession(binding,batch,dryRunOverlay,kept,prefix && {
                busyTimeoutMs,checkSource,checkBase:prefix.checkBase,guard:prefix.guard
              })
            : storeSession(binding,batch,prefix?.parser??result.parser,prefix?.guard??checkApproval,
                {...writeOpts,checkBase:base=>{
                  if (prefix) readBytes+=prefix.checkBase(base)
                  else checkSyncReplay(base,batch)
                }})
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
          if (prefix) {
            cycleDeferred++
            recordSourceSession(partialSessionsBySource,sourceCategory,result.session_key)
            nextFiles[item.file_key]=prefix.tracked
            // The session may be live. Growth after this point leaves the stored turns valid.
            if (!dryRun) prefixChecks.push(prefix.checkCurrent)
            continue
          }
          const confirmed=dryRun?undefined:checkpoint(binding,result.session_key,busyTimeoutMs,kept)
          observedTerminalByFile.set(item.file_key,decision.terminal)
          nextFiles[item.file_key]=dryRun
            ? {file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
                session_key:result.session_key,status:'synced',...(terminalReason?{reason:terminalReason}:{})}
            : {
                file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
                file_id_hash:result.fileIdHash,session_key:result.session_key,status:'synced',
                ...(terminalReason?{reason:terminalReason}:{}),
                cursor:result.cursor,next:confirmed?.next??(batch.start+batch.events.length),
                ...(result.cursor.format==='jsonl' && result.parser && !result.recheckRoot?{parser:result.parser}:{}),
                last_synced_at:now
              }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          if (!dryRun) catStats.last_success_at=now
        } else if (decision.canAdvanceCursor && prior?.cursor && result.cursor.format==='jsonl') {
          if (!dryRun && result.cursor.position>prior.cursor.position) {
            advanceCursor(binding,result.session_key,prior.cursor.fingerprint,result.cursor,result.parser,checkApproval,writeOpts)
          }
          observedTerminalByFile.set(item.file_key,decision.terminal)
          nextFiles[item.file_key]=dryRun
            ? {file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
                session_key:result.session_key,status:'synced',...(terminalReason?{reason:terminalReason}:{})}
            : {
                file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
                file_id_hash:result.fileIdHash,session_key:result.session_key,status:'synced',
                ...(terminalReason?{reason:terminalReason}:{}),
                cursor:result.cursor,
                ...(prior.next!==undefined?{next:prior.next}:{}),
                ...(result.parser && !result.recheckRoot?{parser:result.parser}:{}),
                last_synced_at:now
              }
          recordSourceSession(syncedSessionsBySource,sourceCategory,result.session_key)
          if (!dryRun) catStats.last_success_at=now
        }
      } catch (caught) {
        let error=caught
        // A lost approval comes before anything that was found while it was assumed.
        approval.settle()
        // Only a replayed prefix has not had its path resolved yet.
        if (early && collectPrefix && error instanceof Fault && (error.exit===2 || error.exit===3)) {
          try { requirePlaced(item.path) } catch (moved) { error=moved }
        }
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
        if (!(error instanceof Fault) || (error.exit!==3 && !(collectPrefix && error.exit===2))) throw error
        if (collectPrefix && error.code==='EXCLUDED') {
          cycleExcluded++
          nextFiles[item.file_key]={...prior,file_key:item.file_key,host:item.host,source:sourceCategory,
            mark:item.mark,session_key:result.session_key,status:'excluded',reason:'EXCLUDED'}
          continue
        }
        if (['SYNC_PAUSED','SYNC_DISABLED','SYNC_STATE_CHANGED','SCOPE_CHANGED','UNBOUND'].includes(error.code)) throw error
        if (collectPrefix && error.code==='SOURCE_CHANGED' && grew(item.path,item.mark)) {
          cycleDeferred++
          nextFiles[item.file_key]={...(prior??{file_key:item.file_key,host:item.host,source:sourceCategory,mark:item.mark}),
            session_key:result.session_key,status:'partial',reason:'CONCURRENT_WRITE'}
          recordSourceSession(partialSessionsBySource,sourceCategory,result.session_key)
          continue
        }
        // Distinguish a verified shorter archived copy (new file_key) from genuine truncation/conflict.
        const shrunkSameFile=!!(prior && prior.session_key===result.session_key &&
          prior.cursor && result.report.source_bytes<prior.cursor.position)
        let prefixStatus:'match'|'conflict'|'not_stored'|'excluded'='conflict'
        if (!collectPrefix && !shrunkSameFile && error.code==='SOURCE_CHANGED' && result.batch && result.batch.start===0) {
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
          observedTerminalByFile.set(item.file_key,decision.terminal)
          nextFiles[item.file_key]={
            file_key:item.file_key,host:item.host,source:sourceCategory,mark:result.mark,
            ...(dryRun?{}:{file_id_hash:result.fileIdHash,last_synced_at:now}),
            ...(terminalReason?{reason:terminalReason}:{}),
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
    if (group && !await group.holds()) throw new Ungrouped()
    approval.settle()
    if (collectionYielded) {
      release(kept)
      finalizeYield(true)
      break
    }

    for (const [src,set] of syncedSessionsBySource) sources[src]!.synced_sessions=set.size
    for (const [src,set] of partialSessionsBySource) sources[src]!.partial_sessions=set.size

    const terminalBySession=new Map<string,SessionTerminalHint>()
    for (const tf of Object.values(nextFiles)) {
      if (!tf.session_key) continue
      const prev=terminalBySession.get(tf.session_key)
      if (tf.status==='synced') {
        const hint=resolveTerminalHint({
          host:tf.host,
          source:tf.source,
          status:tf.status,
          parser:tf.parser,
          reason:tf.reason,
          observedTerminal:observedTerminalByFile.get(tf.file_key)
        })
        terminalBySession.set(tf.session_key,{
          terminal:hint.terminal || Boolean(prev?.terminal),
          archived:hint.archived || Boolean(prev?.archived)
        })
      } else if (tf.status==='partial' && !prev) {
        terminalBySession.set(tf.session_key,resolveTerminalHint({
          host:tf.host,
          source:tf.source,
          status:tf.status,
          parser:tf.parser
        }))
      }
    }
    // Nothing was stored and no file moved on. Then the boundaries can be settled as well, and one save records the
    // whole run. The disk writes that state while this thread compares the boundaries.
    const same=!dryRun && !hooks?.onStage && proof && sameFiles(saved.files,nextFiles)
    if (!same) release(kept)
    let settled:ReturnType<typeof settledBoundaries>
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
      let ready:ReadyState|undefined
      if (same) {
        const plan=prepareState({...nextState,derivation:{status:'complete',failed:0,recovered:0,conflicts:0,reasons:[],
          proposed:0,held:0,last_success_at:new Date().toISOString()}})
        const staging=stageAsync(join(home(),'projects',binding.project_id,'.sync-state'),plan.payload).catch(()=>undefined)
        kept.reading=staging
        try {
          settled=settledBoundaries(binding,{incremental:true,idleMs:config.idleMs,now:config.now,terminalBySession,busyTimeoutMs,proof})
        } catch { /* the ordinary pass below reports it */ }
        release(kept)
        const temp=await staging
        if (settled) ready={...plan,temp}
        else if (temp) try { unlinkSync(temp) } catch { /* already gone */ }
      }
      try {
        collected=saveSyncState(binding,nextState,saved,true,{
          ready,
          busyTimeoutMs,
          manifestProof,
          checkCurrent:p=>{for (const check of prefixChecks) check(p)},
          beforeCommit:()=>hooks?.onStage?.('before_collection_state_save')
        })
        if (Object.keys(nextFastPath).length>0 || Object.keys(priorFastPath).length>0) {
          try { saveFastPathCache(binding,nextFastPath,savedFastPath) } catch { /* non-critical optimization cache */ }
        }
      } catch (error) {
        if (scheduled && error instanceof Fault && error.code==='BUSY') {
          finalizeYield(false)
          break
        }
        throw error
      }
    }

    const derivationGuard=collected?createActiveGuard(binding,collected,manifestProof):undefined
    let boundaryReport=settled!
    if (!settled) try {
      boundaryReport=reconcileBoundaries(binding,{
        incremental:true,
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
    if (dryRun && approval.used) approval.check()
    proposals.push(...boundaryReport.proposal_ids)
    heldRanges=boundaryReport.held
    if (collected && !settled) {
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
  const firstDecision=decideCollection({
    host,
    child:first.child,
    unknownParent:first.unknownParent,
    pendingBytes:first.report.pending_bytes,
    terminalTurn:first.report.terminal_turn,
    validEventCount:first.report.events
  })
  requireThat(firstDecision.canStore,firstDecision.reason??'INCOMPLETE_TURN',3)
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
  let prevParser:ParserContext|undefined=first.recheckRoot?undefined:first.parser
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
    const nextDecision=decideCollection({
      host,
      child:next.child,
      unknownParent:next.unknownParent,
      pendingBytes:next.report.pending_bytes,
      terminalTurn:next.report.terminal_turn,
      validEventCount:next.report.events,
      hasPriorCursor:true
    })
    if (!nextDecision.canStore && !nextDecision.canAdvanceCursor) {
      if (nextDecision.reason==='PARENT_UNKNOWN') throw new Fault('PARENT_UNKNOWN',3)
      deferred++
      continue
    }
    if (nextDecision.canStore && next.batch) {
      const saved=storeSession(binding,next.batch,next.parser)
      requireThat(saved.status==='stored','EXCLUDED',3)
      added+=saved.added
      prevNext=next.batch.start+next.batch.events.length
    } else if (nextDecision.canAdvanceCursor && next.cursor.position>prevCursor.position) {
      advanceCursor(binding,plan.session_key,prevCursor.fingerprint,next.cursor,next.parser)
    }
    prevCursor=next.cursor
    prevParser=next.recheckRoot?undefined:next.parser
  }
  return {status:'stored',host,session_key:plan.session_key,added,deferred,
    metrics:{read_bytes:readBytes,incremental_reads:incrementalReads,full_reads:fullReads,fallbacks,
      elapsed_ms:Number((performance.now()-startedAt).toFixed(3))}}
}
