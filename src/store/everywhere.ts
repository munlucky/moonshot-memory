import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { approve, normalizeClaim, propose, review } from '../domain/knowledge.js'
import { requireThat } from '../domain/records.js'
import { safeText } from '../domain/screen.js'
import { home, PERSONAL_ID } from './bindings.js'
import { withProject } from './project.js'
import { withQuery, type RecallView } from './recall-index.js'

// No checkout, binding registration or session sources. The source project groups its
// promotions as a task, and its wiki ID makes a repeated request idempotent.
const personal = () => ({root:home(),binding_id:PERSONAL_ID,project_id:PERSONAL_ID})

function snapshots(p:RecallView) {
  const rows=p.db.prepare("SELECT id FROM docs WHERE kind='wiki' AND review='approved' ORDER BY recorded_at DESC,id").all()
  return rows.flatMap(row=>{
    const wiki=p.lookup(String(row.id))?.record
    if (wiki?.kind!=='wiki' || wiki.type!=='preference') return []
    const ref=wiki.refs.find(r=>r.relation==='proposal')
    const note=ref && p.lookup(ref.dst)
    if (!note || note.digest!==ref!.expected_digest || note.record.kind!=='note' || note.record.basis!=='user_statement') return []
    return [{id:wiki.id,text:safeText(wiki.body),recorded_at:wiki.recorded_at,
      source_project_id:wiki.task_id,source_wiki_id:note.record.request_id}]
  })
}

export function everywhere() {
  return existsSync(join(home(),'projects',PERSONAL_ID)) ? withQuery(personal(),snapshots) : []
}

export function promote(project:string, wiki:string, claim:string) {
  return withProject(personal(),p=>{
    const existing=snapshots(p).find(rule=>normalizeClaim(rule.text)===normalizeClaim(claim))
    if (existing) return {id:existing.id}
    const {proposal_id}=propose(p,{request_id:wiki,task_id:project,kind:'preference',basis:'user_statement',claim,evidence_ids:[]})
    const {wiki_id}=approve(p,proposal_id,review(p,proposal_id).digest)
    return {id:wiki_id}
  })
}

export function removePersonal(id:string) {
  return withProject(personal(),p=>{
    const matches=snapshots(p).filter(rule=>id.length>=8 && rule.id.startsWith(id))
    requireThat(matches.length===1,'INVALID_REFERENCE')
    const target=matches[0]!.id
    const wiki=p.lookup(target)!.record
    const proposal=wiki.refs.find(ref=>ref.relation==='proposal')!.dst
    for (const key of [target,proposal]) {
      const {digest}=p.deleteRecord(key) as {digest:string}
      p.deleteRecord(key,digest)
    }
    return {id:target,status:'removed'}
  })
}

// Only runtime context includes personal text. Never put it in a project file or
// give a personal ID to the project's correction tool.
export function appendPersonal(text:string,limit:number,items=everywhere(),sizeOf:(s:string)=>number=Buffer.byteLength) {
  const heading='Personal preferences (project rules and the repository take precedence):'
  let left=limit-sizeOf(text)-sizeOf(heading)-(text ? 2 : 0)
  const lines=[]
  for (const item of items) {
    const rule=normalizeClaim(item.text)
    const size=sizeOf(rule)+3
    if (size>left || text.includes('] '+rule+'\n') || text.endsWith('] '+rule)) continue
    lines.push('- '+rule)
    left-=size
  }
  return lines.length ? (text ? text+'\n\n' : '')+[heading,...lines].join('\n') : text
}
