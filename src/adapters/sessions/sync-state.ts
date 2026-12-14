import { lstatSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { Fault, inputDigest, requireThat, uuid } from '../../domain/records.js'
import { agySource, cursor, key, parserContext } from '../../domain/session.js'
import { forServer, home, type Binding } from '../../store/bindings.js'
import { stage } from '../../store/files.js'
import { transaction } from '../../store/session-index.js'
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

function readState(binding:Binding,path:string) {
  const stat=lstatSync(path,{throwIfNoEntry:false})
  if (!stat) return undefined
  requireThat(stat.isFile() && stat.nlink===1,'RECOVERY_REQUIRED',4)
  const parsed=syncStateSchema.parse(JSON.parse(readFileSync(path,'utf8')))
  requireThat(parsed.project_id===binding.project_id,'RECOVERY_REQUIRED',4)
  return parsed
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

function checkSnapshot(current:SyncState|undefined,expected:SyncState|undefined) {
  requireThat(JSON.stringify(current)===JSON.stringify(expected),'SYNC_STATE_CHANGED',3)
}

export function checkActiveSnapshot(binding:Binding,expected:SyncState) {
  checkSnapshot(activeSync(binding),expected)
}

export function saveSyncState(binding:Binding,state:SyncState,expected:SyncState|undefined,active=false) {
  const validated=syncStateSchema.parse(state)
  requireThat(validated.binding_id===binding.binding_id && validated.project_id===binding.project_id,'UNBOUND',3)
  transaction(binding,true,p=>{
    verifyBinding(binding)
    checkSnapshot(active?activeSync(binding):loadSyncState(binding),expected)
    const dir=join(p.root,'collection')
    if (!lstatSync(dir,{throwIfNoEntry:false})) mkdirSync(dir,{mode:0o700})
    requireThat(lstatSync(dir).isDirectory(),'RECOVERY_REQUIRED',4)
    const {path}=syncSlot(binding)
    renameSync(stage(path,JSON.stringify(validated)+'\n'),path)
  })
  return validated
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
export function enableSync(binding:Binding,manifest:string,apply?:string,firstRun=false) {
  verifyBinding(binding)
  const {file,entries,manifestDigest}=readManifest(manifest)
  const candidates=discoverEntries(entries)
  const existing=loadSyncState(binding)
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
    const bucket=inventory[c.source]!
    if (c.unavailable) {bucket.unavailable++;continue}
    bucket.files++
    bucket.source_bytes+=c.bytes
  }
  const sameScope=existing?.scope_digest===scopeDigest && existing.manifest_digest===manifestDigest &&
    existing.manifest_path===file && !expansion.changed
  const schedule=!!(sameScope && existing.schedule)
  const scopeReview=inputDigest('sync enable',[binding.binding_id,binding.root,home(),file,manifestDigest,entries,
    existing?.status??'none',existing?.scope_digest??null,existing?.agy_support,agy_support,support_changes,schedule])
  const digest=firstRun?inputDigest('sync start',[scopeReview,candidates.map(c=>[c.file_key,c.mark,c.reason])]):scopeReview
  if (apply===undefined) {
    return {status:'preview' as const,project_id:binding.project_id,state:'active' as const,
      first_run:firstRun,schedule,
      scope_digest:scopeDigest,enabled_sources:enabled,blocked,expansion,support_changes,inventory,digest}
  }
  requireThat(apply===digest,'CONFLICT',3)
  const recheck=readManifest(manifest)
  requireThat(recheck.manifestDigest===manifestDigest && isSameScope(recheck.entries,entries),'SOURCE_CHANGED',3)
  verifyBinding(binding)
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
  saveSyncState(binding,nextState,existing)
  return {status:'enabled' as const,project_id:binding.project_id,state:'active' as const,
    scope_digest:scopeDigest,enabled_sources:enabled,blocked,expansion,support_changes}
}

export function syncStatus(binding:Binding) {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  const blocked=blockedSources(binding,saved)
  let reapproval=false
  if (saved?.status==='active') {
    try { activeSync(binding) } catch (error) {
      if (!(error instanceof Fault && error.code==='SCOPE_CHANGED')) throw error
      reapproval=true
    }
    if (Object.values(blocked).includes('AGY_REAPPROVAL_REQUIRED')) reapproval=true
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
      tracked_files:0,sources:emptySources([],blocked),blocked}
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
    blocked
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
  }
  return {status:'disabled' as const,project_id:binding.project_id}
}

export function activeSync(binding:Binding,source?:string) {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  if (!saved || saved.status==='disabled') throw new Fault('SYNC_DISABLED',3)
  if (saved.status==='paused') throw new Fault('SYNC_PAUSED',3)
  requireThat(saved.manifest_path && saved.manifest_digest && saved.scope_digest,'SCOPE_CHANGED',3)
  if (source!==undefined) {
    requireThat(!relative(resolve(source),saved.manifest_path),'SCOPE_CHANGED',3)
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
  return saved
}
