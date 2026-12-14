import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { home } from './bindings.js'
import { inputDigest, requireThat } from '../domain/records.js'
import { cursor, key, parserContext, selectEvents, type ParserContext, type SessionBatch, type SessionEvent } from '../domain/session.js'
import type { Binding } from './bindings.js'
import { verifySource, type Project } from './project.js'
import { count, hasFolder, load, publish, purge, restore, save, segments, sessionIds, state, transaction, valid, type State } from './session-index.js'

function ready(p:Project,id:string) {
  const s=state(p,id)
  requireThat(s && !s.excluded,'INVALID_REFERENCE')
  valid(!s.dirty && s.count===count(p,id))
  return s
}
export function checkpoint(binding:Binding,id:string) {
  return transaction(binding,false,p=>{
    const s=state(p,id)
    if (!s || s.excluded) return s
    return ready(p,id)
  })
}

export function sessionStatus(binding:Binding) {
  return transaction(binding,false,p=>{
    const rows=p.db.prepare(`SELECT host,session_key,count(*) events,count(DISTINCT segment_id) segments
      FROM session_events GROUP BY host,session_key ORDER BY host,session_key`).all()
    const indexed=new Map(rows.map(row=>[row.session_key,row]))
    for (const id of sessionIds(p)) {
      const s=state(p,id)
      valid(s && !s.dirty)
      if (s.excluded || !s.count) continue
      const row=indexed.get(id)
      valid(row && s.host===row.host && s.count===row.events)
      indexed.delete(id)
    }
    valid(!indexed.size)
    return {sessions:rows}
  })
}

function readRange(p:Project,s:State,from:number,limit:number,cache=new Map<string,ReturnType<typeof load>>()) {
  const locations=p.db.prepare(`SELECT e.*,s.digest FROM session_events e JOIN session_segments s
    ON e.segment_id=s.segment_id WHERE e.host=? AND e.session_key=? AND e.seq>=?
    ORDER BY e.seq LIMIT ?`).all(s.host,s.session_key,from,limit)
  valid(locations.length===Math.max(0,Math.min(limit,s.count-from)))
  let current:string|undefined
  let rows=new Map<number,ReturnType<typeof load>['rows'][number]>()
  return locations.map((r,i)=>{
    const id=String(r.segment_id)
    if (current!==id) {
      const part=cache.get(id)??load(p,s.session_key,id,String(r.digest))
      valid(part.digest===r.digest)
      cache.clear()
      cache.set(id,part)
      rows=new Map(part.rows.map(row=>[row.offset,row]))
      current=id
    }
    const row=rows.get(Number(r.byte_start))
    valid(row && row.length===r.byte_length && row.event.seq===from+i && row.event.host===s.host &&
      row.event.event_key===r.event_key && (row.event.task_id??null)===r.task_id)
    return row.event
  })
}
export function showSession(binding:Binding,id:string,from?:number,limit=20) {
  requireThat(key.safeParse(id).success && (from===undefined || Number.isSafeInteger(from) && from>=0) &&
    Number.isSafeInteger(limit) && limit>0 && limit<=100)
  return transaction(binding,false,p=>{
    const part=p.db.prepare('SELECT session_key,min(seq) first,max(seq) last FROM session_events WHERE segment_id=? GROUP BY session_key').get(id)
    const s=ready(p,part?String(part.session_key):id)
    const start=from??(part?Number(part.first):0)
    const end=part?Number(part.last)+1:s.count
    if (part) requireThat(start>=Number(part.first) && start<end)
    const events=readRange(p,s,start,Math.min(limit,Math.max(0,end-start)))
    if (part) valid(events.every(e=>e.segment_id===id))
    return {session_key:s.session_key,events,more:start+limit<end}
  })
}

// Input ordinal tracks the adapter stream. Logical seq omits repeated host IDs.
function identity(e:Partial<SessionEvent>) {
  const {seq,ordinal,collected_at,segment_id,...content}=e
  return inputDigest('event-content',content)
}
type Selected=ReturnType<typeof selectEvents>
function compare(p:Project|undefined,s:State,b:Selected) {
  const id=b.session_key
  const cache=new Map<string,ReturnType<typeof load>>()
  if (s.count && p) {
    const tail=readRange(p,s,s.count-1,1,cache)[0]!
    valid(p.db.prepare('SELECT digest FROM session_segments WHERE segment_id=?').get(tail.segment_id)?.digest===s.last_digest)
  }
  const prior=p?.db.prepare('SELECT seq FROM session_events WHERE host=? AND session_key=? AND event_key=?')
  const seen=new Map<string,string>()
  const pending:Omit<SessionEvent,'segment_id'>[]=[]
  const collected_at=new Date().toISOString()
  let matched=0
  for (const e of b.events) {
    const digest=identity(e)
    const duplicate=seen.get(e.event_key)
    if (duplicate) {
      requireThat(duplicate===digest,'CONFLICT',3)
      continue
    }
    seen.set(e.event_key,digest)
    const old=prior?.get(s.host,id,e.event_key)
    if (old && p) {
      const saved=readRange(p,s,Number(old.seq),1,cache)[0]!
      requireThat(identity(saved)===digest,'CONFLICT',3)
      if (!b.start) requireThat(old.seq===matched++,'SOURCE_CHANGED',3)
    } else {
      requireThat(b.start || matched===s.count,'SOURCE_CHANGED',3)
      if ('evidence_id' in e && e.evidence_id) {
        requireThat(p)
        const row=p.db.prepare("SELECT relative_path,digest FROM docs WHERE kind='evidence' AND id=?").get(e.evidence_id)
        requireThat(row,'INVALID_REFERENCE')
        const {record}=verifySource(p.root,p.binding.project_id,String(row.relative_path),String(row.digest))
        requireThat(record.kind==='evidence' && record.id===e.evidence_id &&
          (!e.task_id || e.task_id===record.task_id),'INVALID_REFERENCE')
      }
      pending.push({...e,seq:s.count+pending.length,collected_at})
    }
  }
  requireThat(b.start || matched===s.count,'SOURCE_CHANGED',3)
  return pending
}

function initial(b:Selected,project_id:string):State {
  return {schema_version:1,session_key:b.session_key,project_id,host:b.host,count:0,
    next:0,excluded:false,dirty:false}
}

export function importSession(binding:Binding,input:SessionBatch,source:string,apply?:string,parser?:ParserContext) {
  const b=selectEvents(binding.project_id,input)
  const id=b.session_key
  const root=join(home(),'projects',binding.project_id)
  const scope=(s?:State)=>inputDigest('session import',[source,root,binding.root,binding.binding_id,b,s])
  const preview=(p?:Project)=>{
    const s=p?state(p,id):undefined
    requireThat(!s?.excluded,'EXCLUDED',3)
    valid(!s?.dirty && (!p || s || !hasFolder(p,id)))
    if (p?.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_events'").get()) {
      valid(count(p,id)===(s?.count??0))
    } else valid(!s)
    const pending=compare(s?p:undefined,s??initial(b,binding.project_id),b)
    const estimated_bytes=pending.reduce((n,e)=>n+Buffer.byteLength(JSON.stringify({...e,segment_id:id}))+1,0)
    return {digest:scope(s),project_id:binding.project_id,session_key:id,estimated_bytes,
      existing:s?.count??0,added:pending.length}
  }
  const indexed=existsSync(join(root,'index.sqlite'))
  valid(indexed || !(existsSync(join(root,'sessions')) || existsSync(join(root,'collection'))))
  const plan=indexed?transaction(binding,false,preview):preview()
  if (apply===undefined) return plan
  requireThat(plan.digest===apply,'CONFLICT',3)
  return transaction(binding,true,p=>{
    const s=state(p,id)
    requireThat(scope(s)===apply,'CONFLICT',3)
    valid(!s?.dirty && (s || !hasFolder(p,id)) && count(p,id)===(s?.count??0))
    return {...plan,...writeBatch(p,b,s,parser)}
  })
}

export function storeSession(binding:Binding,input:SessionBatch,parser?:ParserContext,checkApproval?:()=>void) {
  const b=selectEvents(binding.project_id,input)
  const id=b.session_key
  return transaction(binding,true,p=>{
    checkApproval?.()
    let s=state(p,id)
    if (s?.excluded) return {status:'excluded',session_key:id,added:0} as const
    if (s?.dirty || (!s && hasFolder(p,id)) || count(p,id)!==(s?.count??0)) s=restore(p,id)
    return writeBatch(p,b,s,parser)
  })
}

export function advanceCursor(binding:Binding,id:string,previous:string,nextCursor:ReturnType<typeof cursor.parse>,parser?:ParserContext) {
  const parsedCursor=cursor.parse(nextCursor)
  requireThat(parsedCursor.format==='jsonl','UNSUPPORTED_FORMAT')
  const parsedParser=parser?parserContext.parse(parser):undefined
  return transaction(binding,true,p=>{
    const s=ready(p,id)
    requireThat(s.cursor && s.cursor.format==='jsonl' && s.cursor.fingerprint===previous &&
      parsedCursor.position>s.cursor.position,'SOURCE_CHANGED',3)
    s.cursor=parsedCursor
    s.parser=parsedParser
    save(p,s)
    return {status:'advanced',session_key:id,count:s.count} as const
  })
}

export function checkStoredPrefix(binding:Binding,input:SessionBatch):'match'|'conflict'|'not_stored'|'excluded' {
  const b=selectEvents(binding.project_id,input)
  const id=b.session_key
  const root=join(home(),'projects',binding.project_id)
  if (!existsSync(join(root,'index.sqlite'))) return 'not_stored'
  return transaction(binding,false,p=>{
    const s=state(p,id)
    if (!s) return 'not_stored'
    if (s.excluded) return 'excluded'
    valid(!s.dirty && s.count===count(p,id))
    if (b.events.length>s.count) return 'conflict'
    const cache=new Map<string,ReturnType<typeof load>>()
    const prior=p.db.prepare('SELECT seq FROM session_events WHERE host=? AND session_key=? AND event_key=?')
    let matched=0
    const seen=new Map<string,string>()
    for (const e of b.events) {
      const digest=identity(e)
      const dup=seen.get(e.event_key)
      if (dup) {
        if (dup!==digest) return 'conflict'
        continue
      }
      seen.set(e.event_key,digest)
      const old=prior.get(s.host,id,e.event_key)
      if (!old || Number(old.seq)!==matched++) return 'conflict'
      const saved=readRange(p,s,Number(old.seq),1,cache)[0]!
      if (identity(saved)!==digest) return 'conflict'
    }
    return 'match'
  })
}

function writeBatch(p:Project,b:Selected,s=initial(b,p.binding.project_id),parser?:ParserContext) {
  const id=b.session_key
  valid(s.host===b.host)
  const batchDigest=inputDigest('session batch',b)
  const replay=batchDigest===s.last_batch
  if (b.start!==0 && !replay) {
    requireThat(b.start===s.next && b.previous===s.cursor?.fingerprint && s.cursor &&
      s.cursor.format===b.cursor.format && b.cursor.position>s.cursor.position,'SOURCE_CHANGED',3)
  }
  const pending=compare(p,s,b)
  if (pending.length) {
    s.dirty=true
    save(p,s)
    for (let i=0;i<pending.length;i+=64) publish(p,s,pending.slice(i,i+64))
  }
  s.dirty=false
  s.cursor=b.cursor
  s.next=b.start+b.events.length
  s.last_batch=batchDigest
  s.parser=b.cursor.format==='jsonl' && parser ? parserContext.parse(parser) : undefined
  save(p,s)
  return {status:'stored',session_key:id,added:pending.length,duplicates:b.events.length-pending.length,
    held:pending.filter(e=>e.masking==='held').length,masked:pending.filter(e=>e.masking==='masked').length,
    count:s.count} as const
}

export function deleteSession(binding:Binding,id:string,confirm?:string) {
  requireThat(key.safeParse(id).success)
  return transaction(binding,confirm!==undefined,p=>{
    const s=ready(p,id)
    const parts=p.db.prepare('SELECT segment_id,digest FROM session_segments WHERE session_key=? ORDER BY segment_id').all(id)
    const files=segments(p,id)
    valid(files.length===parts.length)
    for (const [i,r] of parts.entries()) {
      valid(files[i]===r.segment_id)
      load(p,id,files[i]!,String(r.digest))
    }
    const incoming=p.db.prepare(`SELECT r.* FROM session_refs r JOIN session_segments s
      USING(segment_id) WHERE s.session_key=? ORDER BY owner_kind,owner_id,segment_id,first_seq,last_seq`).all(id)
    const affected=p.db.prepare(`WITH RECURSIVE impacted(id) AS (
      SELECT owner_id FROM session_refs JOIN session_segments USING(segment_id) WHERE session_key=?
      UNION SELECT refs.src FROM refs JOIN impacted ON refs.dst=impacted.id
    ) SELECT docs.kind,docs.id,docs.digest FROM docs JOIN impacted USING(id) ORDER BY docs.id`).all(id)
    const impact={project_id:binding.project_id,binding_id:binding.binding_id,session_key:id,
      events:s.count,segments:parts,incoming,affected,exclude_reimport:true,
      warning:'구간과 조회 위치를 삭제합니다. 연결된 경험·제안·위키는 출처 누락으로 남고 백업은 유지됩니다.'}
    const digest=inputDigest('session delete',impact)
    if (confirm===undefined) return {status:'confirmation_required',...impact,digest}
    requireThat(confirm===digest,'CONFLICT',3)
    const removed=parts.map(r=>({segment_id:String(r.segment_id),digest:String(r.digest)}))
    const tombstone={...s,excluded:true,removed,cursor:undefined,next:0,count:0,last_digest:undefined,last_batch:undefined,parser:undefined,boundaries:undefined}
    save(p,tombstone)
    p.published=id
    purge(p,tombstone)
    return {status:'deleted',session_key:id,missing_sources:incoming,excluded:true}
  })
}
