import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Fault, hash, inputDigest, requireThat } from '../../domain/records.js'
import { forServer, home, type Binding } from '../../store/bindings.js'
import { verifySource } from '../../store/project.js'
import { importSession } from '../../store/sessions.js'
import { discover, type Candidate } from './discover.js'
import { readSource } from './read.js'
import { agyCopyReason, agyPath, agyScopeBlocks } from './agy-scope.js'
import { decideCollection } from './decision.js'
import { localKey } from '../../domain/session.js'

export const ROLLOUT_PROJECTS = [
  'moonshot-memory',
  'moonshot-relay',
  'moon-blog',
  'ontology-knowledge-platform',
  '공인중개사 시험준비',
  'ai-reunion-saju'
] as const
export type RolloutProject = typeof ROLLOUT_PROJECTS[number]

export const RECONCILIATION_SOURCES = [
  'codex_jsonl', 'codex_zst', 'codex_archive_jsonl', 'codex_archive_zst',
  'claude', 'claude_subagents', 'qwen', 'qwen_subagents', 'agy_cli', 'agy_app'
] as const
export type ReconciliationSource = typeof RECONCILIATION_SOURCES[number]

export type SourceReconciliationRow = {
  files: number
  unidentified_files: number
  unique_sessions: number
  existing: number
  new: number
  partial: number
  held: number
  excluded: number
  new_events: number
  body_held: number
  masked: number
  rerun_new: number
  remaining_reason: string
}

export type KnowledgeCounts = {
  episodes: number
  candidates: number
  approved: number
  pending: number
  corrections: number
}

type Read=Awaited<ReturnType<typeof readSource>>
type Plan=ReturnType<typeof importSession>
type Copy={
  item:Candidate, session_key:string, content:string, scope:string, digest?:string,
  report:Pick<Read['report'],'events'|'held'|'masked'|'decoded_bytes'|'duplicates'|'ignored'>,
  plan?:Plan, reason?:string
}
const origin=(item:Candidate,data:Read)=>inputDigest('batch input',[item.path,data.mark,data.sourceDigest,data.report])

async function checked(binding:Binding,item:Candidate) {
  const data=await readSource(binding,item.host,item.path,undefined,item.agy)
  requireThat(data.mark===item.mark,'SOURCE_CHANGED',3)
  return data
}

// Retain only metadata and digests between files. Compare resumed copies by ordered prefix.
async function inspect(binding:Binding,item:Candidate) {
  const data=await checked(binding,item)
  const {batch,report}=data
  const parents=new Set(batch.events.map(e=>e.parent_session_id))
  if ((item.host==='qwen'||item.host==='claude') && (data.child || batch.events.some(e=>e.parent_session_id)))
    item.source=item.host+'_subagents'
  const copy:Copy={item,report,scope:origin(item,data),content:inputDigest('events',batch.events),
    session_key:data.session_key,digest:data.sourceDigest}
  const unknownParent=data.unknownParent || parents.size>1 || Boolean(batch.session_id && parents.has(batch.session_id))
  const decision=decideCollection({
    host:item.host,
    child:data.child || item.source===item.host+'_subagents',
    unknownParent,
    pendingBytes:report.pending_bytes,
    terminalTurn:report.terminal_turn,
    validEventCount:report.events
  })
  if (!decision.canStore) copy.reason=decision.reason??'INCOMPLETE_TURN'
  else {
    try {copy.plan=importSession(binding,batch,copy.scope)}
    catch (error) {
      if (!(error instanceof Fault) || error.exit!==3) throw error
      copy.reason=error.code
    }
  }
  return copy
}

async function reconcile(binding:Binding,copies:Copy[]) {
  if (copies[0]!.item.host==='agy') {
    copies.sort((a,b)=>a.item.file_key.localeCompare(b.item.file_key))
    return agyCopyReason(copies)
  }
  copies.sort((a,b)=>b.report.events-a.report.events)
  const first=copies[0]!
  let longer:Read|undefined
  for (const other of copies.slice(1)) {
    if (other.reason==='PARENT_UNKNOWN') return other.reason
    if (other.content===first.content) continue
    if (other.report.events===first.report.events) return 'EVENT_CONFLICT'
    longer??=await checked(binding,first.item)
    requireThat(first.scope===origin(first.item,longer),'SOURCE_CHANGED',3)
    if (inputDigest('events',longer.batch.events.slice(0,other.report.events))!==other.content)
      return 'EVENT_CONFLICT'
  }
  // A trailing partial line can hide a newer turn even when the parsed events match.
  return first.reason ?? copies.find(c=>c.report.events===first.report.events &&
    c.reason==='INCOMPLETE_TURN')?.reason
}

function counts() {
  return {files:0,child_files:0,unavailable:0,source_bytes:0,unidentified_files:0,oversize_files:0,oversize_bytes:0,
    copies:0,unique_sessions:0,existing:0,new:0,partial:0,held:0,excluded:0,
    selected:0,existing_events:0,new_events:0,estimated_bytes:0,body_held:0,masked:0}
}

function verifyBinding(binding:Binding) {
  const live=forServer(undefined,binding.root)
  requireThat(live.binding_id===binding.binding_id && live.project_id===binding.project_id,'UNBOUND',3)
}

export async function batchSources(binding:Binding,manifest:string,ids?:string[],apply?:string) {
  verifyBinding(binding)
  const {scope,candidates,entries}=discover(manifest)
  const groups=new Map<string,Copy[]>()
  const files=[]
  const sources=Object.fromEntries(RECONCILIATION_SOURCES.map(s=>[s,counts()]))
  const totals=counts()
  for (const item of candidates) {
    if (item.sidecar) {
      files.push({host:item.host,source:item.source,file_key:item.file_key,bytes:item.bytes,
        reason:item.reason,sidecar:true as const})
      continue
    }
    let copy:Copy|undefined
    if (!item.reason) {
      try {copy=await inspect(binding,item)}
      catch (error) {
        if (!(error instanceof Fault) || error.exit!==2) throw error
        item.reason=error.code
      }
    }
    const {host,source,file_key,bytes,reason}=item
    // Even a rejected AGY copy with a known conversation must veto the group.
    const id=host==='agy'?agyPath(source,item.path)?.id:undefined
    if (!copy && id && reason) {
      copy={item,session_key:localKey(binding.project_id,'agy',id),reason,
        content:'',scope:inputDigest('held copy',[file_key,item.mark,reason]),
        report:{events:0,held:0,masked:0,decoded_bytes:0,duplicates:0,ignored:0}}
    }
    const root=item.agy?.entry.conversations?.[0]?.root_conversation_id
    const stats=sources[source]!
    for (const n of [totals,stats]) {
      if (item.unavailable) {n.unavailable++;continue}
      n.files++
      if (root && root!==id) n.child_files++
      n.source_bytes+=bytes
      if (!copy) n.unidentified_files++
      if (reason==='SOURCE_TOO_LARGE'||reason==='LINE_TOO_LARGE') {
        n.oversize_files++
        n.oversize_bytes+=bytes
      }
    }
    if (copy) {
      const group=groups.get(copy.session_key)??[]
      group.push(copy)
      groups.set(copy.session_key,group)
    }
    files.push({host,source,file_key,bytes,reason:reason??copy?.reason,session_key:copy?.session_key,
      decoded_bytes:copy?.report.decoded_bytes,duplicates:copy?.report.duplicates,ignored:copy?.report.ignored})
  }

  const selection=ids && new Set(ids)
  requireThat(!selection || selection.size===ids?.length && selection.size>0)
  const pending:Copy[]=[]
  const sessions=[]
  for (const [session_key,copies] of groups) {
    const reason=await reconcile(binding,copies)
    const winner=copies[0]!
    const {item,plan,report}=winner
    const status=reason==='EXCLUDED'?'excluded':reason==='INCOMPLETE_TURN'?'partial':
      reason?'held':plan?.added?'new':'existing'
    const selected=(!selection || selection.has(session_key)) && (status==='new'||status==='existing')
    for (const copy of copies.slice(1)) {
      sources[copy.item.source]!.copies++
      totals.copies++
    }
    const added=status==='new'?plan!.added:0
    const estimated_bytes=added?plan!.estimated_bytes:0
    for (const n of [totals,sources[item.source]!]) {
      n.unique_sessions++
      n[status]++
      n.body_held+=report.held
      n.masked+=report.masked
      if (selected) {
        n.selected++
        n.existing_events+=plan!.existing
        n.new_events+=added
        n.estimated_bytes+=estimated_bytes
      }
    }
    if (selected && added) pending.push(winner)
    sessions.push({session_key,host:item.host,source:item.source,file_key:item.file_key,status,reason,selected,
      events:report.events,existing:plan?.existing,added,estimated_bytes,body_held:report.held,masked:report.masked})
  }
  requireThat(!selection || selection.size===totals.selected,'INVALID_SELECTION')
  const blocked=agyScopeBlocks(entries)
  const report={project_id:binding.project_id,blocked,sources,totals,files,sessions}
  const proof=Array.from(groups.values(),copies=>copies.map(c=>[c.scope,c.plan?.digest,c.reason]))
  const digest=inputDigest('batch review',[binding.binding_id,binding.root,home(),scope,ids,proof,report])
  requireThat(discover(manifest).scope===scope,'SOURCE_CHANGED',3)
  verifyBinding(binding)
  if (apply===undefined) return {...report,status:'preview',digest}
  requireThat(digest===apply,'CONFLICT',3)
  let stored=0
  for (const copy of pending) {
    if (copy.item.host==='agy') {
      requireThat(discover(manifest).scope===scope,'SOURCE_CHANGED',3)
      for (const other of groups.get(copy.session_key)!) {
        if (other===copy) continue
        const verified=await checked(binding,other.item)
        requireThat(origin(other.item,verified)===other.scope,'SOURCE_CHANGED',3)
      }
    }
    const data=await checked(binding,copy.item)
    requireThat(origin(copy.item,data)===copy.scope,'SOURCE_CHANGED',3)
    verifyBinding(binding)
    importSession(binding,data.batch,copy.scope,copy.plan!.digest,data.parser)
    stored++
  }
  return {...report,status:'applied' as const,stored}
}

export type BatchReport = Awaited<ReturnType<typeof batchSources>>

export function buildReconciliationRows(initial:BatchReport,rerun?:BatchReport) {
  const rows={} as Record<ReconciliationSource,SourceReconciliationRow>
  const allReasons=new Set<string>()
  const totals:SourceReconciliationRow={
    files:0,unidentified_files:0,unique_sessions:0,existing:0,new:0,partial:0,held:0,excluded:0,
    new_events:0,body_held:0,masked:0,rerun_new:0,remaining_reason:'NONE'
  }
  for (const source of RECONCILIATION_SOURCES) {
    const src=initial.sources[source]!
    const after=rerun?.sources[source]
    const rerunNew=after?after.new_events:0
    requireThat(src.unique_sessions===src.existing+src.new+src.partial+src.held+src.excluded,'ACCOUNTING_MISMATCH',4)
    if (after) {
      requireThat(after.unique_sessions===after.existing+after.new+after.partial+after.held+after.excluded,'ACCOUNTING_MISMATCH',4)
    }
    const reasons=new Set<string>()
    if (initial.blocked[source]) reasons.add(initial.blocked[source])
    for (const f of initial.files) {
      if (f.source===source && !('sidecar' in f && f.sidecar) && (!f.session_key || f.host==='agy') && f.reason) reasons.add(f.reason)
    }
    for (const s of initial.sessions) {
      if (s.source===source && (s.status==='partial'||s.status==='held'||s.status==='excluded') && s.reason) {
        reasons.add(s.reason)
      }
    }
    if (after && (after.new_events>0 || after.new>0)) reasons.add('RERUN_NOT_IDEMPOTENT')
    for (const r of reasons) allReasons.add(r)
    const remaining_reason=reasons.size
      ? [...reasons].sort().join(', ')
      : (src.files===0 && src.unavailable===0)
        ? 'NO_FILES_IN_SCOPE'
        : (src.unique_sessions===0 && src.copies>0)
          ? 'DEDUPED_COPY'
          : 'NONE'
    const row:SourceReconciliationRow={
      files:src.files,
      unidentified_files:src.unidentified_files,
      unique_sessions:src.unique_sessions,
      existing:src.existing,
      new:src.new,
      partial:src.partial,
      held:src.held,
      excluded:src.excluded,
      new_events:src.new_events,
      body_held:src.body_held,
      masked:src.masked,
      rerun_new:rerunNew,
      remaining_reason
    }
    rows[source]=row
    totals.files+=row.files
    totals.unidentified_files+=row.unidentified_files
    totals.unique_sessions+=row.unique_sessions
    totals.existing+=row.existing
    totals.new+=row.new
    totals.partial+=row.partial
    totals.held+=row.held
    totals.excluded+=row.excluded
    totals.new_events+=row.new_events
    totals.body_held+=row.body_held
    totals.masked+=row.masked
    totals.rerun_new+=row.rerun_new
  }
  requireThat(totals.unique_sessions===totals.existing+totals.new+totals.partial+totals.held+totals.excluded,'ACCOUNTING_MISMATCH',4)
  totals.remaining_reason=allReasons.size?[...allReasons].sort().join(', '):'NONE'
  return {sources:rows,totals}
}

// Read-only knowledge/review accounting separated from L0 session counts. Zero store or SQLite writes.
export function summarizeProjectKnowledge(binding:Binding):KnowledgeCounts {
  const root=join(home(),'projects',binding.project_id)
  if (!existsSync(root)) return {episodes:0,candidates:0,approved:0,pending:0,corrections:0}
  const superseded=new Set<string>()
  const approvedProposals=new Set<string>()
  const wikiIds:string[]=[]
  let corrections=0
  const wikiDir=join(root,'wiki')
  if (existsSync(wikiDir) && lstatSync(wikiDir).isDirectory()) {
    for (const file of readdirSync(wikiDir).sort()) {
      if (!file.endsWith('.md')) continue
      const {record}=verifySource(root,binding.project_id,'wiki/'+file)
      if (record.kind!=='wiki') continue
      wikiIds.push(record.id)
      if (record.type==='correction') corrections++
      for (const ref of record.refs) {
        if (ref.relation==='supersedes') superseded.add(ref.dst)
        if (ref.relation==='proposal') approvedProposals.add(ref.dst)
      }
    }
  }
  const approved=wikiIds.filter(id=>!superseded.has(id)).length
  let candidates=0,pending=0
  const notesDir=join(root,'notes')
  if (existsSync(notesDir) && lstatSync(notesDir).isDirectory()) {
    for (const file of readdirSync(notesDir).sort()) {
      if (!file.endsWith('.json')) continue
      const {record}=verifySource(root,binding.project_id,'notes/'+file)
      if (record.kind!=='note') continue
      candidates++
      if (!approvedProposals.has(record.id)) pending++
    }
  }
  let episodes=0
  const linksDir=join(root,'session-links')
  const episodesDir=join(root,'episodes')
  if (existsSync(linksDir) && lstatSync(linksDir).isDirectory()) {
    for (const file of readdirSync(linksDir).sort()) {
      if (file.endsWith('.tmp') || !file.endsWith('.json')) continue
      const linkPath=join(linksDir,file)
      const stat=lstatSync(linkPath)
      if (!stat.isFile() || stat.nlink!==1) continue
      const item=JSON.parse(readFileSync(linkPath,'utf8')) as {
        project_id?:string, episode_id?:string, episode_digest?:string
      }
      if (item.project_id!==binding.project_id || !item.episode_id || !item.episode_digest) continue
      const epPath=join(episodesDir,item.episode_id+'.json')
      const epStat=lstatSync(epPath,{throwIfNoEntry:false})
      if (!epStat || !epStat.isFile() || epStat.nlink!==1) continue
      const raw=readFileSync(epPath,'utf8')
      if (hash(raw)===item.episode_digest) episodes++
    }
  }
  return {episodes,candidates,approved,pending,corrections}
}
