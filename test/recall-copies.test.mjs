import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture } from './fixtures/session-adapters.mjs'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { propose, approve, review } from '../dist/domain/knowledge.js'
import { recall, recallCurrent } from '../dist/retrieval/query.js'

test('multiple stale copies on one page resolve to a single current instruction',t=>{
  const {binding}=fixture(t)
  function publish(task_id,claim,target_id) {
    return withProject(binding,p=>{
      const note=propose(p,{request_id:task_id,task_id,claim,target_id,
        kind:target_id?'correction':'decision',basis:'user_statement',evidence_ids:[]})
      return approve(p,note.proposal_id,review(p,note.proposal_id).digest).wiki_id
    })
  }
  const old='Use lavender for dashboard headers.'
  const a=publish('first',old)
  const b=publish('second',old)
  const target=publish('third',old)
  const other=publish('aside','Use lavender for invoices.')
  const now=publish('change','Use teal for dashboard headers.',target)
  const query=(extra={})=>withQuery(binding,p=>recall(p,{query:'lavender',limit:6,...extra}))
  const ids=result=>result.wiki.map(x=>x.id)
  const page=query()
  assert.equal(page.wiki.length,2)
  assert.deepEqual(new Set(ids(page)),new Set([other,now]))
  assert.deepEqual(new Set(page.conflicts),new Set([a,b].map(id=>
    id+' 문안은 정정되어 현재 규칙 '+now+'(으)로 바꿔 보여 줍니다.')))
  assert.deepEqual(ids(query({task_id:'first'})),[a])
  assert.deepEqual(ids(query({task_id:'second'})),[b])
  assert.deepEqual(new Set(ids(query({include_superseded:true}))),new Set([a,b,target,other]))
  assert.deepEqual(new Set(ids(query({query:'dashboard'}))),new Set([a,b,now]))

  // The selected view follows the same corrections and says why it was not narrowed.
  const selected=(extra={},mode)=>withQuery(binding,p=>recallCurrent(p,{query:'lavender',limit:6,...extra},undefined,mode))
  for (const input of [{},{query:'dashboard'}]) {
    const plain=query(input),view=selected(input)
    assert.deepEqual([ids(view),view.conflicts,view.selection],[ids(plain),plain.conflicts,'conflict'])
  }
  assert.deepEqual(ids(selected({},'korean')),ids(page))
  // A task scope and an exact string still report what was recorded there.
  const scoped=selected({task_id:'first'}),exact=selected({},'literal')
  assert.deepEqual([ids(scoped),scoped.conflicts,scoped.selection],[[a],[],'applied'])
  assert.deepEqual([new Set(ids(exact)),exact.conflicts,exact.selection],[new Set([a,b,other]),[],'applied'])
  const clear=selected({query:'invoices'})
  assert.deepEqual([ids(clear),clear.conflicts,clear.selection],[[other],[],'applied'])
})
