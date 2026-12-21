import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, timestamp } from './fixtures/session-adapters.mjs'
import { withProject } from '../dist/store/project.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { check } from '../dist/domain/check.js'
import { hash } from '../dist/domain/records.js'
import { storeSession } from '../dist/store/sessions.js'
import { derive } from '../dist/store/episodes.js'

test('repeating a current decision cannot redirect a correction to a different rule',t=>{
  const {binding:b}=fixture(t)
  const task_id='responses'
  const api='Always use JSON for API responses.'
  const html='Never use JSON for HTML error responses.'
  const publish=(claim,task)=>withProject(b,p=>{
    const {proposal_id}=propose(p,{request_id:hash(claim+task),task_id:task,kind:'decision',
      basis:'user_statement',claim,evidence_ids:[]})
    return approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
  })
  const other=publish(html,task_id)
  const evidence=check(b,task_id,[],[process.execPath,'-e','process.exit(0)']).evidence_id
  const {session_key}=storeSession(b,{project_id:b.project_id,session_id:'restate',host:'codex',start:0,
    cursor:{format:'jsonl',position:500,fingerprint:hash('first')},
    events:[{project_id:b.project_id,role:'user',observed_at:timestamp,visibility:'public',body:api}]})
  const input={ranges:[{session_key,first_seq:0,last_seq:0}],evidence_ids:[evidence],discover:true}
  const current=publish(api.replace('JSON','ＪＳＯＮ'),task_id)
  const preview=derive(b,task_id,input)
  assert.deepEqual(preview.discovered.map(d=>[d.kind,d.target_id]),[['decision',undefined]])
  const saved=derive(b,task_id,input,preview.digest)
  const note=withProject(b,p=>review(p,saved.discovered[0].proposal_id))
  assert.equal(note.category,'decision')
  assert.equal(note.target_id,undefined)
  assert.ok(note.conflicts.some(c=>c.id===current && c.relation==='exact_duplicate'))
  assert.ok(note.conflicts.some(c=>c.id===other && c.relation==='conflicting'))
})
