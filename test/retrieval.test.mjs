import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { base } from '../dist/domain/records.js'
import { close, handoff, resume } from '../dist/domain/handoffs.js'
import { propose, approve, review } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { recall, read } from '../dist/retrieval/query.js'

function project(t) {
  const dir = mkdtempSync(resolve('p1-'))
  const before = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = dir
  t.after(() => {
    if (before === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = before
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  return bind(dir)
}

test('read prioritizes explicit ids, limits session neighbors and counts Unicode code points', t => {
  const binding = project(t)
  const ids = []
  for (let i=0;i<17;i++) {
    const e = base(binding.project_id,'T1','캐시 기록 ' + i)
    e.recorded_at = new Date(i).toISOString()
    const record = {...e,kind:'evidence',source:'check',observed:'passed',observed_at:e.recorded_at,
      exit_code:0,label:'캐시',watched:[],session_id:i===1?'other':'session',refs:[]}
    withProject(binding,p=>p.save(record))
    ids.push(e.id)
  }
  withProject(binding,p=>{
    const order = [ids[3],ids[8],ids[13]]
    const result = read(p,{ids:order,window:2})
    assert.equal(result.records.length,12)
    assert.equal(result.truncated,true)
    assert.deepEqual(result.records.slice(0,3).map(r=>r.id),order)
    assert.ok(!result.records.some(r=>r.id===ids[1]))
    assert.equal(recall(p,{query:'캐',limit:6}).evidence.length,6)
    assert.equal(recall(p,{query:'캐시'}).evidence.length,3)
    assert.equal(recall(p,{query:'캐시',run_id:'absent'}).evidence.length,0)
    assert.deepEqual(recall(p,{query:'캐시'}).evidence.map(r=>r.id),ids.slice(-3).reverse())
    const progress = '🌕'.repeat(1600)
    const {handoff_id} = handoff(p,{task_id:'T1',request_id:'unicode',progress,
      next_action:'검사',evidence_ids:[]})
    const excerpt = read(p,{ids:[handoff_id],window:2})
    assert.equal(excerpt.records.length,1)
    assert.equal(excerpt.records[0].excerpt,progress)
    assert.equal(excerpt.records[0].truncated,true)
  })
})

test('hypothesis cannot be approved, confirmed preference can', t => {
  const binding = project(t)
  const proposal = {task_id:'T1',kind:'preference',claim:'한국어 결과',evidence_ids:[]}
  const pending = withProject(binding,p=>propose(p,{...proposal,request_id:'a',basis:'hypothesis'}))
  assert.ok(pending.missing.length)
  const draft = withProject(binding,p=>review(p,pending.proposal_id))
  assert.throws(()=>withProject(binding,p=>approve(p,pending.proposal_id,draft.digest)),/CONFLICT/)
  const confirmed = withProject(binding,p=>propose(p,{...proposal,request_id:'b',basis:'user_statement'}))
  const {digest,related} = withProject(binding,p=>review(p,confirmed.proposal_id))
  assert.equal(related[0].id,pending.proposal_id)
  withProject(binding,p=>approve(p,confirmed.proposal_id,digest))
  const result = withProject(binding,p=>recall(p,{query:'한국어'}))
  assert.equal(result.wiki.length,1)
  assert.equal(result.wiki[0].comparison,'not_applicable')
  assert.deepEqual(result.evidence,[])
  assert.deepEqual(result.missing_source_ids,[])
})

test('a historical decision to resume, an independent check and an open plan stay distinct',t=>{
  const binding=project(t)
  const task_id='T1'
  const check=base(binding.project_id,task_id,'모델 형식 검사')
  withProject(binding,p=>p.save({...check,kind:'evidence',source:'check',observed:'passed',
    observed_at:check.recorded_at,exit_code:0,label:'모델 형식 검사',watched:[],refs:[]}))
  const {proposal_id}=withProject(binding,p=>propose(p,{task_id,request_id:'choice',kind:'decision',
    claim:'청솔 모델로 재개',basis:'user_statement',evidence_ids:[]}))
  const {digest}=withProject(binding,p=>review(p,proposal_id))
  const {wiki_id}=withProject(binding,p=>approve(p,proposal_id,digest))
  const {handoff_id}=withProject(binding,p=>handoff(p,{task_id,request_id:'plan',
    progress:'선택 완료',next_action:'업데이트 후 재확인',evidence_ids:[]}))
  withProject(binding,p=>{
    const result=recall(p,{query:'모델'})
    assert.equal(result.coverage,'both_searched')
    assert.deepEqual(result.wiki[0].source_ids,[])
    const ids=[...result.wiki,...result.evidence].map(row=>row.id)
    assert.deepEqual(ids,[wiki_id,check.id])
    assert.deepEqual(read(p,{ids}).records.map(row=>row.id),ids)
    assert.equal(resume(p,{}).handoffs[0].next_action,'업데이트 후 재확인')
  })
  withProject(binding,p=>close(p,task_id,handoff_id))
  withProject(binding,p=>{
    assert.deepEqual(resume(p,{}).handoffs,[])
    assert.equal(recall(p,{query:'재개'}).wiki[0].id,wiki_id)
  })
})
