import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from 'node:fs'
import { decideIntervention, interventionInput, selectIntervention } from '../dist/domain/intervention.js'

const root = resolve('intervention-synthetic-root')
const binding = {root, project_id:'P'}
function evidence(id, observed, label, ...paths) {
  const check = {id, task_id:'T', project_id:'P', observed, label, watched:paths.map(path=>({path}))}
  return {id, kind:'evidence', review:'not_applicable', comparison:'matched', summary:label+' '+observed,
    project_id:'P', task_id:'T', checks:[check]}
}
const passed = evidence('E1','passed','fee','src/fee.js')
const failed = {...evidence('E2','failed','fee','src/fee.js'), comparison:'unknown'}
const other = evidence('E3','passed','stock','src/stock.js')
const rule = {id:'W1', kind:'wiki', review:'approved', comparison:'matched', summary:'private wiki body',
  project_id:'P', task_id:'T', checks:[...failed.checks,...evidence('E4','passed','rate','settings.json').checks]}
const all = [rule, passed, failed, other]
const decide = (input, candidates = all, selection = 'applied') =>
  decideIntervention(interventionInput.parse({query:'fee', task_id:'T', ...input}), binding, candidates, selection)
const ids = d => d.items.map(i => i.id)

test('each trigger shows only what is relevant to that moment', () => {
  assert.deepEqual(ids(decide({trigger:'explicit'})), ['W1','E1','E2'])
  assert.deepEqual(ids(decide({trigger:'explicit', limit:6})), ['W1','E1','E2','E3'])
  assert.deepEqual(ids(decide({trigger:'session_start'})), ['W1'])
  assert.deepEqual(ids(decide({trigger:'before_edit', path:'src/fee.js'})), ['W1','E1','E2'])
  assert.deepEqual(ids(decide({trigger:'before_edit', path:join(root,'settings.json')})), ['W1'])
  assert.deepEqual(ids(decide({trigger:'after_failure', failure:'fee'})), ['W1','E2'])
})

test('out of scope edits, unrelated failures and empty selections show nothing with a reason', () => {
  for (const [input, reason, candidates = all] of [
    [{trigger:'before_edit', path:'README.md'}, 'outside_watch_scope'],
    [{trigger:'before_edit', path:'../other-checkout/src/fee.js'}, 'outside_watch_scope'],
    [{trigger:'after_failure', failure:'lint'}, 'no_matching_failure'],
    [{trigger:'session_start'}, 'no_constraints', [passed, other]],
    [{trigger:'explicit'}, 'no_candidates', []]
  ]) {
    const d = decide(input, candidates)
    assert.equal(d.present, false)
    assert.equal(d.reason, reason)
    assert.deepEqual(d.items, [])
  }
  const other_task = {...rule, id:'W2', task_id:'U'}
  assert.deepEqual(ids(decide({trigger:'session_start'}, [other_task])), [])
})

test('an incomplete or conflicting current selection is never guessed around', () => {
  for (const selection of ['partial_search','conflict','incomplete_source']) {
    const d = decide({trigger:'explicit'}, all, selection)
    assert.equal(d.present, false)
    assert.equal(d.reason, 'selection_' + selection)
  }
})

test('the first showing is minimal and repeats are suppressed until the state changes', () => {
  const first = decide({trigger:'before_edit', path:'src/fee.js'})
  assert.equal(first.reason, 'minimal')
  for (const item of first.items) {
    assert.deepEqual(Object.keys(item).sort(), item.kind==='wiki' ? ['comparison','id','kind','source_ids'] : ['comparison','constraint','id','kind'])
    assert.equal(item.detail, undefined)
  }
  const shown = first.items.map(({id, comparison}) => ({id, comparison}))
  const again = decide({trigger:'before_edit', path:'src/fee.js', shown})
  assert.equal(again.present, false)
  assert.equal(again.reason, 'already_shown')
  const changed = decide({trigger:'before_edit', path:'src/fee.js', shown},
    [{...rule, comparison:'changed'}, passed, failed])
  assert.deepEqual(ids(changed), ['W1'])
})

test('details are referenced only on a repeated failure or an explicit request', () => {
  const once = decide({trigger:'after_failure', failure:'fee'})
  assert.equal(once.items.every(i => !i.detail), true)
  const twice = decide({trigger:'after_failure', failure:'fee', repeated:1})
  assert.equal(twice.reason, 'detail')
  assert.deepEqual(twice.items[0].source_ids,['E2'])
  assert.deepEqual(twice.items.map(i => i.detail), [{tool:'memory_read', ids:['W1']}, {tool:'memory_episode_v1', record_ids:['E2']}])
  const asked = decide({trigger:'explicit', detail:true})
  assert.equal(asked.items.every(i => i.detail), true)
})

test('a repeated failure or a detail request still references items already shown', () => {
  const first = decide({trigger:'after_failure', failure:'fee'})
  const shown = first.items.map(({id, comparison}) => ({id, comparison}))
  assert.equal(decide({trigger:'after_failure', failure:'fee', shown}).reason, 'already_shown')
  for (const extra of [{repeated:1}, {detail:true}]) {
    const again = decide({trigger:'after_failure', failure:'fee', shown, ...extra})
    assert.equal(again.reason, 'detail')
    assert.deepEqual(ids(again), ids(first))
    assert.ok(again.items.every(i => i.detail))
  }
})

test('a long summary is omitted rather than cut and the limit reports the rest', () => {
  const long = evidence('L','passed','가'.repeat(154))
  const d = decide({trigger:'explicit', limit:1}, [long, passed])
  assert.equal(d.items[0].constraint, undefined)
  assert.equal(d.omitted, 1)
  assert.equal(decide({trigger:'explicit'}, [evidence('L','passed','가'.repeat(153))]).items[0].constraint.length, 160)
})

test('a separated past observation is shown only as an id with its changed state', () => {
  const past = {...passed, id:'E1', kind:'evidence', review:'withheld', comparison:'changed', summary:'', task_id:'T',
    withheld:true}
  const edit = decide({trigger:'before_edit', path:'src/fee.js'}, [past])
  assert.deepEqual(edit.items, [{id:'E1', kind:'evidence', comparison:'changed', withheld:true}])
  assert.equal(decide({trigger:'session_start'}, [{...past, kind:'wiki'}]).present, false)
  assert.equal(decide({trigger:'after_failure', failure:'fee'}, [past]).present, false)
})

test('input combinations are validated', () => {
  for (const bad of [
    {trigger:'before_edit'}, {trigger:'after_failure'}, {trigger:'after_failure',failure:'fee'}, {trigger:'explicit', path:'a'},
    {trigger:'session_start', failure:'x'}, {trigger:'explicit', repeated:1}, {trigger:'later'},
    {trigger:'explicit', limit:7}, {trigger:'explicit', extra:true}
  ]) assert.equal(interventionInput.safeParse({query:'q', ...bad}).success, false, JSON.stringify(bad))
  assert.equal(interventionInput.safeParse({query:'q', trigger:'explicit'}).success, true)
})

test('failure must belong to the same direct check, task and project', () => {
  const input = {trigger:'after_failure', failure:'fee', query:'fee', task_id:'T'}
  const source = failed.checks[0]
  for (const c of [
    {...rule, checks:passed.checks},
    {...rule, checks:[...passed.checks,{...source,label:'lint'}]},
    {...rule, checks:[...passed.checks,{...source,task_id:'U'}]},
    {...rule, checks:[{...source,project_id:'X'}]},
    {...rule, task_id:undefined}, {...rule, project_id:'X'}, {...failed,task_id:'U'},
    {...failed, checks:[]}, {...failed, checks:passed.checks}
  ]) assert.equal(decide(input,[c]).reason,'no_matching_failure')
  assert.equal(selectIntervention({...input,task_id:undefined},'P',undefined,all,'applied').present,false)
  assert.deepEqual(ids(decide(input,[{...rule,checks:passed.checks},failed])),['E2'])
})

test('automatically upgrade once per state, honor explicit requests even after an upgrade', () => {
  const failure = {trigger:'after_failure',failure:'fee'}
  const state = d => d.items.map(({id,comparison,detail})=>({id,comparison,detail:!!detail}))
  const minimal = state(decide(failure))
  const second = decide({...failure,repeated:1,shown:minimal})
  const shown = [...state(second),...minimal]
  assert.equal(decide({...failure,repeated:2,shown}).reason,'already_shown')
  assert.deepEqual(decide({...failure,detail:true,shown}),second)
  assert.deepEqual(ids(decide({...failure,repeated:3,shown},[{...rule,comparison:'changed'},failed])),['W1'])
  assert.deepEqual(ids(decide({...failure,repeated:1,shown:shown.slice(1)})),['W1'])
  assert.deepEqual(ids(decide({...failure,shown:[...shown,{id:'W1',comparison:'changed'}]})),['W1'])
})

test('withdrawn and replaced rules, withheld content and untrusted strings cannot leak', () => {
  const hidden = {...rule,review:'withheld',comparison:'changed',withheld:true}
  const candidates = ['superseded','revoked','unreviewed'].map(review=>({...rule,review}))
  const input = {trigger:'explicit',detail:true,limit:6}
  assert.equal(decide(input,candidates).reason,'no_candidates')
  assert.deepEqual(decide(input,[hidden]).items,[{id:'W1',kind:'wiki',comparison:'changed',withheld:true}])
  for (const c of [rule, {...passed,summary:'session body'}, evidence('L','failed','src/private.js'),
      evidence('L','failed','private.js','private.js'), evidence('L','failed','fee\nsession')]) {
    const d = decide(input,[{...c,body:'session',proposal:'private'}])
    assert.equal(d.items[0].constraint,undefined)
    assert.doesNotMatch(JSON.stringify(d),/session|private|body|proposal/)
  }
})

test('item and byte budgets count only eligible unseen items and preserve whole entries', () => {
  const limited = decide({trigger:'explicit',limit:1,shown:[{id:'W1',comparison:'matched'}]},all)
  assert.equal(limited.reason,'item_limit')
  assert.equal(limited.omitted,2)
  const many = Array.from({length:6},(_,i)=>evidence(String(i),'failed','😀'.repeat(153)))
  const d = decide({trigger:'explicit',detail:true,limit:6},many)
  assert.equal(d.reason,'byte_limit')
  assert.ok(Buffer.byteLength(JSON.stringify(d))<=4096)
  assert.ok(d.items.length>0 && d.omitted>0)
  assert.equal(d.omitted,6-d.items.length)
  assert.deepEqual(d.items.map(i=>i.constraint),many.slice(0,d.items.length).map(c=>c.summary))
})

test('same-named sibling checkout, traversal and linked ancestors do not inherit watches', t => {
  const dir = mkdtempSync(resolve('intervention-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const root = join(dir,'one','checkout'), sibling = join(dir,'two','checkout')
  mkdirSync(root,{recursive:true})
  mkdirSync(join(sibling,'src'),{recursive:true})
  writeFileSync(join(sibling,'src','fee.js'),'')
  symlinkSync(join(sibling,'src'),join(root,'src'),'junction')
  for (const path of ['src/fee.js',join(sibling,'src','fee.js'),'../checkout/settings.json',
      'src/../settings.json',join(dir,'one','checkout-copy','settings.json')]) {
    const d = decideIntervention({trigger:'before_edit',query:'fee',path},{...binding,root},all,'applied')
    assert.equal(d.reason,'outside_watch_scope')
    assert.equal(JSON.stringify(d).includes(path),false)
  }
})
