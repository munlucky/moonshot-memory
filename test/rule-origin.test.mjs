import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, timestamp } from './fixtures/session-adapters.mjs'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { check } from '../dist/domain/check.js'
import { hash } from '../dist/domain/records.js'
import { storeSession } from '../dist/store/sessions.js'
import { derive } from '../dist/store/episodes.js'
import { standingRules } from '../dist/retrieval/standing-rules.js'
import { recall } from '../dist/retrieval/query.js'

function setup(t) {
  const {binding:b}=fixture(t)
  const task_id='format'
  const evidence=check(b,task_id,[],[process.execPath,'-e','process.exit(0)']).evidence_id
  const publish=id=>withProject(b,p=>approve(p,id,review(p,id).digest).wiki_id)
  const submit=(claim,extra={})=>withProject(b,p=>propose(p,{request_id:hash(claim),task_id,
    kind:'decision',basis:'user_statement',claim,evidence_ids:[],...extra}).proposal_id)
  const rules=()=>withQuery(b,p=>standingRules(p)?.instructions)
  return {b,task_id,evidence,publish,submit,rules}
}

test('approved observations remain searchable without becoming user instructions',t=>{
  const {b,evidence,publish,submit,rules}=setup(t)
  for (const topics of [undefined,['runtime']]) {
    const name=topics?'worker':'server'
    const input={basis:'observed',evidence_ids:[evidence],topics}
    const target_id=publish(submit('Local '+name+' port was 4100.',input))
    const id=publish(submit('Local '+name+' port was 4200.',{...input,kind:'correction',target_id}))
    assert.ok(withQuery(b,p=>recall(p,{query:name})).wiki.some(x=>x.id===id))
    assert.equal(rules(),undefined)
  }
})

for (const role of ['user','assistant']) test(role+' correction preserves its origin at discovery and replay',t=>{
  const {b,task_id,evidence,publish,submit,rules}=setup(t)
  const target=publish(submit('Never use JSON for API responses.'))
  const claim='Always use JSON for API responses.'
  const {session_key}=storeSession(b,{project_id:b.project_id,session_id:'origin',host:'codex',start:0,
    cursor:{format:'jsonl',position:500,fingerprint:hash('first')},
    events:[{project_id:b.project_id,role,observed_at:timestamp,visibility:'public',
      body:role==='user'?claim:'Changed: '+claim}]})
  const input={ranges:[{session_key,first_seq:0,last_seq:0}],evidence_ids:[evidence],discover:true}
  const preview=derive(b,task_id,input)
  const basis=role==='user'?'user_statement':'observed'
  const [c]=preview.discovered
  assert.equal(c.kind,'correction')
  assert.equal(c.target_id,target)
  assert.equal(c.basis,basis)
  const saved=derive(b,task_id,input,preview.digest).discovered[0]
  assert.equal(withProject(b,p=>review(p,saved.proposal_id)).basis,basis)
  if(role==='user') assert.equal(derive(b,task_id,input).discovered[0].basis,basis)
  publish(saved.proposal_id)
  if(role==='user') assert.ok(rules().includes(claim))
  else assert.equal(rules(),undefined)
})

test('rediscovery cannot promote an existing observed correction to a user statement',t=>{
  const {b,task_id,evidence,publish,submit,rules}=setup(t)
  const target_id=publish(submit('Never use JSON for API responses.'))
  const claim='Always use JSON for API responses.'
  const {session_key}=storeSession(b,{project_id:b.project_id,session_id:'manual',host:'codex',start:0,
    cursor:{format:'jsonl',position:500,fingerprint:hash('first')},
    events:[{project_id:b.project_id,role:'user',observed_at:timestamp,visibility:'public',body:claim}]})
  const input={ranges:[{session_key,first_seq:0,last_seq:0}],evidence_ids:[evidence]}
  const manual={...input,candidate:{kind:'correction',claim,target_id}}
  const {proposal_id}=derive(b,task_id,manual,derive(b,task_id,manual).digest)
  const [replayed]=derive(b,task_id,{...input,discover:true}).discovered
  assert.equal(replayed.duplicate,proposal_id)
  assert.equal(replayed.basis,'observed')
  publish(proposal_id)
  assert.equal(rules(),undefined)
})

test('replacing a listed rule does not revive an older copy on the next connection',t=>{
  const {b,publish,submit,rules}=setup(t)
  const original='Always use tabs in generated fixtures.'
  const copy=publish(submit(original,{task_id:'early'}))
  const later=publish(submit(original.replace('tabs','ｔａｂｓ')))
  const separate='Always use tabs in handwritten fixtures.'
  publish(submit(separate))
  const correction=submit('Never use tabs in generated fixtures.',{kind:'correction',target_id:later})
  assert.ok(rules().includes(original))
  const replacement=publish(correction)
  assert.ok(!rules().includes(original))
  assert.ok(rules().includes(separate))
  assert.ok(rules().includes('Never use tabs in generated fixtures.'))
  assert.deepEqual(withQuery(b,p=>recall(p,{query:'tabs',task_id:'early'})).wiki.map(x=>x.id),[copy])
  publish(submit('Use spaces in generated fixtures.',{kind:'correction',target_id:replacement}))
  assert.ok(!rules().includes(original))
  publish(submit('Always  use tabs in generated fixtures.',{task_id:'restored'}))
  assert.ok(rules().includes(original))
})

test('an observed update does not retire a separately approved user rule',t=>{
  const {evidence,publish,submit,rules}=setup(t)
  const claim='Use local port 4100.'
  publish(submit(claim,{task_id:'earlier'}))
  const observed=publish(submit('Use local port ４１００.',{basis:'observed',evidence_ids:[evidence]}))
  publish(submit('Port changed to 4200.',{basis:'observed',kind:'correction',target_id:observed,evidence_ids:[evidence]}))
  assert.ok(rules().includes(claim))
})
