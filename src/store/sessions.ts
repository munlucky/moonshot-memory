import { extractionLinks } from './extraction-source.js'
import { loadCards, lockCards, saveCards } from './work-card.js'
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { home } from './bindings.js'
import { Fault, inputDigest, requireThat } from '../domain/records.js'
import { cursor, key, earlierOrder, eventKey, legacyPart, parserContext, selectEvents, type ParserContext, type SessionBatch, type SessionEvent } from '../domain/session.js'
import { sameButPasswords, screenParts } from '../domain/screen.js'
import type { Binding } from './bindings.js'
import { stage } from './files.js'
import { verifySource, type Project } from './project.js'
import { cachedStmt } from './index-seal.js'
import { count, hasFolder, isCollectionMetaFile, load, prepareSegments, publish, publishPrepared, purge, restore, save, segments, serializeState, sessionIds, state, transaction, valid, type Kept, type PreparedSegment, type State } from './session-index.js'

function hasUnindexedSessionFiles(root: string): boolean {
  if (existsSync(join(root, 'sessions'))) return true
  const dir = join(root, 'collection')
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory()) return true
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.tmp') || isCollectionMetaFile(file)) continue
    return true
  }
  return false
}

function ready(p:Project,id:string,s=state(p,id)) {
  requireThat(s && !s.excluded,'INVALID_REFERENCE')
  valid(!s.dirty && s.count===count(p,id))
  return s
}
export function checkpoint(binding:Binding,id:string,busyTimeoutMs=2000,kept?:Kept) {
  return transaction(binding,false,p=>{
    const s=state(p,id)
    if (!s || s.excluded) return s
    return ready(p,id,s)
  },busyTimeoutMs,kept)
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

export type Spoken = {said:number, readable:number, by_agents:number, missing:{host:string,session_key:string,seq:number,at:string,reason:string}[]}
// How much of what the user said can still be read, and why the rest cannot. Counts only, no text.
export function spoken(binding:Binding):Spoken {
  return transaction(binding,false,p=>{
    const result:Spoken={said:0,readable:0,by_agents:0,missing:[]}
    for (const row of p.db.prepare('SELECT session_key,segment_id FROM session_segments ORDER BY host,session_key').all()) {
      const path=join(p.root,'sessions',String(row.session_key),String(row.segment_id)+'.jsonl')
      for (const line of readFileSync(path,'utf8').split('\n')) {
        if (!line) continue
        const e=JSON.parse(line) as SessionEvent
        if (e.role==='subagent') result.by_agents++
        if (e.role!=='user') continue
        result.said++
        if (e.masking==='clear' || e.masking==='masked') result.readable++
        else result.missing.push({host:e.host,session_key:e.session_key,seq:e.seq,at:e.observed_at,reason:e.masks[0]?.type ?? 'unclassified'})
      }
    }
    return result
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
    const cache=new Map<string,ReturnType<typeof load>>()
    const events=readRange(p,s,start,Math.min(limit,Math.max(0,end-start)),cache)
    if (part) valid(events.every(e=>e.segment_id===id))
    // Some older split messages were screened one fragment at a time. Redact the read view only.
    // A short trailing fragment can be requested alone. Consult only offsets before
    // touching adjacent files, and never expand an ordinary short range.
    const split=p.db.prepare('SELECT 1 FROM session_events WHERE session_key=? AND byte_length>=29990 LIMIT 1').get(s.session_key)
    const seen=new Set<number>()
    for(const e of split ? events : []) {
      if(!e.body || seen.has(e.seq)) continue
      const group=[e]
      const at=(n:number)=>events[n-start]??readRange(p,s,n,1,cache)[0]!
      for(const step of [-1,1]) for(let i=e.seq+step;i>=0 && i<s.count;i+=step) {
        const other=at(i)
        if(other.role==='tool') continue
        if(other.observed_at!==e.observed_at || other.role!==e.role || !other.body) break
        if(step===1) group.push(other)
        else group.unshift(other)
      }
      for(const part of group) seen.add(part.seq)
      if(group.length>1 && group.some(part=>part.body!.length>=29_990)) {
        screenParts(group.map(part=>part.body!)).forEach(({body,masks},i)=>{
          const part=group[i]!
          if(masks.length && events[part.seq-start]) events[part.seq-start]={...part,body,masking:'masked',masks:[...part.masks,...masks]}
        })
      }
    }
    return {session_key:s.session_key,events,more:start+limit<end}
  })
}

// Input ordinal tracks the adapter stream. Logical seq omits repeated host IDs.
const identities=new WeakMap<object,string>()
function identity(e:Partial<SessionEvent>) {
  const {seq,ordinal,collected_at,segment_id,...content}=e
  return inputDigest('event-content',content)
}
// An earlier release kept some messages without their text, and kept the host's own text as a message.
// The same event read correctly does not contradict that, and neither does a password that is found today.
const sameEvent=(saved:SessionEvent,e:Selected['events'][number],digest:string)=>identity(saved)===digest ||
  saved.masking==='held' && saved.masks[0]?.type==='protected' || saved.role==='user' && e.role==='system' ||
  'body' in e && !!e.body && !!saved.body && (sameButPasswords(saved.body,e.body) || legacyPart.get(e)===inputDigest('legacy part',saved.body)) && identity(withoutText(saved))===identity(withoutText(e))
const withoutText=(e:Partial<SessionEvent>):Partial<SessionEvent>=>({...e,body:'',masks:[],masking:'masked'})
type Selected=ReturnType<typeof selectEvents>
// Prefer current order. Accept the old tool interleaving only if the entire stored prefix matches.
function replayOrder(p:Project|undefined,s:State|undefined,b:Selected) {
  if(!p || !s?.count || b.start || !b.events.some(e=>earlierOrder.has(e))) return b.events
  const cache=new Map<string,ReturnType<typeof load>>()
  const matches=(list:Selected['events'])=>list.slice(0,s.count).every((e,i)=>sameEvent(readRange(p,s,i,1,cache)[0]!,e,identity(e)))
  if(matches(b.events)) return b.events
  const prior=[...b.events].sort((x,y)=>earlierOrder.get(x)!-earlierOrder.get(y)!).map((e,i)=>{
    if(e.ordinal===i) return e
    const event_key=e.event_key===eventKey(s.session_key,undefined,e.ordinal) ? eventKey(s.session_key,undefined,i) : e.event_key
    const moved={...e,event_key,ordinal:i}
    const digest=legacyPart.get(e)
    if(digest) legacyPart.set(moved,digest)
    return moved
  })
  return matches(prior) ? prior : b.events
}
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
  for (const e of replayOrder(p,s,b)) {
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
      requireThat(sameEvent(saved,e,digest),'CONFLICT',3)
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
      const added={...e,seq:s.count+pending.length,collected_at}
      identities.set(added,digest)
      pending.push(added)
    }
  }
  requireThat(b.start || matched===s.count,'SOURCE_CHANGED',3)
  return pending
}

function initial(b:Selected,project_id:string):State {
  return {schema_version:1,session_key:b.session_key,project_id,host:b.host,count:0,
    next:0,excluded:false,dirty:false}
}

type PreviewCheckpoint={
  busyTimeoutMs:number
  checkSource:()=>void
  checkBase:(base:State|undefined)=>void
  guard:()=>void
}

function inspectPending(binding:Binding,b:Selected,kept?:Kept,prefix?:PreviewCheckpoint) {
  const id=b.session_key
  const root=join(home(),'projects',binding.project_id)
  const inspect=(p?:Project)=>{
    const s=p?state(p,id):undefined
    if (s?.excluded) {
      requireThat(!prefix,'EXCLUDED',3)
      return {excluded:true as const,state:s,pending:[] as Omit<SessionEvent,'segment_id'>[]}
    }
    // A partial preview compares the cursor and events against the same
    // fresh checkpoint after replay. The guard still rechecks the live file.
    if (prefix) {
      prefix.checkSource()
      if (s) ready(p!,id,s)
      prefix.checkBase(s)
      prefix.guard()
    }
    if (!prefix || !s) {
      valid(!s?.dirty && (!p || s || !hasFolder(p,id)))
      if (p && cachedStmt(p.db,"SELECT 1 FROM sqlite_master WHERE name='session_events'").get()) {
        valid(count(p,id)===(s?.count??0))
      } else valid(!s)
    }
    const pending=compare(s?p:undefined,s??initial(b,binding.project_id),b)
    return {excluded:false as const,state:s,pending}
  }
  if (prefix) return transaction(binding,false,inspect,prefix.busyTimeoutMs,kept)
  const indexed=existsSync(join(root,'index.sqlite'))
  valid(indexed || !hasUnindexedSessionFiles(root))
  return indexed?transaction(binding,false,inspect,undefined,kept):inspect()
}

export type PreviewOverlay = Map<string, {event_key:string,digest:string}[]>

export function previewSession(binding:Binding,input:SessionBatch,overlay?:PreviewOverlay,kept?:Kept,prefix?:PreviewCheckpoint) {
  const b=selectEvents(binding.project_id,input)
  const inspected=inspectPending(binding,b,kept,prefix)
  if (inspected.excluded) return {status:'excluded' as const,session_key:b.session_key,added:0}
  const prior=overlay?.get(b.session_key)??[]
  const byKey=new Map(prior.map((item,seq)=>[item.event_key,{seq,digest:item.digest}]))
  const added:{event_key:string,digest:string}[]=[]
  let matched=0
  for (const e of inspected.pending) {
    const digest=identities.get(e)??identity(e)
    const existing=byKey.get(e.event_key)
    if (existing) {
      requireThat(existing.digest===digest,'CONFLICT',3)
      requireThat(existing.seq===matched++,'SOURCE_CHANGED',3)
    } else {
      requireThat(matched===prior.length,'SOURCE_CHANGED',3)
      added.push({event_key:e.event_key,digest})
    }
  }
  requireThat(matched===prior.length,'SOURCE_CHANGED',3)
  if (overlay && added.length) overlay.set(b.session_key,[...prior,...added])
  return {status:'ok' as const,session_key:b.session_key,added:added.length}
}

export function importSession(binding:Binding,input:SessionBatch,source:string,apply?:string,parser?:ParserContext) {
  const b=selectEvents(binding.project_id,input)
  const id=b.session_key
  const root=join(home(),'projects',binding.project_id)
  const scope=(s?:State)=>inputDigest('session import',[source,root,binding.root,binding.binding_id,b,s])
  const inspected=inspectPending(binding,b)
  requireThat(!inspected.excluded,'EXCLUDED',3)
  const estimated_bytes=inspected.pending.reduce((n,e)=>n+Buffer.byteLength(JSON.stringify({...e,segment_id:id}))+1,0)
  const plan={digest:scope(inspected.state),project_id:binding.project_id,session_key:id,estimated_bytes,
    existing:inspected.state?.count??0,added:inspected.pending.length}
  if (apply===undefined) return plan
  requireThat(plan.digest===apply,'CONFLICT',3)
  return transaction(binding,true,p=>{
    const s=state(p,id)
    requireThat(scope(s)===apply,'CONFLICT',3)
    valid(!s?.dirty && (s || !hasFolder(p,id)) && count(p,id)===(s?.count??0))
    return {...plan,...writeBatch(p,b,s,parser)}
  })
}

export type SessionWriteOptions={
  kept?:Kept
  busyTimeoutMs?:number
  beforeCommit?:()=>void
  checkBase?:(base:State|undefined)=>void
}

type PreparedSessionWrite={
  baseState:State|undefined
  baseJson:string
  segments:PreparedSegment[]
  added:number
  held:number
  masked:number
  evidenceChecks:Array<{id:string,digest:string}>
}

function precomputeSessionWrite(binding:Binding,b:Selected,batchDigest:string,busyTimeoutMs:number,kept?:Kept):PreparedSessionWrite|undefined {
  const id=b.session_key
  const root=join(home(),'projects',binding.project_id)
  const indexed=existsSync(join(root,'index.sqlite'))
  if (!indexed && hasUnindexedSessionFiles(root)) return undefined
  const inspect=(p?:Project)=>{
    const s=p?state(p,id):undefined
    if (s?.excluded || s?.dirty) return undefined
    if (p && !s && hasFolder(p,id)) return undefined
    if (p) {
      const hasEvents=!!p.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_events'").get()
      if ((hasEvents?count(p,id):0)!==(s?.count??0)) return undefined
    }
    const baseState=s??initial(b,binding.project_id)
    if (baseState.host!==b.host) return undefined
    const replay=batchDigest===baseState.last_batch
    if (b.start!==0 && !replay) {
      requireThat(b.start===baseState.next && b.previous===baseState.cursor?.fingerprint && baseState.cursor &&
        baseState.cursor.format===b.cursor.format && b.cursor.position>baseState.cursor.position,'SOURCE_CHANGED',3)
    }
    const pending=compare(s?p:undefined,baseState,b)
    const evidenceChecks:Array<{id:string,digest:string}>=[]
    if (p) {
      const seenEv=new Set<string>()
      for (const e of pending) {
        if ('evidence_id' in e && e.evidence_id && !seenEv.has(e.evidence_id)) {
          seenEv.add(e.evidence_id)
          const row=p.db.prepare("SELECT digest FROM docs WHERE kind='evidence' AND id=?").get(e.evidence_id)
          if (row) evidenceChecks.push({id:e.evidence_id,digest:String(row.digest)})
        }
      }
    }
    return {
      baseState:s,
      baseJson:JSON.stringify(s??null),
      pending,
      evidenceChecks
    }
  }
  let inspected:ReturnType<typeof inspect>
  try {
    inspected=indexed?transaction(binding,false,inspect,busyTimeoutMs,kept):inspect()
  } catch (error) {
    if (error instanceof Fault && error.code==='BUSY') throw error
    return undefined
  }
  if (!inspected) return undefined
  const preparedSegs=inspected.pending.length
    ? prepareSegments(binding.project_id,id,inspected.pending)
    : []
  return {
    baseState:inspected.baseState,
    baseJson:inspected.baseJson,
    segments:preparedSegs,
    added:inspected.pending.length,
    held:inspected.pending.filter(e=>e.masking==='held').length,
    masked:inspected.pending.filter(e=>e.masking==='masked').length,
    evidenceChecks:inspected.evidenceChecks
  }
}

export function storeSession(binding:Binding,input:SessionBatch,parser?:ParserContext,checkApproval?:()=>void,options?:SessionWriteOptions) {
  const busyTimeoutMs=options?.busyTimeoutMs??2000
  const b=selectEvents(binding.project_id,input)
  const id=b.session_key
  const batchDigest=inputDigest('session batch',b)
  const parsedParser=b.cursor.format==='jsonl' && parser ? parserContext.parse(parser) : undefined
  const prepared=precomputeSessionWrite(binding,b,batchDigest,busyTimeoutMs,options?.kept)
  const root=join(home(),'projects',binding.project_id)
  let stagedDirty:string|undefined
  let stagedClean:string|undefined
  const stagedSegments:(string|undefined)[]=[]
  let plannedCleanJson:string|undefined
  const cleanupStaged=()=>{
    const files=[stagedDirty,stagedClean,...stagedSegments]
    stagedDirty=undefined
    stagedClean=undefined
    stagedSegments.length=0
    for (const tmp of files) {
      if (!tmp) continue
      try { unlinkSync(tmp) } catch { /* already moved or removed */ }
    }
  }
  try {
    if (prepared && lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) {
      const baseTarget:State=prepared.baseState?{...prepared.baseState}:initial(b,binding.project_id)
      if (prepared.segments.length) {
        stagedDirty=stage(join(root,'.session-dirty-'+id),serializeState({...baseTarget,dirty:true}))
        for (const seg of prepared.segments) {
          stagedSegments.push(stage(join(root,'.session-seg-'+seg.id),seg.text))
        }
      }
      const cleanState:State={
        ...baseTarget,
        count:baseTarget.count+prepared.added,
        ...(prepared.segments.length?{last_digest:prepared.segments.at(-1)!.digest}:{}),
        dirty:false,
        cursor:b.cursor,
        next:b.start+b.events.length,
        last_batch:batchDigest,
        parser:parsedParser
      }
      plannedCleanJson=serializeState(cleanState)
      stagedClean=stage(join(root,'.session-clean-'+id),plannedCleanJson)
    }
    options?.beforeCommit?.()
    return transaction(binding,true,p=>{
      checkApproval?.()
      let s=state(p,id)
      if (s?.excluded) return {status:'excluded',session_key:id,added:0} as const
      options?.checkBase?.(s)
      if (prepared && !s?.dirty && (s || !hasFolder(p,id)) && count(p,id)===(s?.count??0) &&
          JSON.stringify(s??null)===prepared.baseJson &&
          prepared.evidenceChecks.every(ev=>String(p.db.prepare("SELECT digest FROM docs WHERE kind='evidence' AND id=?").get(ev.id)?.digest??'')===ev.digest)) {
        const target:State=s?{...s}:initial(b,p.binding.project_id)
        valid(target.host===b.host)
        if (prepared.segments.length) {
          target.dirty=true
          save(p,target,stagedDirty)
          stagedDirty=undefined
          for (let i=0;i<prepared.segments.length;i++) {
            publishPrepared(p,target,prepared.segments[i]!,stagedSegments[i])
            stagedSegments[i]=undefined
          }
        }
        target.dirty=false
        target.cursor=b.cursor
        target.next=b.start+b.events.length
        target.last_batch=batchDigest
        target.parser=parsedParser
        const cleanTemp=stagedClean && serializeState(target)===plannedCleanJson ? stagedClean : undefined
        save(p,target,cleanTemp)
        if (cleanTemp) stagedClean=undefined
        return {status:'stored',session_key:id,added:prepared.added,duplicates:b.events.length-prepared.added,
          held:prepared.held,masked:prepared.masked,count:target.count} as const
      }
      if (s?.dirty || (!s && hasFolder(p,id)) || count(p,id)!==(s?.count??0)) s=restore(p,id)
      return writeBatch(p,b,s,parser)
    },busyTimeoutMs)
  } finally {
    cleanupStaged()
  }
}

export function advanceCursor(binding:Binding,id:string,previous:string,nextCursor:ReturnType<typeof cursor.parse>,parser?:ParserContext,checkApproval?:()=>void,options?:SessionWriteOptions) {
  const parsedCursor=cursor.parse(nextCursor)
  requireThat(parsedCursor.format==='jsonl','UNSUPPORTED_FORMAT')
  const parsedParser=parser?parserContext.parse(parser):undefined
  options?.beforeCommit?.()
  return transaction(binding,true,p=>{
    checkApproval?.()
    const s=ready(p,id)
    requireThat(s.cursor && s.cursor.format==='jsonl' && s.cursor.fingerprint===previous &&
      parsedCursor.position>s.cursor.position,'SOURCE_CHANGED',3)
    s.cursor=parsedCursor
    s.parser=parsedParser
    save(p,s)
    return {status:'advanced',session_key:id,count:s.count} as const
  },options?.busyTimeoutMs)
}

export function checkStoredPrefix(binding:Binding,input:SessionBatch,overlay?:PreviewOverlay,busyTimeoutMs=2000):'match'|'conflict'|'not_stored'|'excluded' {
  const b=selectEvents(binding.project_id,input)
  const id=b.session_key
  const extra=overlay?.get(id)??[]
  const root=join(home(),'projects',binding.project_id)
  if (!existsSync(join(root,'index.sqlite'))) {
    if (!extra.length) return 'not_stored'
    if (b.events.length>extra.length) return 'conflict'
    const seen=new Map<string,string>()
    let matched=0
    for (const e of b.events) {
      const digest=identity(e)
      const dup=seen.get(e.event_key)
      if (dup) {
        if (dup!==digest) return 'conflict'
        continue
      }
      seen.set(e.event_key,digest)
      const item=extra[matched++]
      if (!item || item.event_key!==e.event_key || item.digest!==digest) return 'conflict'
    }
    return 'match'
  }
  return transaction(binding,false,p=>{
    const s=state(p,id)
    if (!s && !extra.length) return 'not_stored'
    if (s?.excluded) return 'excluded'
    if (s) valid(!s.dirty && s.count===count(p,id))
    const storedCount=s?.count??0
    if (b.events.length>storedCount+extra.length) return 'conflict'
    const cache=new Map<string,ReturnType<typeof load>>()
    const prior=s?p.db.prepare('SELECT seq FROM session_events WHERE host=? AND session_key=? AND event_key=?'):undefined
    let matched=0
    const seen=new Map<string,string>()
    for (const e of replayOrder(p,s,b)) {
      const digest=identity(e)
      const dup=seen.get(e.event_key)
      if (dup) {
        if (dup!==digest) return 'conflict'
        continue
      }
      seen.set(e.event_key,digest)
      if (matched<storedCount && s && prior) {
        const old=prior.get(s.host,id,e.event_key)
        if (!old || Number(old.seq)!==matched++) return 'conflict'
        const saved=readRange(p,s,Number(old.seq),1,cache)[0]!
        if (!sameEvent(saved,e,digest)) return 'conflict'
      } else {
        const item=extra[matched++-storedCount]
        if (!item || item.event_key!==e.event_key || item.digest!==digest) return 'conflict'
      }
    }
    return 'match'
  },busyTimeoutMs)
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
  const unlock=confirm===undefined ? undefined : lockCards(binding)
  requireThat(confirm===undefined || unlock,'BUSY',3)
  try { return transaction(binding,confirm!==undefined,p=>{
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
    const extra=extractionLinks(p,s.host,id)
    incoming.push(...extra)
    const cards=loadCards(binding)
    const card=cards.cards.find(c=>c.session_key===id)
    const affected=p.db.prepare(`WITH RECURSIVE impacted(id) AS (
      SELECT owner_id FROM session_refs JOIN session_segments USING(segment_id) WHERE session_key=?
      UNION SELECT value FROM json_each(?)
      UNION SELECT refs.src FROM refs JOIN impacted ON refs.dst=impacted.id
    ) SELECT docs.kind,docs.id,docs.digest FROM docs JOIN impacted USING(id) ORDER BY docs.id`).all(id,JSON.stringify(extra.map(r=>r.owner_id)))
    if (card) affected.push({kind:'card',id,digest:inputDigest('session card',card)})
    const impact={project_id:binding.project_id,binding_id:binding.binding_id,session_key:id,
      events:s.count,segments:parts,incoming,affected,exclude_reimport:true,
      warning:'구간과 조회 위치를 삭제합니다. 연결된 경험·제안·위키는 출처 누락으로 남고 백업은 유지됩니다.'}
    const digest=inputDigest('session delete',impact)
    if (confirm===undefined) return {status:'confirmation_required',...impact,digest}
    requireThat(confirm===digest,'CONFLICT',3)
    const removed=parts.map(r=>({segment_id:String(r.segment_id),digest:String(r.digest)}))
    const tombstone={...s,excluded:true,removed,cursor:undefined,next:0,count:0,last_digest:undefined,last_batch:undefined,parser:undefined,boundaries:undefined}
    if (card || cards.read.some(c=>c.session_key===id))
      saveCards(binding,{...cards,cards:cards.cards.filter(c=>c.session_key!==id),read:cards.read.filter(c=>c.session_key!==id)})
    save(p,tombstone)
    p.published=id
    purge(p,tombstone)
    return {status:'deleted',session_key:id,missing_sources:incoming,excluded:true}
  }) } finally { unlock?.() }
}
