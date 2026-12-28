import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../domain/z.js'
import { hash, inputDigest, requireThat, uuid } from '../domain/records.js'
import { key, task } from '../domain/session.js'
import { replaceFile, stage } from './files.js'
import type { Project } from './project.js'

const seq=z.number().int().nonnegative()
export const selection=z.strictObject({session_key:key,first_seq:seq,last_seq:seq})
const part=selection.extend({segment_id:key,expected_digest:key})
const link=part.extend({
  evidence:z.array(z.strictObject({id:uuid,digest:key})),notes:z.array(uuid)
})
const schema=z.strictObject({
  schema_version:z.literal(1),project_id:uuid,task_id:task,episode_id:key,links:z.array(link),episode_digest:key.optional()
})
export type Links=z.infer<typeof schema>
export type Part=z.infer<typeof part>
export function noteRequest(id:string,parts:Part[],claim:string,category:string,target:string|undefined,ids:string[]) {
  const ranges=parts.map(({segment_id,session_key,first_seq,last_seq,expected_digest})=>
    JSON.stringify([segment_id,session_key,first_seq,last_seq,expected_digest])).sort()
  return inputDigest('session proposal',[id,ranges,claim,category,target,ids])
}

export const episodeId=(p:Project,name:string)=>inputDigest('episode',[p.binding.project_id,name])

export function localFile(p:Project,folder:'session-links'|'episodes',id:string,data?:string,stagedTemp?:string) {
  requireThat(key.safeParse(id).success)
  const dir=join(p.root,folder)
  if (!lstatSync(dir,{throwIfNoEntry:false})) {
    if (data===undefined) return
    mkdirSync(dir,{mode:0o700})
  }
  requireThat(lstatSync(dir).isDirectory(),'INVALID_STORE',4)
  const path=join(dir,id+'.json')
  const stat=lstatSync(path,{throwIfNoEntry:false})
  requireThat(!stat || stat.isFile() && stat.nlink===1,'INVALID_STORE',4)
  if (data===undefined) return stat?readFileSync(path,'utf8'):undefined
  replaceFile(stagedTemp ?? stage(path,data),path)
  p.published=id
}

export function readLinks(p:Project,id:string) {
  const raw=localFile(p,'session-links',id)
  if (raw===undefined) return
  const item=schema.parse(JSON.parse(raw))
  requireThat(item.project_id===p.binding.project_id && item.episode_id===id &&
    episodeId(p,item.task_id)===id,'INVALID_STORE',4)
  return item
}

export function indexLinks(p:Project,item:Links) {
  const ref=p.db.prepare('INSERT OR IGNORE INTO session_refs VALUES(?,?,?,?,?,?)')
  for (const r of item.links) {
    const args=[r.segment_id,r.first_seq,r.last_seq,r.expected_digest] as const
    ref.run('episode',item.episode_id,...args)
    for (const e of r.evidence) ref.run('evidence',e.id,...args)
    for (const id of r.notes) ref.run('note',id,...args)
  }
}

function validEpisode(item:Links,raw:string) {
  requireThat(item.episode_digest===hash(raw),'INVALID_STORE',4)
}

export function indexEpisode(p:Project,item:Links,raw:string) {
  validEpisode(item,raw)
  const e=JSON.parse(raw)
  requireThat(e.project_id===item.project_id && e.episode_id===item.episode_id &&
    e.task_id===item.task_id && key.safeParse(e.input_digest).success,'INVALID_STORE',4)
  p.db.prepare('INSERT OR REPLACE INTO episodes VALUES(?,?,?,?,?)')
    .run(item.episode_id,item.task_id,hash(raw),e.input_digest,e.extractor_version)
}

export function hasValidEpisode(p:Project,item:Links) {
  if (!item.episode_digest) return false
  const raw=localFile(p,'episodes',item.episode_id)
  if (!raw || hash(raw)!==item.episode_digest) return false
  const row=p.db.prepare('SELECT digest FROM episodes WHERE episode_id=?').get(item.episode_id)
  return !!row && row.digest===item.episode_digest
}

export function listLinks(p:Project):Links[] {
  const dir=join(p.root,'session-links')
  const stat=lstatSync(dir,{throwIfNoEntry:false})
  if (!stat) return []
  requireThat(stat.isDirectory(),'INVALID_STORE',4)
  const items:Links[]=[]
  for (const file of readdirSync(dir).sort()) {
    if (file.endsWith('.tmp')) continue
    const id=file.replace(/\.json$/,'')
    const item=readLinks(p,id)
    requireThat(item,'INVALID_STORE',4)
    items.push(item)
  }
  return items
}

export type SessionLinkRecord={
  task_id:string
  episode_id:string
  segment_id:string
  expected_digest:string
  first_seq:number
  last_seq:number
  evidence_ids:string[]
  episode_valid:boolean
  indexed:boolean
}

export function linksBySession(p:Project) {
  const groups=new Map<string,Links[]>()
  for (const item of listLinks(p)) {
    for (const id of new Set(item.links.map(part=>part.session_key))) {
      const group=groups.get(id) ?? []
      group.push(item)
      groups.set(id,group)
    }
  }
  return groups
}

export function sessionLinksSummary(p:Project,session_key:string,items=listLinks(p)):SessionLinkRecord[] {
  const out:SessionLinkRecord[]=[]
  const refStmt=p.db.prepare(`SELECT 1 FROM session_refs
    WHERE owner_kind='episode' AND owner_id=? AND segment_id=? AND first_seq=? AND last_seq=? AND expected_digest=?`)
  for (const item of items) {
    const matching=item.links.filter(r=>r.session_key===session_key)
    if (!matching.length) continue
    const episode_valid=hasValidEpisode(p,item)
    for (const r of matching) {
      const indexed=!!refStmt.get(item.episode_id,r.segment_id,r.first_seq,r.last_seq,r.expected_digest)
      out.push({
        task_id:item.task_id,
        episode_id:item.episode_id,
        segment_id:r.segment_id,
        expected_digest:r.expected_digest,
        first_seq:r.first_seq,
        last_seq:r.last_seq,
        evidence_ids:r.evidence.map(e=>e.id),
        episode_valid,
        indexed
      })
    }
  }
  return out.sort((a,b)=>a.first_seq-b.first_seq || a.last_seq-b.last_seq || a.episode_id.localeCompare(b.episode_id))
}

export function rebuildLinks(p:Project) {
  const dir=join(p.root,'session-links')
  const stat=lstatSync(dir,{throwIfNoEntry:false})
  if (!stat) return
  requireThat(stat.isDirectory(),'INVALID_STORE',4)
  p.db.exec('DELETE FROM session_refs; DELETE FROM episodes')
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.tmp')) continue
    const id=file.replace(/\.json$/,'')
    const item=readLinks(p,id)
    requireThat(item,'INVALID_STORE',4)
    indexLinks(p,item)
    const raw=localFile(p,'episodes',id)
    if (raw && hash(raw)===item.episode_digest) indexEpisode(p,item,raw)
  }
}
