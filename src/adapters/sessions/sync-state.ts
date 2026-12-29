import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { z } from '../../domain/z.js'
import { Fault, hash, inputDigest, requireThat, uuid } from '../../domain/records.js'
import { agySource, cursor, key, parserContext } from '../../domain/session.js'
import { forServer, home, type Binding } from '../../store/bindings.js'
import { replaceFile, stage } from '../../store/files.js'
import type { IndexHealth } from '../../store/project.js'
import { fingerprint } from '../../store/recall-catalog.js'
import { checkKept, transaction, type Kept } from '../../store/session-index.js'
import { discoverEntries, readManifest, scopeSchema, type ScopeEntry } from './discover.js'
import { agyScopeBlocks } from './agy-scope.js'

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
export type SyncSourceStatus=z.infer<typeof syncSourceStatus>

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
export type TrackedFile=z.infer<typeof trackedFile>

const count=z.number().int().nonnegative()
const syncStateSchema=z.strictObject({
  schema_version:z.literal(1),
  project_id:uuid,
  binding_id:uuid,
  status:z.enum(['active','paused','disabled']),
  updated_at:z.string(),
  manifest_path:z.string().optional(),
  manifest_digest:key.optional(),
  scope_digest:key.optional(),
  agy_support:z.partialRecord(agySource,key).optional(),
  entries:z.array(scopeSchema.element),
  last_run_at:z.string().optional(),
  last_success_at:z.string().optional(),
  schedule:z.strictObject({target:key,registered_at:z.string(),last_invocation_at:z.string().optional()}).optional(),
  collection:z.strictObject({
    status:z.enum(['complete','partial','held','blocked']),added_events:count,held:count,partial:count,
    trigger:z.enum(['start','manual','scheduled'])
  }).optional(),
  derivation:z.strictObject({
    status:z.enum(['pending','complete','failed','conflict']),failed:count,recovered:count,conflicts:count,
    proposed:count.optional(),held:count.optional(),
    reasons:z.array(z.string()),last_success_at:z.string().optional()
  }).optional(),
  sources:z.record(z.string(),syncSourceStatus),
  files:z.record(key,trackedFile)
})
export type SyncState=z.infer<typeof syncStateSchema>

export function verifyBinding(binding:Binding) {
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

// Directory-only inventories and v1 final-pair approvals cannot authorize v2 reads.
function supportFor(binding:Binding,entries:ScopeEntry[]) {
  const blocked=agyScopeBlocks(entries)
  return Object.fromEntries(agySource.options.filter(name=>!blocked[name])
    .map(name=>[name,inputDigest('agy public batch v2',[binding.project_id,binding.binding_id,
      entries.filter(e=>e.source===name)])]))
}

export function blockedSources(binding:Binding,state?:Pick<SyncState,'entries'|'agy_support'>) {
  const supported=supportFor(binding,state?.entries??[])
  const blocked=agyScopeBlocks(state?.entries??[])
  for (const name of agySource.options) {
    if (supported[name] && state?.agy_support?.[name]!==supported[name])
      blocked[name]='AGY_REAPPROVAL_REQUIRED'
  }
  return blocked
}

export function emptySources(entries:ScopeEntry[],blocked:Record<string,string>,prior?:Record<string,SyncSourceStatus>) {
  const enabled=enabledSet(entries)
  const out:Record<string,SyncSourceStatus>={}
  for (const name of ALL_SOURCES) {
    const blocked_reason=blocked[name]
    const prev=prior?.[name]
    out[name]={
      enabled:enabled.has(name),
      ...(blocked_reason?{blocked_reason}:{}),
      files:0,synced_sessions:0,held_files:0,partial_sessions:0,
      ...(prev?.last_success_at?{last_success_at:prev.last_success_at}:{}),
    }
  }
  return out
}

const written=new Map<string,string>()

// The digest of the state that was last checked and saved. The file is still read in full by every command. When its
// bytes are the ones that were checked, the same check is not repeated. Never evidence: without a match everything is
// checked. Raise CHECKED when syncStateSchema or a schema inside it changes.
const CHECKED='sync state 1'
const checkedFile=(binding:Binding)=>join(home(),'projects',binding.project_id,'checked-sync-'+binding.binding_id+'.json')
const sameBytes=(binding:Binding,bytes:Buffer)=>{
  try {
    const mark=JSON.parse(readFileSync(checkedFile(binding),'utf8'))
    return mark.schema===CHECKED && mark.project_id===binding.project_id && mark.binding_id===binding.binding_id && mark.digest===hash(bytes)
  } catch { return false }
}
function markChecked(binding:Binding,payload:string) {
  try {
    const mark={schema:CHECKED,project_id:binding.project_id,binding_id:binding.binding_id,digest:hash(payload)}
    // Without waiting for the disk: a mark that is lost or cut short matches nothing.
    const path=checkedFile(binding),temp=path+'.'+process.pid+'.tmp'
    writeFileSync(temp,JSON.stringify(mark)+'\n',{mode:0o600})
    replaceFile(temp,path)
  } catch { /* the next command checks the whole state */ }
}

function readState(binding:Binding,path:string) {
  const stat=lstatSync(path,{throwIfNoEntry:false})
  if (!stat) return undefined
  requireThat(stat.isFile() && stat.nlink===1,'RECOVERY_REQUIRED',4)
  const bytes=readFileSync(path),raw=bytes.toString('utf8')
  // These very bytes were validated before they were written, by this process or by an earlier one.
  const parsed:SyncState=written.get(path)===raw || sameBytes(binding,bytes) ? JSON.parse(raw) : syncStateSchema.parse(JSON.parse(raw))
  requireThat(parsed.project_id===binding.project_id,'RECOVERY_REQUIRED',4)
  return remember(parsed)
}

// Keep the original file with its owner. Other checkouts never adopt its consent or cursor.
function syncSlot(binding:Binding) {
  const root=join(home(),'projects',binding.project_id)
  const own=join(root,'sync-'+binding.binding_id+'.json')
  const state=readState(binding,own)
  if (state) {
    requireThat(state.binding_id===binding.binding_id,'RECOVERY_REQUIRED',4)
    return {path:own,state}
  }
  const path=join(root,'collection','sync-state.json')
  const legacy=readState(binding,path)
  if (legacy && legacy.binding_id!==binding.binding_id) return {path:own,state:undefined}
  return {path,state:legacy}
}

export function loadSyncState(binding:Binding) {
  return syncSlot(binding).state
}

// The start of a session only asks whether this checkout has a state of its own. The checked bytes answer that.
export function hasSyncState(binding:Binding) {
  const root=join(home(),'projects',binding.project_id)
  // The mark names this checkout, so an older shared file that matches it belongs to this checkout too.
  for (const path of [join(root,'sync-'+binding.binding_id+'.json'),join(root,'collection','sync-state.json')]) {
    const stat=lstatSync(path,{throwIfNoEntry:false})
    if (!stat) continue
    if (stat.isFile() && stat.nlink===1 && sameBytes(binding,readFileSync(path))) return true
    break
  }
  return !!loadSyncState(binding)
}

function checkSnapshot(current:SyncState|undefined,expected:SyncState|undefined) {
  requireThat(JSON.stringify(current)===JSON.stringify(expected),'SYNC_STATE_CHANGED',3)
}

export type VerifiedManifest={
  file:string
  raw:string
  stamp:string
  manifestDigest:string
  scopeDigest:string
}

function verifyLiveManifest(saved:SyncState,proof?:VerifiedManifest):VerifiedManifest {
  requireThat(saved.manifest_path && saved.manifest_digest && saved.scope_digest,'SCOPE_CHANGED',3)
  const file=saved.manifest_path
  if (proof && proof.file===file && proof.manifestDigest===saved.manifest_digest && proof.scopeDigest===saved.scope_digest) {
    const stat=lstatSync(file,{bigint:true,throwIfNoEntry:false})
    if (!stat || !stat.isFile() || stat.nlink!==1n || stat.size>1024*1024) throw new Fault('SCOPE_CHANGED',3)
    let real:string
    try { real=realpathSync.native(file) } catch { throw new Fault('SCOPE_CHANGED',3) }
    if (relative(file,real)) throw new Fault('SCOPE_CHANGED',3)
    let raw:string
    try { raw=readFileSync(file,'utf8') } catch { throw new Fault('SCOPE_CHANGED',3) }
    if (raw===proof.raw) return proof
  }
  let liveManifest:ReturnType<typeof readManifest>
  try {
    liveManifest=readManifest(file)
  } catch {
    throw new Fault('SCOPE_CHANGED',3)
  }
  const liveScopeDigest=inputDigest('sync scope entries',liveManifest.entries)
  requireThat(liveManifest.manifestDigest===saved.manifest_digest &&
    isSameScope(liveManifest.entries,saved.entries) &&
    liveScopeDigest===saved.scope_digest,'SCOPE_CHANGED',3)
  return {
    file:liveManifest.file,
    raw:liveManifest.raw,
    stamp:fingerprint(liveManifest.stat),
    manifestDigest:liveManifest.manifestDigest,
    scopeDigest:liveScopeDigest
  }
}

function readSlotRaw(binding:Binding):{path:string,raw:string}|undefined {
  const root=join(home(),'projects',binding.project_id)
  const own=join(root,'sync-'+binding.binding_id+'.json')
  const ownStat=lstatSync(own,{throwIfNoEntry:false})
  if (ownStat) {
    requireThat(ownStat.isFile() && ownStat.nlink===1,'RECOVERY_REQUIRED',4)
    return {path:own,raw:readFileSync(own,'utf8')}
  }
  const legacy=join(root,'collection','sync-state.json')
  const legacyStat=lstatSync(legacy,{throwIfNoEntry:false})
  if (!legacyStat) return undefined
  requireThat(legacyStat.isFile() && legacyStat.nlink===1,'RECOVERY_REQUIRED',4)
  return {path:legacy,raw:readFileSync(legacy,'utf8')}
}

// A run compares the slot with the same loaded or saved state many times. Neither is changed after that.
const raws=new WeakMap<SyncState,string>()
function rawOf(state:SyncState) {
  let raw=raws.get(state)
  if (raw===undefined) raws.set(state,raw=JSON.stringify(state)+'\n')
  return raw
}

// Returns the slot whose bytes matched, so that a writer need not read and parse it again to find it.
export function checkActiveSnapshot(binding:Binding,expected:SyncState,proof?:VerifiedManifest):string|undefined {
  verifyBinding(binding)
  if (proof && expected.status==='active' && expected.binding_id===binding.binding_id &&
      expected.project_id===binding.project_id) {
    const live=readSlotRaw(binding)
    if (live?.raw===rawOf(expected)) {
      verifyLiveManifest(expected,proof)
      return live.path
    }
  }
  checkSnapshot(activeSync(binding),expected)
}

export function createActiveGuard(binding:Binding,expected:SyncState,proof:VerifiedManifest) {
  const expectedRaw=rawOf(expected)
  return () => {
    verifyBinding(binding)
    if (expected.status==='active' && expected.binding_id===binding.binding_id &&
        expected.project_id===binding.project_id) {
      if (readSlotRaw(binding)?.raw===expectedRaw) {
        verifyLiveManifest(expected,proof)
        return
      }
    }
    checkSnapshot(activeSync(binding),expected)
  }
}

const WINDOW_MS=50
// Many short read-only steps can share one approval check. Each window begins with a check, and settle() checks
// again before any result of the window is used, so a change in between still ends the run. The time limit
// keeps a slow step, such as a large file, from reading on for long after the approval is gone.
// Writes do not use a window. They call check() inside their own transaction.
export function approvalWindow(guard:()=>void,kept:Kept) {
  const store=realpathSync.native(home())
  let last=-Infinity,open=false,folders=false,used=false
  const fresh=()=>performance.now()-last<WINDOW_MS
  const check=()=>{
    guard()
    requireThat(realpathSync.native(home())===store,'SYNC_STATE_CHANGED',3)
    if (folders) checkKept(kept)
    last=performance.now()
    open=false
    folders=false
  }
  return {
    check,
    defer() {
      used=true
      if (!fresh()) check()
      open=true
    },
    lease() {
      if (!open || !fresh()) return false
      folders=true
      return true
    },
    settle() { if (open) check() },
    get used() { return used }
  }
}

// A run carries the entry of an unchanged file over as the same object. It was validated when it was read or
// saved and is replaced, never edited, so only a new entry needs the schema again.
const validFiles=new WeakSet<TrackedFile>()
function remember(state:SyncState) {
  for (const file of Object.values(state.files)) validFiles.add(file)
  return state
}
function validate(state:SyncState):SyncState {
  const out=syncStateSchema.parse({...state,files:{}})
  for (const [id,file] of Object.entries(state.files))
    out.files[key.parse(id)]=validFiles.has(file)?file:trackedFile.parse(file)
  return remember(out)
}

export type ReadyState={validated:SyncState,payload:string,temp?:string}
export function prepareState(state:SyncState):ReadyState {
  const validated=validate(state)
  return {validated,payload:rawOf(validated)}
}

export type SaveSyncStateOptions={
  // The same state, already validated, and perhaps already on disk under a temporary name.
  ready?:ReadyState
  busyTimeoutMs?:number
  manifestProof?:VerifiedManifest
  beforeCommit?:()=>void
  checkCurrent?:(project:import('../../store/project.js').Project)=>void
}

export function saveSyncState(binding:Binding,state:SyncState,expected:SyncState|undefined,active=false,options?:SaveSyncStateOptions) {
  const {validated,payload,temp:ready}=options?.ready ?? prepareState(state)
  requireThat(validated.binding_id===binding.binding_id && validated.project_id===binding.project_id,'UNBOUND',3)
  const root=join(home(),'projects',binding.project_id)
  let stagedTemp=ready,target=''
  try {
    if (!stagedTemp && lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) {
      stagedTemp=stage(join(root,'.sync-state'),payload)
    }
    options?.beforeCommit?.()
    transaction(binding,true,p=>{
      let slot:string|undefined
      if (active && expected && options?.manifestProof) {
        slot=checkActiveSnapshot(binding,expected,options.manifestProof)
      } else {
        verifyBinding(binding)
        checkSnapshot(active?activeSync(binding):loadSyncState(binding),expected)
      }
      options?.checkCurrent?.(p)
      const dir=join(p.root,'collection')
      if (!lstatSync(dir,{throwIfNoEntry:false})) mkdirSync(dir,{mode:0o700})
      requireThat(lstatSync(dir).isDirectory(),'RECOVERY_REQUIRED',4)
      const path=slot ?? syncSlot(binding).path
      const temp=stagedTemp ?? stage(path,payload)
      replaceFile(temp,path)
      if (temp===stagedTemp) stagedTemp=undefined
      target=path
    },options?.busyTimeoutMs)
    if (written.size>16) written.clear()
    written.set(target,payload)
    markChecked(binding,payload)
    return validated
  } finally {
    if (stagedTemp) {
      try { unlinkSync(stagedTemp) } catch { /* already moved or removed */ }
    }
  }
}

function entryKey(e:ScopeEntry) {
  return e.source+':'+(process.platform==='win32'?e.root.toLowerCase():e.root)+
    (e.conversations?':'+inputDigest('agy scope',e.conversations):'')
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
export function enableSync(binding:Binding,manifest:string,apply?:string,firstRun=false,initialScope?:ScopeEntry[]) {
  if (!initialScope) verifyBinding(binding)
  const {file,entries,manifestDigest}=readManifest(manifest)
  const existing=loadSyncState(binding)
  // A new project has no file cursors to preserve. Leave the inventory to runSync.
  if (initialScope) requireThat(!existing && !firstRun && isSameScope(initialScope,entries) && entries.every(e=>!e.source.startsWith('agy_')),'CONFLICT',3)
  const candidates=initialScope ? [] : discoverEntries(entries)
  const agy_support=supportFor(binding,entries)
  const blocked=blockedSources(binding,{entries,agy_support})
  const support_changes=agySource.options.filter(name=>existing?.agy_support?.[name]!==agy_support[name])
    .map(source=>({source,access:agy_support[source]?'full_reconcile':'blocked'}))
  const scopeDigest=inputDigest('sync scope entries',entries)
  const expansion=scopeDiff(existing && existing.status!=='disabled'?existing.entries:undefined,entries)
  if (support_changes.length) expansion.changed=true
  if (support_changes.some(c=>c.access==='full_reconcile')) expansion.expanded=true
  const enabled=[...enabledSet(entries)].sort()
  const inventory=Object.fromEntries(ALL_SOURCES.map(s=>[s,{files:0,unavailable:0,source_bytes:0}]))
  for (const c of candidates) {
    if (c.sidecar) continue
    const bucket=inventory[c.source]!
    if (c.unavailable) {bucket.unavailable++;continue}
    bucket.files++
    bucket.source_bytes+=c.bytes
  }
  const sameScope=existing?.scope_digest===scopeDigest && existing.manifest_digest===manifestDigest &&
    existing.manifest_path===file && !expansion.changed
  const schedule=!!(sameScope && existing.schedule)
  const scheduleResetWarning=Boolean(existing?.schedule && !sameScope)
  const scopeReview=inputDigest('sync enable',[binding.binding_id,binding.root,home(),file,manifestDigest,entries,
    existing?.status??'none',existing?.scope_digest??null,existing?.agy_support,agy_support,support_changes,schedule,scheduleResetWarning])
  const digest=firstRun?inputDigest('sync start',[scopeReview,candidates.map(c=>[c.file_key,c.mark,c.reason])]):scopeReview
  if (apply===undefined) {
    return {status:'preview' as const,project_id:binding.project_id,state:'active' as const,
      first_run:firstRun,schedule,
      schedule_reset_warning:scheduleResetWarning,
      ...(scheduleResetWarning?{
        schedule_reregister_instructions:'범위 변경으로 기존 활성 예약이 해제됩니다. 먼저 일치하는 관리 예약을 해제(moonmem session sync unschedule --dry-run -> --apply <digest>)하고, 범위 승인 후 moonmem session sync schedule --dry-run -> --apply <digest>로 다시 등록하세요.'
      }:{}),
      scope_digest:scopeDigest,enabled_sources:enabled,blocked,expansion,support_changes,inventory,digest}
  }
  requireThat(apply===digest,'CONFLICT',3)
  const recheck=readManifest(manifest)
  requireThat(recheck.manifestDigest===manifestDigest && isSameScope(recheck.entries,entries),'SOURCE_CHANGED',3)
  if (!initialScope) verifyBinding(binding)
  const allowedKeys=new Set(candidates.map(c=>c.file_key))
  const preservedFiles:Record<string,TrackedFile>={}
  if (existing) {
    for (const [fk,tf] of Object.entries(existing.files)) {
      if (allowedKeys.has(fk) && (tf.host!=='agy' ||
        !support_changes.some(c=>c.source===tf.source))) preservedFiles[fk]=tf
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
    entries,agy_support,
    ...(sameScope?{last_run_at:existing.last_run_at,last_success_at:existing.last_success_at,
      collection:existing.collection,derivation:existing.derivation,schedule:existing.schedule}:{}),
    sources:sameScope?existing.sources:emptySources(entries,blocked),
    files:preservedFiles
  }
  saveSyncState(binding,nextState,existing,false,initialScope ? {busyTimeoutMs:0} : undefined)
  invalidateFastPathCache(binding)
  return {status:'enabled' as const,project_id:binding.project_id,state:'active' as const,
    scope_digest:scopeDigest,enabled_sources:enabled,blocked,expansion,support_changes}
}

export function invalidateFastPathCache(binding:Pick<Binding,'binding_id'|'project_id'>) {
  const path=join(home(),'projects',binding.project_id,'fastpath-'+binding.binding_id+'.json')
  try {
    if (lstatSync(path,{throwIfNoEntry:false})) unlinkSync(path)
  } catch { /* ignore cleanup error */ }
}

export const HISTORICAL_QUARANTINE_REASONS=new Set(['CWD_DELETED_UNKNOWN'])

export function syncStatus(binding:Binding) {
  return syncStatusSnapshot(binding).report
}

export function syncStatusSnapshot(binding:Binding) {
  verifyBinding(binding)
  const state=loadSyncState(binding)
  return {state,report:buildSyncStatus(binding,state)}
}

function buildSyncStatus(binding:Binding,saved:SyncState|undefined) {
  const blocked=blockedSources(binding,saved)
  let reapproval=false
  if (saved?.status==='active') {
    try { verifyLiveManifest(saved) } catch (error) {
      if (!(error instanceof Fault && error.code==='SCOPE_CHANGED')) throw error
      reapproval=true
    }
    if (Object.values(blocked).includes('AGY_REAPPROVAL_REQUIRED')) reapproval=true
  }
  const held_by_reason:Record<string,number>={}
  let historical_quarantine=0
  let actionable=0
  if (saved) {
    for (const tf of Object.values(saved.files)) {
      if (tf.status!=='held') continue
      const reason=tf.reason??'UNKNOWN'
      held_by_reason[reason]=(held_by_reason[reason]??0)+1
      if (HISTORICAL_QUARANTINE_REASONS.has(reason)) historical_quarantine++
      else actionable++
    }
  }
  const held_breakdown={
    total:historical_quarantine+actionable,
    historical_quarantine,
    actionable,
    by_reason:held_by_reason
  }
  const stages={
    approval:reapproval?'reapproval_required':saved?.status??'disabled',
    schedule:{approved:!!saved?.schedule,registration:'unchecked',registered_at:saved?.schedule?.registered_at??null,
      last_invocation_at:saved?.schedule?.last_invocation_at??null,execution:'NOT_RUN'},
    collection:saved?.collection??{status:saved?.last_run_at?'unknown':'not_run'},
    derivation:saved?.derivation??{status:saved?.last_run_at?'unknown':'not_run'},
    next:reapproval || !saved || saved.status!=='active'?'review_scope':
      saved.derivation?.status==='failed' || saved.derivation?.status==='pending'?'retry_derivation':
      saved.derivation?.status==='conflict'?'review_conflicts':saved.collection?.status==='partial'?'wait_for_completion':
      saved.collection?.status==='held' || saved.collection?.status==='blocked'?'review_sources':'run'
  }
  if (!saved) {
    return {...stages,project_id:binding.project_id,state:'disabled' as const,scope_digest:null,
      tracked_files:0,sources:emptySources([],blocked),blocked,held_breakdown}
  }
  for (const name of agySource.options) {
    if (saved.sources[name]) saved.sources[name].blocked_reason=blocked[name]
  }
  return {
    ...stages,
    project_id:binding.project_id,
    state:saved.status,
    scope_digest:saved.scope_digest??null,
    updated_at:saved.updated_at,
    last_run_at:saved.last_run_at??null,
    last_success_at:saved.last_success_at??null,
    tracked_files:Object.keys(saved.files).length,
    sources:saved.sources,
    blocked,
    held_breakdown
  }
}

export function pauseSync(binding:Binding) {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  requireThat(saved && saved.status!=='disabled','SYNC_DISABLED',3)
  if (saved.status==='active') {
    saveSyncState(binding,{...saved,status:'paused',updated_at:new Date().toISOString()},saved)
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
      sources:emptySources([],blockedSources(binding)),
      files:{}
    },saved)
    invalidateFastPathCache(binding)
  }
  return {status:'disabled' as const,project_id:binding.project_id}
}

export function activeSyncWithProof(binding:Binding,source?:string):{state:SyncState,manifest:VerifiedManifest} {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  if (!saved || saved.status==='disabled') throw new Fault('SYNC_DISABLED',3)
  if (saved.status==='paused') throw new Fault('SYNC_PAUSED',3)
  requireThat(saved.manifest_path && saved.manifest_digest && saved.scope_digest,'SCOPE_CHANGED',3)
  if (source!==undefined) {
    requireThat(!relative(resolve(source),saved.manifest_path),'SCOPE_CHANGED',3)
  }
  const manifest=verifyLiveManifest(saved)
  return {state:saved,manifest}
}

export function activeSync(binding:Binding,source?:string) {
  return activeSyncWithProof(binding,source).state
}

export type { IndexHealth }

export type SyncSummaryKind =
  | 'recovery_required'
  | 'index_stale'
  | 'disabled'
  | 'paused'
  | 'scope_check_required'
  | 'failed'
  | 'pending_reviews'
  | 'partial'
  | 'held_only'
  | 'idle'
  | 'not_run'

export type SyncSummary = {
  kind: SyncSummaryKind
  index_state: IndexHealth
  status_line: string
  alert_line: string | null
  pending_reviews: number | null
  recent_proposed: number | null
  has_held: boolean
  has_actionable_held: boolean
  actionable_held: number
  historical_quarantine_held: number
  last_success_at: string | null
}

export type SyncStatusReport = ReturnType<typeof syncStatus>

// Pure read-only status/alert summary; delivery history and dedup belong to alert-watermark.ts.
export function buildSyncSummary(
  sync: SyncStatusReport,
  indexState: IndexHealth,
  pendingReviews: number | null
): SyncSummary {
  const pending_reviews =
    indexState === 'recovery_required' || indexState === 'stale'
      ? null
      : pendingReviews ?? 0
  const recent_proposed =
    sync.derivation.status !== 'pending' &&
    'proposed' in sync.derivation &&
    typeof sync.derivation.proposed === 'number'
      ? sync.derivation.proposed
      : null
  const partial = 'partial' in sync.collection ? sync.collection.partial : 0
  const waiting = partial > 0 ? ` · 미완료 ${partial}건 (다음 동기화에서 재확인)` : ''
  const collectionHeldCount =
    'held' in sync.collection && typeof sync.collection.held === 'number' ? sync.collection.held : 0
  const derivationHeldCount =
    'held' in sync.derivation && typeof sync.derivation.held === 'number' ? sync.derivation.held : 0
  const sourceHeldCount = Object.values(sync.sources).reduce((sum, s) => sum + s.held_files, 0)
  const collectionHeld = sync.collection.status === 'held' || collectionHeldCount > 0
  const derivationHeld = derivationHeldCount > 0
  const sourceHeld = sourceHeldCount > 0
  const has_held = collectionHeld || derivationHeld || sourceHeld

  const breakdown = 'held_breakdown' in sync ? sync.held_breakdown : undefined
  const historical_quarantine_held = breakdown?.historical_quarantine ?? 0
  const breakdownActionable = breakdown?.actionable ?? 0
  const totalFileHeld = Math.max(collectionHeldCount, sourceHeldCount, historical_quarantine_held + breakdownActionable)
  const actionable_file_held = Math.max(breakdownActionable, totalFileHeld - historical_quarantine_held)
  const actionable_held = actionable_file_held + derivationHeldCount
  const has_actionable_held =
    derivationHeld ||
    actionable_file_held > 0 ||
    (sync.collection.status === 'held' && totalFileHeld === 0)
  const last_success_at = 'last_success_at' in sync ? (sync.last_success_at ?? null) : null
  const pendingSuffix = pending_reviews !== null && pending_reviews > 0 ? ` · 검토 대기 ${pending_reviews}건` : ''

  let kind: SyncSummaryKind
  let status_line: string
  let alert_line: string | null

  if (indexState === 'recovery_required') {
    kind = 'recovery_required'
    status_line = '메모리 · 색인 복구 필요 · moonmem reindex 실행'
    alert_line = status_line
  } else if (indexState === 'stale') {
    kind = 'index_stale'
    status_line = '메모리 · 상태 확인 필요'
    alert_line = status_line
  } else if (sync.state === 'disabled') {
    kind = 'disabled'
    status_line = `메모리 · 자동 수집 미설정${pendingSuffix}`
    alert_line = null
  } else if (sync.state === 'paused') {
    kind = 'paused'
    status_line = `메모리 · 자동 수집 일시중지${pendingSuffix}`
    alert_line = null
  } else if (sync.approval === 'reapproval_required' || sync.collection.status === 'blocked') {
    kind = 'scope_check_required'
    status_line = `메모리 · 수집 범위 확인 필요${pendingSuffix} · moonmem session sync status 실행`
    alert_line = status_line
  } else if (
    sync.derivation.status === 'failed' ||
    sync.derivation.status === 'conflict' ||
    sync.derivation.status === 'pending'
  ) {
    kind = 'failed'
    const detail =
      sync.derivation.status === 'pending'
        ? '파생 미완료 · moonmem session sync run 실행'
        : sync.derivation.status === 'conflict'
          ? '파생 충돌 · moonmem session sync status 확인'
          : '동기화 실패 · moonmem session sync status 확인'
    status_line = `메모리 · ${detail}${pendingSuffix}`
    alert_line = status_line
  } else if (pending_reviews !== null && pending_reviews > 0) {
    kind = 'pending_reviews'
    const recentPart = recent_proposed !== null && recent_proposed > 0 ? ` (최근 신규 ${recent_proposed}건)` : ''
    const heldPart = !has_held
      ? ''
      : historical_quarantine_held > 0 && !has_actionable_held
        ? ` · 보류 항목 있음 (과거 격리 ${historical_quarantine_held}건)`
        : historical_quarantine_held > 0 && actionable_held > 0
          ? ` · 보류 항목 있음 (조치 필요 ${actionable_held}건 · 과거 격리 ${historical_quarantine_held}건)`
          : ' · 보류 항목 있음'
    status_line = `메모리 · 검토 대기 ${pending_reviews}건${recentPart}${heldPart}${waiting} · moonmem review 실행`
    alert_line = recent_proposed === 0 && !has_actionable_held ? null : status_line
  } else if (has_held) {
    kind = 'held_only'
    if (!has_actionable_held && historical_quarantine_held > 0) {
      status_line = `메모리 · 보류 항목 있음 (과거 격리 ${historical_quarantine_held}건) · moonmem session sync status 실행`
      alert_line = null
    } else if (historical_quarantine_held > 0 && actionable_held > 0) {
      status_line = `메모리 · 보류 항목 확인 필요 (조치 필요 ${actionable_held}건 · 과거 격리 ${historical_quarantine_held}건) · moonmem session sync status 실행`
      alert_line = status_line
    } else {
      status_line = '메모리 · 보류 항목 확인 필요 · moonmem session sync status 실행'
      alert_line = status_line
    }
  } else if (partial > 0 || sync.collection.status === 'partial') {
    kind = 'partial'
    status_line = '메모리 · 수집 대기' + waiting
    alert_line = null
  } else if (sync.collection.status === 'not_run' && !('last_run_at' in sync && sync.last_run_at)) {
    kind = 'not_run'
    status_line = '메모리 · 아직 실행되지 않음 · moonmem session sync run 실행'
    alert_line = null
  } else {
    kind = 'idle'
    status_line = '메모리 · 검토 대기 없음 · 정상'
    alert_line = null
  }

  return {
    kind,
    index_state: indexState,
    status_line,
    alert_line,
    pending_reviews,
    recent_proposed,
    has_held,
    has_actionable_held,
    actionable_held,
    historical_quarantine_held,
    last_success_at
  }
}
