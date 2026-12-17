import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, entry } from './fixtures/project.mjs'

test('fresh CLI processes preserve rules and restore observations across dependency changes and reindex',t=>{
  const {root,run,env,data} = fixture(t)
  env.HOME = env.USERPROFILE = env.MOONSHOT_MEMORY_HOME
  delete env.MOONSHOT_MEMORY_BINDING
  delete env.MOONSHOT_MEMORY_STRICT_RECALL
  const ordinary = input=>run(['recall'],input)
  // The shared fixture validates ordinary replies against MCP v1. Only this CLI
  // projection has the two extra fields, so compare its entire shape separately.
  function current(input) {
    const r = spawnSync(process.execPath,[entry,'recall','--current'],{
      cwd:root,env,encoding:'utf8',input:JSON.stringify(input),timeout:12000})
    assert.equal(r.status,0,String(r.error ?? r.stderr+r.stdout))
    return JSON.parse(r.stdout)
  }
  const source = value=>writeFileSync(join(root,'rate.cjs'),'module.exports = '+value)
  const execute = code=>{
    const r = spawnSync(process.execPath,['main.cjs'],{cwd:root,env,timeout:10000})
    assert.equal(r.status,code)
  }
  writeFileSync(join(root,'main.cjs'),"const rate = require('./rate.cjs'); process.exit(rate === 17 ? 0 : 7)")
  source(17)
  execute(0)
  const watch = ['--watch','main.cjs','--watch-imports']
  function check(label,flags,command,exit=0,task='T') {
    const result = run(['check','--task',task,'--label',label,...flags,'--',process.execPath,...command],undefined,exit)
    assert.equal(result.observed,exit?'failed':'passed')
    if (flags===watch) assert.deepEqual(result.watch_imports.stored,['main.cjs','rate.cjs'])
    return result.evidence_id
  }
  const passed = check('cache probe17',watch,['main.cjs'])
  const failed = check('cache failure',watch,['-e','process.exit(9)'],9)
  const unknown = check('cache untracked',[],['main.cjs'])
  const matched = check('cache entry',['--watch','main.cjs'],['--check','main.cjs'])
  const other = check('foreign probe',watch,['main.cjs'],0,'B')

  const proposals = []
  function approve(claim,evidence_ids,basis='observed',legacy=false) {
    const {proposal_id} = run(['propose'],{task_id:'T',request_id:'p'+proposals.length,claim,
      kind:'decision',basis,evidence_ids,...(!legacy && {topics:['rates']})})
    proposals.push(proposal_id)
    const {digest,missing} = run(['review',proposal_id])
    assert.deepEqual(missing,[])
    const {wiki_id} = run(['approve',proposal_id,'--digest',digest])
    const header = JSON.parse(readFileSync(join(data,'wiki',wiki_id+'.md'),'utf8').split('\n')[1])
    assert.equal(header.basis,legacy?undefined:basis)
    return wiki_id
  }
  const old = approve('cache legacy17',[passed],'observed',true)
  const modern = approve('cache observed17',[passed])
  const rules = [
    approve('cache keep logs',[passed],'user_statement',true),
    approve('cache retain units',[passed],'user_statement'),
    approve('cache use Korean',[],'user_statement')
  ]
  const mixed = approve('cache mixed',[passed,matched])
  const cross = approve('external dependency',[other])
  const pending = run(['propose'],{task_id:'T',request_id:'draft',claim:'cache unpublished',
    kind:'decision',basis:'observed',evidence_ids:[passed]})
  proposals.push(pending.proposal_id)
  const snapshot = ()=>['wiki','notes','evidence'].flatMap(folder=>
    readdirSync(join(data,folder)).sort().map(name=>[name,readFileSync(join(data,folder,name),'utf8')]))
  const original = snapshot()
  const input = {query:'cache',task_id:'T',limit:6}
  const initial = ordinary(input)
  assert.equal(initial.coverage,'both_searched')
  assert.deepEqual(initial.conflicts,[])
  assert.deepEqual(initial.missing_source_ids,[])
  const ids = rows=>rows.map(r=>r.id).sort()
  assert.deepEqual(ids(initial.wiki),[old,modern,...rules,mixed].sort())
  assert.deepEqual(ids(initial.evidence),[passed,failed,unknown,matched].sort())
  const unchanged = body=>({...body,selection:'applied',withheld:[]})
  assert.deepEqual(current(input),unchanged(initial))
  source(23)
  execute(7)
  const baseline = ordinary(input)
  const rows = [...baseline.wiki,...baseline.evidence]
  const row = id=>rows.find(r=>r.id===id)
  for (const id of [old,modern,rules[0],rules[1],mixed,passed,failed])
    assert.equal(row(id).comparison,'changed')
  assert.equal(row(rules[2]).comparison,'not_applicable')
  assert.equal(row(unknown).comparison,'unknown')
  assert.equal(row(matched).comparison,'matched')
  assert.equal(row(failed).observed,'failed')
  const hidden = [old,modern,passed]
  function verify() {
    assert.deepEqual(ordinary(input),baseline)
    const view = current(input)
    const keep = r=>!hidden.includes(r.id)
    assert.deepEqual(view,{...baseline,selection:'applied',wiki:baseline.wiki.filter(keep),
      evidence:baseline.evidence.filter(keep),withheld:rows.filter(r=>!keep(r)).map(({id,kind})=>({
        id,kind,reason:kind==='wiki'?'changed_observation':'changed_check'}))})
    for (const id of rules) assert.ok(view.wiki.some(r=>r.id===id))
    for (const text of [...hidden.map(id=>row(id).summary),'legacy17','observed17','probe17','unpublished',...proposals])
      assert.ok(!JSON.stringify(view).includes(text))
    const detail = run(['read'],{ids:hidden})
    assert.deepEqual(detail.unavailable_ids,[])
    assert.deepEqual(detail.records.map(r=>[r.id,r.excerpt,r.comparison]),
      hidden.map(id=>[id,row(id).summary,'changed']))
    assert.deepEqual(ordinary(input),baseline)
    const external = {query:'external',task_id:'T'}
    const foreign = ordinary(external)
    assert.deepEqual(ids(foreign.wiki),[cross])
    assert.equal(foreign.wiki[0].comparison,'changed')
    assert.deepEqual(current(external),unchanged(foreign))
    const page = {...input,query:'cache legacy17',limit:1}
    const one = ordinary(page)
    assert.deepEqual(ids(one.wiki),[old])
    const limited = current(page)
    assert.deepEqual(limited.wiki,[])
    assert.ok(limited.withheld.some(r=>r.id===old))
    assert.deepEqual(snapshot(),original)
  }
  verify()
  run(['reindex'])
  verify()
  source(17)
  execute(0)
  assert.deepEqual(ordinary(input),initial)
  assert.deepEqual(current(input),unchanged(initial))
  assert.deepEqual(snapshot(),original)
  t.diagnostic('2 passes: 6 rules retained, 6 summaries withheld and recovered, 2 limited pages, 2 cross-task decisions retained')
})
