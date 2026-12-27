import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { base, hash } from '../dist/domain/records.js'
import { propose, approve, review } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { recall, recallCurrent, read } from '../dist/retrieval/query.js'

const query = {query:'캐시',limit:6}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'current-'))
  const before = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = join(dir,'home')
  t.after(()=>{
    if (before===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = before
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  const root = join(dir,'repo')
  mkdirSync(root)
  const binding = bind(root)
  const write = value=>writeFileSync(join(root,'module.js'),value)
  write('after')
  function check(label,version='before',observed='passed',task='T') {
    const row = base(binding.project_id,task,label)
    withProject(binding,p=>p.save({...row,kind:'evidence',source:'check',label,observed,
      observed_at:row.recorded_at,exit_code:observed==='passed'?0:1,refs:[],
      watched:version ? [{path:'module.js',sha256:hash(version)}] : []}))
    return row.id
  }
  function decide(claim,evidence_ids,options={}) {
    const {proposal_id} = withProject(binding,p=>propose(p,{task_id:'T',request_id:claim,
      kind:'decision',basis:'observed',claim,evidence_ids,...options}))
    const {digest} = withProject(binding,p=>review(p,proposal_id))
    const {wiki_id} = withProject(binding,p=>approve(p,proposal_id,digest))
    return {wiki_id,proposal_id}
  }
  return {binding,check,decide,write,run:fn=>withQuery(binding,fn)}
}

test('current separates changed observations and retains user decisions with and without basis metadata',t=>{
  const {check,decide,write,run} = fixture(t)
  const id = check('캐시 검사값')
  const legacy = decide('캐시 과거값',[id])
  const recent = decide('캐시 두번째값',[id],{topics:['캐시']})
  decide('캐시 유지',[id],{basis:'user_statement'})
  decide('캐시 정책',[id],{basis:'user_statement',topics:['캐시']})
  decide('캐시 별도 규칙',[],{basis:'user_statement'})
  const before = run(p=>recall(p,query))
  assert.equal(before.wiki.length,5)
  assert.equal(run(p=>p.lookup(legacy.wiki_id).record.basis),undefined)
  const result = run(p=>recallCurrent(p,query))
  assert.equal(result.selection,'applied')
  assert.deepEqual(result.wiki,before.wiki.filter(row=>![legacy.wiki_id,recent.wiki_id].includes(row.id)))
  assert.deepEqual(result.evidence,[])
  assert.deepEqual(result.withheld,[
    ...before.wiki.filter(row=>[legacy.wiki_id,recent.wiki_id].includes(row.id))
      .map(row=>({id:row.id,kind:'wiki',reason:'changed_observation'})),
    {id,kind:'evidence',reason:'changed_check'}])
  for (const secret of [legacy.proposal_id,recent.proposal_id,'과거값','두번째값','검사값'])
    assert.ok(!JSON.stringify(result).includes(secret))
  assert.deepEqual(run(p=>recall(p,query)),before)
  assert.equal(run(p=>read(p,{ids:[legacy.wiki_id]})).records[0].excerpt,'캐시 과거값')
  write('before')
  assert.deepEqual(run(p=>recallCurrent(p,query)),{...run(p=>recall(p,query)),selection:'applied',withheld:[]})
})

test('each linked comparison matters even outside the evidence search page',t=>{
  const {check,decide,run} = fixture(t)
  const failed = check('캐시 실패','before','failed')
  const changed = check('별도')
  const matched = check('캐시 일치','after')
  const unknown = check('캐시 불명',null)
  const other = check('다른 작업','before','passed','B')
  for (const [i,id] of [failed,matched,unknown,other].entries()) decide('캐시 혼합 '+i,[changed,id])
  decide('캐시 교훈',[failed,changed],{kind:'lesson'})
  const all = decide('캐시 모두 변경',[changed,check('별도 추가')])
  const before = run(p=>recall(p,query))
  assert.equal(before.wiki.length,6)
  assert.ok(before.wiki.every(row=>row.comparison==='changed'))
  const result = run(p=>recallCurrent(p,query))
  assert.deepEqual(result.wiki,before.wiki.filter(r=>r.id!==all.wiki_id))
  assert.deepEqual(result.evidence,before.evidence)
  assert.deepEqual(result.withheld,[{id:all.wiki_id,kind:'wiki',reason:'changed_observation'}])
})

test('a correction stays visible and a timed out Relay check never counts as changed success',t=>{
  const {binding,check,decide,run} = fixture(t)
  const id = check('캐시 변경')
  const old = decide('캐시 과거',[id])
  const correction = decide('캐시 정정',[id],{kind:'correction',target_id:old.wiki_id})
  const row = base(binding.project_id,'T','캐시 시간 초과')
  withProject(binding,p=>p.save({...row,kind:'evidence',source:'relay',label:'timeout',
    observed_at:row.recorded_at,observed:'timed_out',run_id:'run',event_id:'event',
    attempt_id:'attempt',slice_id:'slice',phase:'slice',command_index:0,passed:false,
    exit_code:null,timed_out:true,process_settled:true,refs:[]}))
  const result = run(p=>recallCurrent(p,query))
  assert.deepEqual(result.wiki.map(r=>r.id),[correction.wiki_id])
  assert.deepEqual(result.evidence.map(r=>r.observed),['timed_out'])
  assert.deepEqual(result.withheld.map(r=>r.id),[id])
})

test('projection uses the original comparison when a file changes during proposal lookup',t=>{
  const {check,decide,write,run} = fixture(t)
  const id = check('캐시 검사')
  const {wiki_id,proposal_id} = decide('캐시 결정',[id])
  const result = run(p=>recallCurrent({...p,lookup(key){
    if (key===proposal_id) write('before')
    return p.lookup(key)
  }},query))
  assert.deepEqual(result.withheld.map(r=>r.id),[wiki_id,id])
  assert.deepEqual(run(p=>recallCurrent(p,query)).withheld,[])
})

test('same limit and filters without backfill, bounded lookups and unchanged input contract',t=>{
  const {check,decide,run} = fixture(t)
  const id = check('캐시')
  check('캐시 기타','after')
  decide('캐시',[id])
  decide('캐시 정책',[],{basis:'user_statement'})
  run(p=>{
    const input = {...query,limit:1,task_id:'T'}
    let count = 0
    const view = {...p,lookup(key){ count++; return p.lookup(key) }}
    const original = recall(view,input)
    const normal = count
    count = 0
    const current = recallCurrent(view,input)
    assert.deepEqual(current.wiki,[])
    assert.deepEqual(current.evidence,[])
    assert.deepEqual(current.withheld.map(r=>r.id),[original.wiki[0].id,id])
    assert.ok(count-normal<=2*original.wiki.length+original.evidence.length+original.wiki[0].source_ids.length)
    assert.throws(()=>recallCurrent(p,{...input,include_superseded:true}),/INVALID_INPUT/)
    assert.throws(()=>recall(p,{...input,current:true}),/INVALID_INPUT/)
    assert.deepEqual(recallCurrent(p,{...input,run_id:'absent'}).withheld,[])
  })
})

test('missing, conflicting or mislinked provenance and partial searches suspend selection without leaking notes',t=>{
  const {check,decide,run} = fixture(t)
  const id = check('캐시 검사')
  const {proposal_id,wiki_id} = decide('캐시 결정',[id])
  run(p=>{
    const original = recall(p,query)
    const note = p.lookup(proposal_id)
    const wiki = p.lookup(wiki_id)
    const replace = (key,entry)=>({...p,lookup:k=>k===key?entry:p.lookup(k)})
    const change = (entry,fields)=>({...entry,record:{...entry.record,...fields}})
    for (const bad of [undefined,{...note,digest:hash('different')},wiki,
      ...[{id},{task_id:'B'},{project_id:id},{claim:'private'},{category:'lesson'},{refs:[]},
        {refs:[{...note.record.refs[0],expected_digest:hash('different')}]}].map(v=>change(note,v))]) {
      assert.deepEqual(recallCurrent(replace(proposal_id,bad),query),
        {...original,selection:'incomplete_source',withheld:[]})
    }
    const link = wiki.record.refs[0]
    for (const fields of [{basis:'user_statement'},{refs:[...wiki.record.refs,link]},
      {refs:[{...link,expected_digest:undefined},wiki.record.refs[1]]}]) {
      const view = replace(wiki_id,change(wiki,fields))
      assert.deepEqual(recallCurrent(view,query),{...original,selection:'incomplete_source',withheld:[]})
    }
    for (const [entry,selection] of [[undefined,'incomplete_source'],[{...p.lookup(id),digest:hash('bad')},'conflict']]) {
      const view = replace(id,entry)
      const input = {query:'결정'}
      assert.deepEqual(recallCurrent(view,input),{...recall(view,input),selection,withheld:[]})
    }
    const partial = {...p,db:{prepare(sql){
      return {all(...args){
        if (args.includes('evidence')) throw Object.assign(new Error(),{code:'ERR_SQLITE_ERROR'})
        return p.db.prepare(sql).all(...args)
      }}
    }}}
    assert.deepEqual(recallCurrent(partial,query),{...recall(partial,query),selection:'partial_search',withheld:[]})
  })
})
