import assert from 'node:assert/strict'
import test from 'node:test'
import { setup,item } from './auto-setup.mjs'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { prepare } from '../dist/adapters/git/packet.js'
import { propose,approve,review } from '../dist/domain/knowledge.js'
import { inputDigest } from '../dist/domain/records.js'
import { recall } from '../dist/retrieval/query.js'
import { currentRules } from '../dist/retrieval/standing-rules.js'
import { deleteSession,sessionStatus,showSession } from '../dist/store/sessions.js'
import { saveCards,loadCards,cardBlock } from '../dist/store/work-card.js'
import { verifyAndApplyExtracted } from '../dist/store/session-extract-bridge.js'

for (const mode of ['auto','manual','legacy']) test('D10 '+mode+' extraction keeps local provenance across deletion',async t=>{
  const {say,run,binding}=setup(t)
  const claim='Always write concise summaries for internal drafts.'
  say('s',1,claim)
  const session_id=sessionStatus(binding).sessions[0].session_key
  const at=showSession(binding,session_id).events[0].observed_at
  const candidate=item('declared_rule',claim,claim)
  if(mode==='auto') await run(()=>[candidate])
  else {
    const task_id='session-extract'
    const request_id='ext-'+inputDigest('extract-propose',[task_id,candidate.type,claim,{session_id,seq:0,at}]).slice(0,24)
    const id=mode==='legacy'?withProject(binding,p=>propose(p,{task_id,request_id,kind:'preference',basis:'user_statement',
      claim,evidence_ids:[],event:{host:'claude',session_id,event_id:'seq-0'}}).proposal_id):
      verifyAndApplyExtracted(binding,[candidate],{apply:true}).proposals[0].proposal_id
    withProject(binding,p=>approve(p,id,review(p,id).digest))
  }
  const {id}=withProject(binding,p=>currentRules(p).rules[0])
  const card={session_key:session_id,host:'claude',events:1,at,goal:claim,done:[],next:[],dead_ends:[],decided:[]}
  saveCards(binding,{cards:[card],made:[],read:[]})
  const plan=deleteSession(binding,session_id)
  assert.deepEqual(plan.affected.map(x=>x.kind).sort(),['card','note','wiki'])
  assert.equal(plan.incoming[0].first_seq,0)
  const verify=()=>withProject(binding,p=>{
    const r=p.lookup(id).record
    assert.equal(p.review(r),'approved')
    assert.equal(r.verified[0].by,mode==='auto'?'moonmem-auto':'user')
    assert.throws(()=>prepare(p,[id]),{code:'UNSAFE_CONTENT'})
  })
  verify()
  deleteSession(binding,session_id,plan.digest)
  verify()
  assert.equal(loadCards(binding).cards.length,0)
  assert.equal(await cardBlock(binding,binding.root,2000),'')
  assert.ok(withQuery(binding,p=>recall(p,{query:'summaries'})).missing_source_ids.includes(session_id))
})

test('D10 a manually authored decision remains exportable',t=>{
  const {binding}=setup(t)
  withProject(binding,p=>{
    const {proposal_id:id}=propose(p,{request_id:'manual',task_id:'ordinary',kind:'decision',
      basis:'user_statement',claim:'Write a short summary.',evidence_ids:[]})
    const wiki=approve(p,id,review(p,id).digest).wiki_id
    assert.equal(prepare(p,[wiki]).records[0].body,'Write a short summary.')
  })
})

test('D10 one proposal can quote more than one local conversation',async t=>{
  const {binding,say,run}=setup(t)
  const first='Always use port 3000 for the development server.'
  const last='Always keep the preview on localhost.'
  say('older',2,first)
  const older=sessionStatus(binding).sessions[0].session_key
  say('newer',1,last)
  await run(()=>[{...item('declared_rule',first+' '+last,first),evidence_quotes:[first,last]}])
  const plans=sessionStatus(binding).sessions.map(s=>deleteSession(binding,s.session_key))
  for(const plan of plans) assert.deepEqual(plan.affected.map(r=>r.kind).sort(),['note','wiki'])
  deleteSession(binding,older,plans.find(p=>p.session_key===older).digest)
  assert.ok(withQuery(binding,p=>recall(p,{query:'localhost'})).missing_source_ids.includes(older))
})
