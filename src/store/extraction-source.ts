import { lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../domain/z.js'
import { key,host } from '../domain/session.js'
import { home } from './bindings.js'
import { stage, replaceFile } from './files.js'
import { inputDigest, requestId, requireThat, type Note, type Wiki } from '../domain/records.js'
import type { RecallView } from './recall-index.js'
import { verifySource, type Project } from './project.js'
import { load } from './session-index.js'

export const EXTRACT='moonmem-extract'
export const extractionRequest=(task:string,type:string,claim:string,source:unknown)=>
  'ext-'+inputDigest('extract-propose',[task,type,claim,source]).slice(0,24)

// Multiple grounded quotes can belong to different turns. Keep only positions outside
// the note so older readers can still parse it. The request ID binds the complete set.
const positions=z.array(z.strictObject({session_id:key,host,seq:z.number().int().nonnegative()})).min(2)
const directory=(p:RecallView)=>join(home(),'projects',p.binding.project_id,'extraction-links')
const multi=/^ext-[a-f0-9]{24}-([a-f0-9]{64})$/
export function keepSources(p:Project,base:string,items:z.infer<typeof positions>) {
  if (items.length<2) return base
  const value=positions.parse(items)
  const request=base+'-'+inputDigest('extraction links',value)
  const dir=directory(p)
  mkdirSync(dir,{recursive:true,mode:0o700})
  requireThat(lstatSync(dir).isDirectory(),'INVALID_STORE',4)
  const path=join(dir,requestId(p.binding.project_id,'memory_propose',request)+'.json')
  replaceFile(stage(path,JSON.stringify(value)+'\n'),path)
  return request
}

function linked(p:RecallView,note:Note) {
  const digest=multi.exec(note.request_id)?.[1]
  if (!digest || note.producer!==EXTRACT) return
  const dir=directory(p), path=join(dir,note.id+'.json')
  requireThat(lstatSync(dir).isDirectory() && lstatSync(path).isFile(),'INVALID_STORE',4)
  const items=positions.parse(JSON.parse(readFileSync(path,'utf8')))
  requireThat(inputDigest('extraction links',items)===digest,'INVALID_STORE',4)
  return items
}

// The previous extractor used the same local key and position, but recorded a generic producer.
// A normal MCP event is not a local reference. Require an extraction request, not just a similar ID.
function position(note:Note) {
  const event=note.event
  if (!event || !/^[a-f0-9]{64}$/.test(event.session_id) || !/^seq-(0|[1-9]\d*)$/.test(event.event_id)) return
  if (note.producer!==EXTRACT && !(note.producer==='moonmem' && /^ext-[a-f0-9]{24}$/.test(note.request_id))) return
  return {host:event.host,session_id:event.session_id,seq:Number(event.event_id.slice(4))}
}

export function localExtraction(p:RecallView,record:Wiki|Note) {
  if (record.producer===EXTRACT) return true
  if (!record.event) return false
  if (record.kind==='note') return !!position(record)
  const ref=record.refs.find(r=>r.relation==='proposal')
  const source=ref && p.lookup(ref.dst)
  if (source && source.digest===ref?.expected_digest && source.record.kind==='note')
    return !!position(source.record)
  // A detached local excerpt cannot be cleared for export.
  return /^[a-f0-9]{64}$/.test(record.event.session_id) && /^seq-\d+$/.test(record.event.event_id)
}

export function missingExtraction(p:RecallView,r:Note|Wiki) {
  if (!r.event || !localExtraction(p,r)) return
  const proposal=r.refs.find(ref=>ref.relation==='proposal')
  const note=r.kind==='note' ? r : proposal && p.lookup(proposal.dst)?.record
  const {session_id,host,event_id}=r.event
  if (!p.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_events'").get()) return session_id
  const row=p.db.prepare('SELECT 1 FROM session_events WHERE host=? AND session_key=? AND seq=?')
  let all
  try { all=note?.kind==='note' ? linked(p,note) : undefined } catch { return session_id }
  return (all ?? [{session_id,host,seq:Number(event_id.slice(4))}])
    .find(q=>!row.get(q.host,q.session_id,q.seq))?.session_id
}

export function extractionLinks(p:Project,host:string,id:string) {
  const docs=p.db.prepare("SELECT relative_path,digest FROM docs WHERE kind='note' AND session_id=? ORDER BY id")
  const event=p.db.prepare('SELECT segment_id,digest FROM session_events JOIN session_segments USING(segment_id,host,session_key) WHERE session_key=? AND host=? AND seq=?')
  const cache=new Map<string,ReturnType<typeof load>>()
  const rows=docs.all(JSON.stringify([host,id]))
  const dir=directory(p)
  if (lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) {
    const find=p.db.prepare("SELECT relative_path,digest FROM docs WHERE id=? AND kind='note' AND session_id<>?")
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.json')) continue
      const row=find.get(file.slice(0,-5),JSON.stringify([host,id]))
      if (row) rows.push(row)
    }
  }
  return rows.flatMap(row=>{
    const {record:note}=verifySource(p.root,p.binding.project_id,String(row.relative_path),String(row.digest))
    if (note.kind!=='note') return []
    const primary=position(note)
    if (!primary) return []
    return (linked(p,note) ?? [primary]).flatMap(ref=>{
      if (ref.host!==host || ref.session_id!==id) return []
      const hit=event.get(id,host,ref.seq)
      if (!hit) return []
      const segment_id=String(hit.segment_id), expected_digest=String(hit.digest)
      const part=cache.get(segment_id) ?? load(p,id,segment_id,expected_digest)
      cache.set(segment_id,part)
      const message=part.rows.find(r=>r.event.seq===ref.seq)?.event
      if (!message || message.role!=='user') return []
      if (note.producer!==EXTRACT) {
        const source={session_id:id,seq:ref.seq,at:message.observed_at}
        const types=['declared_rule','correction','choice','failure_fix','repeated_preference']
        if (!types.some(type=>extractionRequest(note.task_id,type,note.claim,source)===note.request_id)) return []
      }
      return [{owner_kind:'note',owner_id:note.id,segment_id,expected_digest,first_seq:ref.seq,last_seq:ref.seq}]
    })
  })
}
