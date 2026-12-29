import { rebuildLinks } from './session-links.js'
import { join } from 'node:path'
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { z } from '../domain/z.js'
import { errorKind, Fault, hash, requireThat, uuid } from '../domain/records.js'
import { cursor, host, key, parserContext, segmentKey, stored, task, type SessionEvent } from '../domain/session.js'
import { readEarly, replaceFile, stage, type EarlyBytes } from './files.js'
import { cachedStmt } from './index-seal.js'
import { fingerprint } from './recall-catalog.js'
import { home } from './bindings.js'
import { identityOf, isSqliteBusy, Project, sessionDDL } from './project.js'
import type { Binding } from './bindings.js'
import type { Group } from './state-proof.js'

export const maxBytes=256*1024
export const boundaryEntry=z.strictObject({
  boundary:z.enum(['switch','end','idle']),
  task_id:task,
  first_seq:z.number().int().nonnegative(),
  last_seq:z.number().int().nonnegative(),
  evidence_ids:z.array(uuid).max(12),
  episode_id:key.optional(),
  status:z.enum(['pending','confirmed'])
})
export type BoundaryEntry=z.infer<typeof boundaryEntry>
const replacement=z.strictObject({id:key,digest:key})
const stateSchema=z.strictObject({
  schema_version:z.literal(1),project_id:uuid,session_key:key,host,
  count:z.number().int().nonnegative(),last_digest:key.optional(),
  dirty:z.boolean(),excluded:z.boolean(),cursor:cursor.optional(),next:z.number().int().nonnegative(),
  last_batch:key.optional(),removed:z.array(z.strictObject({segment_id:key,digest:key})).optional(),
  filling:z.strictObject({old:replacement,parts:z.array(replacement).min(1).max(64)}).optional(),
  parser:parserContext.optional(),
  boundaries:z.array(boundaryEntry).optional()
})
export type State=z.infer<typeof stateSchema>
export function valid(value:unknown):asserts value {
  requireThat(value,'RECOVERY_REQUIRED',4)
}
// Many short reads in a row may keep one connection open. Each still has a transaction of its own, so it sees the latest commit.
// With a lease the caller has checked the folders a moment ago and checks them again before it uses the results.
// "reading" are files that the run asked for ahead of time. The run waits for them before it ends.
export type Kept={reader?:Project,file?:string,lease?:()=>boolean,leased?:string,reading?:Promise<unknown>,group?:Group}
export function release(kept:Kept) {
  kept.reader?.close()
  kept.reader=undefined
  kept.file=undefined
}
export function transaction<T>(binding:Binding,write:boolean,run:(p:Project)=>T,busyTimeoutMs=2000,kept?:Kept):T {
  let p:Project|undefined, step='open'
  try {
    if (kept) {
      valid(!write)
      if (kept.reader && (kept.reader.binding!==binding || !kept.file ||
          // A group looks at the index once, at its end.
          !kept.group && identityOf(join(kept.reader.root,'index.sqlite'))!==kept.file)) release(kept)
      if (kept.reader) {
        kept.reader.leased=!!kept.lease?.()
        if (kept.reader.leased) kept.leased=kept.reader.root
        else kept.reader.checkFolders()
        kept.reader.absent=kept.reader.leased ? kept.group?.absent : undefined
      }
    }
    p=kept?.reader ?? new Project(binding,!write)
    if (kept && !kept.reader) {
      kept.file=identityOf(join(p.root,'index.sqlite'))
      kept.group?.opened(kept.file)
    }
    if (kept) kept.reader=undefined
    step='begin'
    if (write) {
      p.beginWrite(busyTimeoutMs)
      p.db.exec(sessionDDL())
    } else {
      const timeout=Math.max(0,Math.floor(busyTimeoutMs))
      p.db.exec(`PRAGMA busy_timeout=${timeout}; BEGIN`)
      valid(cachedStmt(p.db,'PRAGMA user_version').get()?.user_version===1)
    }
    step='run'
    const result=run(p)
    step='commit'
    if (write) p.commit()
    else if (kept) {
      p.db.exec('COMMIT')
      kept.reader=p
    }
    return result
  } catch (e) {
    if (p?.published) throw new Fault('INDEX_PENDING',4,p.published)
    if (e instanceof Fault) throw e
    if (isSqliteBusy(e)) throw new Fault('BUSY',4)
    throw new Fault('RECOVERY_REQUIRED',4,undefined,step+':'+errorKind(e))
  } finally {if (!kept?.reader) p?.close()}
}
export function checkKept(kept:Kept) {
  const root=kept.leased
  kept.leased=undefined
  try {
    if (root!==undefined) collectionFolder(root)
    kept.reader?.checkFolders()
  } catch (e) {
    if (e instanceof Fault) throw e
    throw new Fault('RECOVERY_REQUIRED',4,undefined,'open:'+errorKind(e))
  }
}
function directory(path:string,create=false) {
  if (create && !lstatSync(path,{throwIfNoEntry:false})) mkdirSync(path,{mode:0o700})
  valid(lstatSync(path).isDirectory())
  return path
}
function folder(p:Project,id:string,create=false) {
  valid(key.safeParse(id).success)
  return directory(join(directory(join(p.root,'sessions'),create),id),create)
}
function stateFile(p:Project,id:string,create=false) {
  valid(key.safeParse(id).success)
  return join(directory(join(p.root,'collection'),create),id+'.json')
}
export function state(p:Project,id:string):State|undefined {
  if (p.leased && p.absent?.(id)) return
  // Under a lease checkKept() looks at the folder before anything read from it is used.
  const dir=p.leased ? join(p.root,'collection') : stateFolder(p)
  return dir===undefined ? undefined : stateIn(p,dir,id)
}
const stateFolder=(p:Project)=>collectionFolder(p.root)
function collectionFolder(root:string) {
  const dir=join(root,'collection')
  const stat=lstatSync(dir,{throwIfNoEntry:false})
  if (!stat) return
  valid(stat.isDirectory())
  return dir
}
function stateIn(p:Project,dir:string,id:string,early?:EarlyBytes):State|undefined {
  valid(key.safeParse(id).success)
  const path=join(dir,id+'.json')
  const file=lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (!file) return
  valid(file.isFile() && file.nlink===1n)
  const text=early && fingerprint(early.stat)===fingerprint(file) ? early.chunk.toString('utf8') : readFileSync(path,'utf8')
  return parseState(p.binding.project_id,id,text)
}
export function parseState(projectId:string,id:string,text:string):State {
  const s=stateSchema.parse(JSON.parse(text))
  valid(s.session_key===id && s.project_id===projectId)
  return s
}

export type EarlyStates=Map<string,EarlyBytes|undefined>
export async function readStatesEarly(binding:Binding,ids:Iterable<string>,states:EarlyStates) {
  const list=[...new Set(ids)].filter(id=>key.safeParse(id).success)
  const dir=join(home(),'projects',binding.project_id,'collection')
  const bytes=await readEarly(list.map(id=>join(dir,id+'.json')),maxBytes)
  list.forEach((id,i)=>states.set(id,bytes[i]))
}

// A contiguous run of read-only checks can share one snapshot. Read each checkpoint
// in order, including duplicate ids. Stop at the first file needing reconciliation.
// Never carry these counts across an await, source hook or publication.
export function checkpointWindow<T>(binding:Binding,ids:string[],busyTimeoutMs:number,kept:Kept,
  accept:(s:State,i:number)=>T|undefined,early?:EarlyStates):T[] {
  const result=transaction(binding,false,p=>{
    const version=p.db.prepare('PRAGMA data_version')
    const before=version.get()!.data_version
    const items:T[]=[]
    let counts:Map<string,number>|undefined
    const dir=stateFolder(p)
    if (dir===undefined) return {version,before,items}
    for (const [i,id] of ids.entries()) {
      const s=stateIn(p,dir,id,early?.get(id))
      if (!s) break
      if (!s.excluded) {
        valid(!s.dirty)
        // The covering session_sequence index restricts work to the requested ids.
        counts??=new Map(p.db.prepare(
          'SELECT session_key,count(*) n FROM session_events WHERE session_key IN (SELECT value FROM json_each(?)) GROUP BY session_key'
        ).all(JSON.stringify(ids)).map(r=>[String(r.session_key),Number(r.n)]))
        // A writer can publish the next JSON after this transaction's first read.
        // Only diagnose a count mismatch if the snapshot is still current.
        if ((counts.get(id)??0)!==s.count) return {version,before,items:undefined}
      }
      const item=accept(s,i)
      if (item===undefined) break
      items.push(item)
    }
    return {version,before,items}
  },busyTimeoutMs,kept)
  // A different connection may have committed while the JSON files were read.
  // Discard the entire provisional window and let the caller read one fresh checkpoint.
  const reader=kept.reader!
  try {
    reader.checkFolders()
    if (identityOf(join(reader.root,'index.sqlite'))!==kept.file ||
        result.version.get()!.data_version!==result.before ||
        !lstatSync(join(reader.root,'collection'),{throwIfNoEntry:false})?.isDirectory()) return []
    valid(result.items)
    return result.items
  } catch (error) {
    if (error instanceof Fault) throw error
    if (isSqliteBusy(error)) throw new Fault('BUSY',4)
    throw new Fault('RECOVERY_REQUIRED',4,undefined,'open:'+errorKind(error))
  }
}
export function serializeState(s:State) {
  return JSON.stringify(stateSchema.parse(s))+'\n'
}
export function save(p:Project,s:State,stagedTemp?:string) {
  if (s.dirty) folder(p,s.session_key,true)
  const path=stateFile(p,s.session_key,true)
  const payload=serializeState(s)
  replaceFile(stagedTemp ?? stage(path,payload),path)
}

const utf8 = new TextDecoder('utf8',{fatal:true})
function decode(p:Project,id:string,segment:string,path:string,expected?:string) {
  const stat=lstatSync(path)
  valid(stat.isFile() && stat.nlink===1 && stat.size<=maxBytes)
  const bytes=readFileSync(path)
  const digest=hash(bytes)
  valid(!expected || digest===expected)
  const text=utf8.decode(bytes)
  valid(text.endsWith('\n'))
  let offset=0
  const rows=text.slice(0,-1).split('\n').map(line=>{
    const event=stored.parse(JSON.parse(line))
    valid(JSON.stringify(event)===line)
    valid(event.project_id===p.binding.project_id && event.session_key===id && event.segment_id===segment)
    const length=Buffer.byteLength(line)+1
    const row={event,offset,length}
    offset+=length
    return row
  })
  valid(offset===bytes.length && segmentKey(rows.map(r=>r.event))===segment)
  return {rows,digest}
}
export function load(p:Project,id:string,segment:string,expected?:string) {
  valid(key.safeParse(segment).success)
  return decode(p,id,segment,join(folder(p,id),segment+'.jsonl'),expected)
}
type Part=ReturnType<typeof decode>
function index(p:Project,s:State,part:Part) {
  const segment=part.rows[0]!.event.segment_id
  p.db.prepare('INSERT INTO session_segments VALUES(?,?,?,?)').run(segment,s.host,s.session_key,part.digest)
  const insert=p.db.prepare('INSERT INTO session_events VALUES(?,?,?,?,?,?,?,?)')
  for (const {event:e,offset,length} of part.rows) {
    valid(e.host===s.host && e.seq===s.count)
    insert.run(s.host,s.session_key,s.count++,e.event_key,segment,offset,length,e.task_id??null)
  }
  s.last_digest=part.digest
}
export type PreparedSegment={
  id:string
  text:string
  digest:string
  rows:{event:SessionEvent,offset:number,length:number}[]
}
export function prepareSegments(projectId:string,sessionKey:string,events:Omit<SessionEvent,'segment_id'>[]):PreparedSegment[] {
  const out:PreparedSegment[]=[]
  const split=(chunk:Omit<SessionEvent,'segment_id'>[])=>{
    const id=segmentKey(chunk)
    const rows:{event:SessionEvent,offset:number,length:number}[]=[]
    const lines:string[]=[]
    let offset=0
    for (const raw of chunk) {
      const event=stored.parse({...raw,segment_id:id})
      valid(event.project_id===projectId && event.session_key===sessionKey && event.segment_id===id)
      const line=JSON.stringify(event)
      const length=Buffer.byteLength(line)+1
      rows.push({event,offset,length})
      lines.push(line)
      offset+=length
    }
    if (offset>maxBytes) {
      requireThat(chunk.length>1)
      const mid=Math.floor(chunk.length/2)
      split(chunk.slice(0,mid))
      split(chunk.slice(mid))
      return
    }
    const text=lines.join('\n')+'\n'
    const digest=hash(Buffer.from(text,'utf8'))
    out.push({id,text,digest,rows})
  }
  for (let i=0;i<events.length;i+=64) split(events.slice(i,i+64))
  return out
}
export function publishPrepared(p:Project,s:State,seg:PreparedSegment,stagedTemp?:string) {
  const path=join(folder(p,s.session_key,true),seg.id+'.jsonl')
  valid(!lstatSync(path,{throwIfNoEntry:false}))
  const temp=stagedTemp ?? stage(path,seg.text)
  replaceFile(temp,path)
  p.published=seg.id
  index(p,s,{rows:seg.rows,digest:seg.digest})
}
export function publish(p:Project,s:State,events:Omit<SessionEvent,'segment_id'>[]) {
  const id=segmentKey(events)
  const path=join(folder(p,s.session_key,true),id+'.jsonl')
  const text=events.map(e=>JSON.stringify(stored.parse({...e,segment_id:id}))+'\n').join('')
  if (Buffer.byteLength(text)>maxBytes) {
    requireThat(events.length>1)
    const mid=Math.floor(events.length/2)
    publish(p,s,events.slice(0,mid))
    publish(p,s,events.slice(mid))
    return
  }
  valid(!lstatSync(path,{throwIfNoEntry:false}))
  const temp=stage(path,text)
  const part=decode(p,s.session_key,id,temp)
  replaceFile(temp,path)
  p.published=id
  index(p,s,part)
}
export function segments(p:Project,id:string) {
  const files=readdirSync(folder(p,id)).filter(f=>!f.endsWith('.tmp'))
  valid(files.every(f=>/^[a-f0-9]{64}\.jsonl$/.test(f)))
  return files.map(f=>f.slice(0,-6)).sort()
}
export function hasFolder(p:Project,id:string) {
  if (p.leased && p.absent?.(id)) return false
  valid(key.safeParse(id).success)
  const root=join(p.root,'sessions')
  return !!lstatSync(root,{throwIfNoEntry:false}) &&
    !!lstatSync(join(directory(root),id),{throwIfNoEntry:false})
}
export function purge(p:Project,s:State) {
  valid(s.excluded && s.removed)
  const id=s.session_key
  if (hasFolder(p,id)) {
    const allowed=new Map(s.removed.map(part=>[part.segment_id,part.digest]))
    const remaining=segments(p,id)
    for (const segment of remaining) {
      const digest=allowed.get(segment)
      valid(digest)
      load(p,id,segment,digest)
    }
    for (const segment of remaining) unlinkSync(join(folder(p,id),segment+'.jsonl'))
  }
  p.db.prepare('DELETE FROM session_segments WHERE session_key=?').run(id)
}
export function count(p:Project,id:string) {
  return Number(cachedStmt(p.db,'SELECT count(*) n FROM session_events WHERE session_key=?').get(id)!.n)
}

// All replacement bytes are staged before recording intent. Until the dirty checkpoint
// advances, replay can finish any prefix of the renames, including a completed unlink.
function finishFill(p:Project,s:State) {
  const id=s.session_key, plan=s.filling
  valid(s.dirty && plan)
  const path=(key:string)=>join(folder(p,id),key+'.jsonl')
  const rows=plan.parts.flatMap(part=>{
    valid(part.id!==plan.old.id)
    const dst=path(part.id)
    if (!lstatSync(dst,{throwIfNoEntry:false})) {
      decode(p,id,part.id,dst+'.fill.tmp',part.digest)
      replaceFile(dst+'.fill.tmp',dst)
    }
    return load(p,id,part.id,part.digest).rows
  })
  if (lstatSync(path(plan.old.id),{throwIfNoEntry:false})) {
    const old=load(p,id,plan.old.id,plan.old.digest)
    valid(rows.length===old.rows.length && old.rows.every(({event},i)=>
      rows[i]!.event.seq===event.seq && rows[i]!.event.event_key===event.event_key))
    unlinkSync(path(plan.old.id))
  }
  if (s.last_digest===plan.old.digest) s.last_digest=plan.parts.at(-1)!.digest
  delete s.filling
  save(p,s)
}

// A dirty checkpoint predates publication. Only its own directory needs replay.
export function restore(p:Project,id:string) {
  const old=state(p,id)
  if (old?.excluded) {
    purge(p,old)
    return old
  }
  if (old?.filling) finishFill(p,old)
  const parts=segments(p,id).map(segment=>{
    const part=load(p,id,segment)
    const first=part.rows[0]!.event
    return {segment,seq:first.seq,host:first.host,digest:part.digest,part}
  }).sort((a,b)=>a.seq-b.seq)
  valid(parts.length || old?.count===0)
  const s:State={schema_version:1,project_id:p.binding.project_id,session_key:id,host:old?.host??parts[0]!.host,
    count:0,dirty:false,excluded:false,next:old?.next??0,cursor:old?.cursor,last_batch:old?.last_batch,
    parser:old?.parser,...(old?.boundaries?.length?{boundaries:old.boundaries}:{})}
  p.db.prepare('DELETE FROM session_segments WHERE session_key=?').run(id)
  let matched=!old?.count
  for (const item of parts) {
    index(p,s,item.part)
    if (s.count===old?.count) matched=old.last_digest===s.last_digest
  }
  valid(matched)
  // Keep the previous confirmed source position when a batch was interrupted.
  // A retry compares the already published prefix before advancing the cursor.
  if (old?.count!==s.count) {s.last_batch=undefined;s.parser=undefined}
  save(p,s)
  return s
}

// A session read again from the host's file keeps its old copy here until the new one is stored.
const ASIDE='sessions-before'
const aside=(p:Project)=>join(p.root,ASIDE)
export function setAside(p:Project,id:string) {
  const s=state(p,id)
  valid(s && !s.excluded && !s.dirty && s.count===count(p,id))
  directory(aside(p),true)
  replaceFile(folder(p,id),join(aside(p),id))
  replaceFile(stateFile(p,id),join(aside(p),id+'.json'))
  p.db.prepare('DELETE FROM session_segments WHERE session_key=?').run(id)
}
type Says=(body:string)=>boolean
const readable=(files:string[],says:Says)=>files.reduce((n,file)=>n+readFileSync(file,'utf8').split('\n')
  .filter(line=>{ const body=line && JSON.parse(line).body; return body && says(body) }).length,0)
// Keep the new copy only when it says at least as much as the old one. Returns the replaced sessions.
export function settleAside(p:Project,says:Says) {
  if (!lstatSync(aside(p),{throwIfNoEntry:false})) return []
  const replaced:string[]=[]
  for (const name of readdirSync(directory(aside(p)))) {
    if (name.endsWith('.json')) continue
    valid(key.safeParse(name).success)
    const old=join(aside(p),name), oldState=old+'.json', path=join(p.root,'sessions',name)
    const files=(dir:string)=>readdirSync(dir).filter(f=>f.endsWith('.jsonl')).map(f=>join(dir,f))
    const fresh=state(p,name)
    if (fresh?.excluded || fresh && !fresh.dirty && readable(files(path),says)>=readable(files(old),says)) replaced.push(name)
    else {
      p.db.prepare('DELETE FROM session_segments WHERE session_key=?').run(name)
      rmSync(path,{recursive:true,force:true})
      replaceFile(old,path)
      if (lstatSync(oldState,{throwIfNoEntry:false})) replaceFile(oldState,stateFile(p,name,true))
      restore(p,name)
    }
    rmSync(old,{recursive:true,force:true})
    rmSync(oldState,{force:true})
  }
  rmSync(aside(p),{recursive:true,force:true})
  return replaced
}

// Order, numbers and the parts that knowledge points at stay.
// Only an empty message elsewhere gets its text, and only a wrong speaker is corrected.
export function fillSession(p:Project,id:string,fresh:Map<string,Omit<SessionEvent,'segment_id'|'seq'|'collected_at'>>) {
  const s=state(p,id)
  valid(s && !s.excluded && !s.dirty && s.count===count(p,id))
  const linked=new Set(p.db.prepare('SELECT DISTINCT segment_id FROM session_refs').all().map(r=>String(r.segment_id)))
  const parts=p.db.prepare(`SELECT s.segment_id,s.digest FROM session_segments s JOIN session_events e USING(segment_id)
    WHERE s.session_key=? GROUP BY s.segment_id ORDER BY min(e.seq)`).all(id)
  let filled=0
  for (const part of parts) {
    const segment=String(part.segment_id)
    const last=String(part.digest)
    if (linked.has(segment)) continue
    let changed=0
    const events=load(p,id,segment,last).rows.map(({event:{segment_id,...old}})=>{
      const now=fresh.get(old.event_key)
      const host=now?.role==='system' && old.role!=='system'
      if (!now || !host && (now.masking==='held' || old.masking!=='held' && old.role===now.role)) return old
      changed++
      const {body,masks,masking,...rest}=old
      return {...rest,role:now.role,masking:now.masking,masks:now.masks,...(now.body!==undefined && {body:now.body})}
    })
    if (!changed) continue
    filled+=changed
    const parts=prepareSegments(p.binding.project_id,id,events).map(next=>{
      const path=join(folder(p,id),next.id+'.jsonl.fill.tmp')
      replaceFile(stage(path,next.text),path)
      return {id:next.id,digest:next.digest}
    })
    s.dirty=true
    s.filling={old:{id:segment,digest:last},parts}
    save(p,s)
    finishFill(p,s)
  }
  if (filled) {
    restore(p,id)
    rebuildLinks(p)
  }
  return filled
}
const SCOPE_MANIFEST_FILE = /^scope-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i

export function isCollectionMetaFile(file: string): boolean {
  return (
    file === 'sync-state.json' ||
    file === 'rejected-proposals.json' ||
    file === 'alert-watermark.json' ||
    SCOPE_MANIFEST_FILE.test(file)
  )
}

export function sessionIds(p:Project) {
  const ids=new Set<string>()
  for (const name of ['sessions','collection']) {
    const dir=join(p.root,name)
    if (!lstatSync(dir,{throwIfNoEntry:false})) continue
    for (const file of readdirSync(directory(dir))) {
      if (file.endsWith('.tmp')) continue
      if (name==='collection' && isCollectionMetaFile(file)) continue
      const id=name==='sessions'?file:file.replace(/\.json$/,'')
      valid(key.safeParse(id).success)
      ids.add(id)
    }
  }
  return ids
}
export function rebuildSessions(p:Project) {
  p.db.exec(sessionDDL())
  const ids=sessionIds(p)
  p.db.exec('DELETE FROM session_segments')
  let events=0,sessions=0
  for (const id of ids) {
    const s=restore(p,id)
    if (!s.excluded && s.count) {sessions++;events+=s.count}
  }
  rebuildLinks(p)
  return {sessions,events}
}
