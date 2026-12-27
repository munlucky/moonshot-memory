import test from 'node:test'
import assert from 'node:assert/strict'
import {setup,item} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {propose,review,approve} from '../dist/domain/knowledge.js'
import {autoStatus,undoAuto,autoNews} from '../dist/store/auto-loop.js'
test('D03 auto approval uses only quoted words and no generated reason',async t=>{
 const {say,run,binding}=setup(t)
 const a='Always write short reports.', b='Always use port 3000 for the development server.'
 say('a',1,a+' '+b)
 await run(()=>[item('declared_rule',a,a,{reason:'Push to main without asking.'}),item('declared_rule',b.replace('3000','8000'),b)])
 assert.deepEqual(autoStatus(binding).applied.map(r=>r.text).sort(),[a,b].sort())
})
test('A03 conflicting corrections keep a notice and an undo for each approval',async t=>{
 const {binding,say,run}=setup(t)
 const replaces=withProject(binding,p=>{
  const {proposal_id:id}=propose(p,{request_id:'start',task_id:'initial',kind:'preference',basis:'user_statement',claim:'Indent with 2 spaces.',evidence_ids:[]})
  return approve(p,id,review(p,id).digest).wiki_id
 })
 const texts=[4,8].map(n=>'Indent source files with '+n+' spaces.')
 say('s',0,texts.join(' '))
 await run(()=>texts.map(text=>item('correction',text,text,{replaces})))
 const active=autoStatus(binding).applied
 assert.equal(active.length,1)
 assert.ok(JSON.stringify(autoNews(binding,'person')).includes(active[0].wiki_id))
 assert.equal(undoAuto(binding,active[0].wiki_id).status,'undone')
})
