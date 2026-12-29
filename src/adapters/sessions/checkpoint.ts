import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { Fault, hash, requireThat } from '../../domain/records.js'
import type { Binding } from '../../store/bindings.js'
import type { Project } from '../../store/project.js'
import { fingerprint } from '../../store/recall-catalog.js'
import { checkpointWindow, state, transaction, type Kept, type State } from '../../store/session-index.js'
import { checkpoint, storeSession } from '../../store/sessions.js'
import { readCompletedPrefix } from './completed-prefix.js'
import type { ValidatedSource } from './read.js'
import { discoverEntries, type Candidate } from './discover.js'
import { activeSyncWithProof, createActiveGuard, saveSyncState, type SyncState, type TrackedFile } from './sync-state.js'

type Confirmed='synced'|'excluded'|'partial'

export function sameCursor(prior:TrackedFile,s:State|undefined) {
  return !s?.excluded && s?.cursor?.format==='jsonl' && s.cursor.position===prior.cursor?.position &&
    s.cursor.fingerprint===prior.cursor.fingerprint && s.next===prior.next
}

function unchangedKind(item:Candidate,prior:TrackedFile|undefined,preview:boolean):Confirmed|undefined {
  if (!prior?.session_key || prior.mark!==item.mark || item.reason || item.sidecar || item.host==='agy') return
  if (prior.status==='synced') return 'synced'
  if (prior.status==='excluded' && prior.reason==='EXCLUDED') return 'excluded'
  // A preview can have a more recent cursor in its overlay. Codex must read the tail.
  if (!preview && item.host==='claude' && item.source==='claude' && prior.status==='partial' &&
      prior.reason==='INCOMPLETE_TURN' && prior.cursor?.format==='jsonl' && prior.next!==undefined &&
      prior.parser?.finished===false && !prior.parser.child && !/\.jsonl\.zst$/i.test(item.path)) return 'partial'
}

// Consume only a verified, contiguous prefix of the existing candidate order.
// A miss returns control to ordinary incremental/replay handling before any later
// checkpoint is inspected. A replay of pending commits is outside this window.
export function unchangedCheckpoints(binding:Binding,candidates:Candidate[],saved:SyncState,
  preview:boolean,busyTimeoutMs:number,kept:Kept) {
  let first=0
  let confirmed:Confirmed[]=[]
  return (item:Candidate,index:number):Confirmed|undefined=>{
    if (index>=first && index<first+confirmed.length) return confirmed[index-first]
    const prior=saved.files[item.file_key]
    const kind=unchangedKind(item,prior,preview)
    if (!kind) return
    const ids=[prior!.session_key!]
    const kinds=[kind]
    for (let i=index+1;i<candidates.length && ids.length<256;i++) {
      const next=candidates[i]!
      const file=saved.files[next.file_key]
      const k=unchangedKind(next,file,preview)
      if (!k) break
      kinds.push(k)
      ids.push(file!.session_key!)
    }
    const accept=(s:State,i:number):Confirmed|undefined=>{
      const k=kinds[i]
      if (k==='partial') return s.parser?.finished===false && sameCursor(saved.files[candidates[index+i]!.file_key]!,s)
        ? 'partial' : undefined
      if (s.excluded) return 'excluded'
      if (k==='synced' && s.count>0) return 'synced'
    }
    if (ids.length>1) {
      first=index
      confirmed=checkpointWindow(binding,ids,busyTimeoutMs,kept,accept)
      if (confirmed.length) return confirmed[0]
    }
    const s=checkpoint(binding,ids[0]!,busyTimeoutMs,kept)
    return s && accept(s,0)
  }
}

type Host='codex'|'claude'
type Prefix=Awaited<ReturnType<typeof readCompletedPrefix>>

// A second copy with no new events can verify the stored prefix, but it
// cannot supply the missing end of an open main conversation.
export function checkSyncReplay(base:State|undefined,batch:Prefix['batch']) {
  if (base?.parser?.finished===false && !base.parser.child &&
      (base.host==='codex'||base.host==='claude') && !batch.start) {
    requireThat(batch.events.length>base.count,'SOURCE_CHANGED',3)
  }
}

function candidate(saved:SyncState,host:Host,path:string,discovered?:boolean) {
  const matches=discoverEntries(saved.entries,discovered?path:undefined).filter(item=>item.path===path)
  requireThat(matches.length===1,'OUT_OF_SCOPE',3)
  const item=matches[0]!
  requireThat(!item.reason,item.reason,3)
  const source=saved.sources[item.source]
  requireThat(item.host===host && source?.enabled && !source.blocked_reason &&
    (host==='claude'?item.source==='claude':['codex_jsonl','codex_archive_jsonl'].includes(item.source)),
    'UNSUPPORTED_SOURCE',3)
  const prior=saved.files[item.file_key]
  requireThat(prior?.status!=='excluded','EXCLUDED',3)
  requireThat(!prior || prior.host===host && prior.source===item.source,'SOURCE_CHANGED',3)
  if (prior?.file_id_hash) {
    const stat=lstatSync(path,{bigint:true})
    requireThat(fingerprint(stat)===item.mark && hash([stat.dev,stat.ino].join(':'))===prior.file_id_hash,
      'SOURCE_CHANGED',3)
  }
  return item
}

// A full replay compares all selected events in storeSession. Also verify the
// previous byte boundary: identical events alone cannot prove cursor continuity.
function verifyCursor(path:string,result:Prefix,base?:Pick<State,'cursor'|'next'>|TrackedFile) {
  if (!base) return 0
  const old=base.cursor
  const next=result.batch.cursor
  requireThat((base.next??0)<=result.batch.events.length,'SOURCE_CHANGED',3)
  if (!old) return 0
  requireThat(old.format==='jsonl' && old.position<=next.position,'SOURCE_CHANGED',3)
  if (old.position===next.position) {
    requireThat(old.fingerprint===next.fingerprint,'SOURCE_CHANGED',3)
    return 0
  }
  const fd=openSync(path,'r')
  try {
    requireThat(fingerprint(fstatSync(fd,{bigint:true}))===result.mark,'SOURCE_CHANGED',3)
    const tail=Buffer.alloc(Math.min(4096,old.position))
    requireThat(readSync(fd,tail,0,tail.length,old.position-tail.length)===tail.length &&
      hash(tail)===old.fingerprint,'SOURCE_CHANGED',3)
    return tail.length
  } finally { closeSync(fd) }
}

export async function prepareCheckpoint(binding:Binding,host:Host,path:string,saved:SyncState,active:()=>void,
  opts:{cycle?:{kept:Kept,dryRun:boolean},busyTimeoutMs?:number,onRead?:(bytes:number)=>void,validated?:ValidatedSource,accepted?:ReadonlySet<string>}) {
  const item=candidate(saved,host,path,!!opts.cycle)
  const prior=saved.files[item.file_key]
  const guard=()=>{
    active()
    result.recheckRoot?.()
    const live=candidate(saved,host,path,!!opts.cycle)
    requireThat(live.file_key===item.file_key && live.source===item.source && live.mark===item.mark,
      'SOURCE_CHANGED',3)
  }
  const checkExcluded=(key:string)=>transaction(binding,false,p=>{
    requireThat(!state(p,key)?.excluded,'EXCLUDED',3)
  },opts.busyTimeoutMs,opts.cycle?.kept)
  if (prior?.session_key) checkExcluded(prior.session_key)
  active()
  const result=await readCompletedPrefix(binding,host,path,opts.onRead,opts.validated,opts.accepted)
  const {batch,session_key,partial,report}=result
  requireThat(result.mark===item.mark && (!prior?.session_key || prior.session_key===session_key),
    'SOURCE_CHANGED',3)
  active()
  // A dry run checks exclusion in the same read as the cursor and event comparison.
  if (!opts.cycle?.dryRun) checkExcluded(session_key)
  // The parser snapshot describes the cut. Its persisted terminal hint must
  // describe the live file, including when recovery runs without a sync record.
  const parser={...result.parser,finished:report.terminal_turn}
  const checkBase=(base:State|undefined)=>{
    if (!partial) checkSyncReplay(base,batch)
    let bytes=verifyCursor(path,result,base)
    if (prior?.cursor && (prior.cursor.position!==base?.cursor?.position ||
        prior.cursor.fingerprint!==base.cursor.fingerprint)) bytes+=verifyCursor(path,result,prior)
    return bytes
  }
  const tracked:TrackedFile={
    file_key:item.file_key,host,source:item.source,mark:item.mark,file_id_hash:result.fileIdHash,
    session_key,status:partial?'partial':'synced',cursor:batch.cursor,next:batch.events.length,
    parser:result.recheckRoot?undefined:parser,
    ...(partial?{reason:'INCOMPLETE_TURN'}:{}),
    ...(prior?.last_synced_at?{last_synced_at:prior.last_synced_at}:{})
  }
  const checkCurrent=(p:Project)=>{
    const current=state(p,session_key)
    requireThat(current && !current.excluded && !current.dirty && current.parser?.finished===parser.finished &&
      current.cursor?.position===batch.cursor.position && current.cursor.fingerprint===batch.cursor.fingerprint,
      'SYNC_STATE_CHANGED',3)
  }
  return {item,prior,result,parser,guard,checkBase,checkCurrent,tracked}
}

export async function checkpointSource(binding:Binding,host:Host,source:string,
  hooks?:{beforeCommit?:()=>void,beforeStateSave?:()=>void,onRead?:(bytes:number)=>void,busyTimeoutMs?:number}) {
  const {state:saved,manifest}=activeSyncWithProof(binding)
  const path=resolve(source)
  const {item,prior,result,parser,guard,checkBase,checkCurrent,tracked}=await prepareCheckpoint(
    binding,host,path,saved,createActiveGuard(binding,saved,manifest),hooks??{})
  const {batch,session_key,partial,report}=result
  let read_bytes=result.metrics.read_bytes
  const stored=storeSession(binding,batch,parser,guard,{
    busyTimeoutMs:hooks?.busyTimeoutMs,beforeCommit:hooks?.beforeCommit,
    checkBase:base=>{read_bytes+=checkBase(base)}
  })
  if (stored.status==='excluded') throw new Fault('EXCLUDED',3)

  // Publish file progress only after L0. A missed publication leaves the
  // existing cursor mismatch path to reconcile on the next run.
  if (prior?.status!==tracked.status || prior.mark!==item.mark || prior.cursor?.position!==batch.cursor.position ||
      prior.parser?.finished!==parser.finished || prior.file_id_hash!==tracked.file_id_hash) {
    const files={...saved.files,[item.file_key]:tracked}
    const sourceFiles=Object.values(files).filter(f=>f.source===item.source)
    const sessions=(status:TrackedFile['status'])=>new Set(sourceFiles.filter(f=>f.status===status).map(f=>f.session_key)).size
    const stats={...saved.sources[item.source]!,files:sourceFiles.length,
      synced_sessions:sessions('synced'),partial_sessions:sessions('partial'),
      held_files:sourceFiles.filter(f=>f.status==='held').length}
    // A single file never establishes a successful run across the scope.
    const collection=partial?{status:'partial' as const,trigger:'manual' as const,added_events:stored.added,
      partial:Object.values(files).filter(f=>f.status==='partial').length,
      held:Object.values(files).filter(f=>f.status==='held').length}:saved.collection
    saveSyncState(binding,{...saved,files,collection,updated_at:new Date().toISOString(),
      sources:{...saved.sources,[item.source]:stats}},saved,true,{
      manifestProof:manifest,busyTimeoutMs:hooks?.busyTimeoutMs,beforeCommit:hooks?.beforeStateSave,
      checkCurrent:p=>{checkCurrent(p);guard()}
    })
  }
  return {status:partial?'partial':'stored',...(partial?{reason:'INCOMPLETE_TURN'}:{}),
    terminal_turn:report.terminal_turn,added:stored.added,duplicates:stored.duplicates,
    held:stored.held,masked:stored.masked,events:stored.count,read_bytes}
}
