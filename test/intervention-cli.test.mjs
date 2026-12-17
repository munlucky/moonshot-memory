import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync, mkdirSync, renameSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixtures/project.mjs'

test('moonmem context answers each trigger read-only from one recall --current request', t => {
  const {root, run, data} = fixture(t)
  writeFileSync(join(root,'fee.cjs'), "process.exit(require('./settings.json').rate === 0.2 ? 0 : 3)")
  writeFileSync(join(root,'settings.json'), JSON.stringify({rate:0.2}))
  writeFileSync(join(root,'README.md'), 'notes')
  const check = (label, command, exit = 0) => run(['check','--task','T','--label',label,'--watch','fee.cjs',
    '--watch','settings.json','--',process.execPath,...command], undefined, exit).evidence_id
  const passed = check('fee rate', ['fee.cjs'])
  const failed = check('fee rate', ['-e','process.exit(4)'], 4)
  const {proposal_id} = run(['propose'], {task_id:'T', request_id:'p0', claim:'fee uses the settings rate',
    kind:'decision', basis:'user_statement', evidence_ids:[passed], topics:['fee']})
  const {digest} = run(['review', proposal_id])
  const {wiki_id} = run(['approve', proposal_id, '--digest', digest])
  const files = () => ['wiki','notes','evidence'].flatMap(f => readdirSync(join(data,f)).sort()
    .map(n => [n, readFileSync(join(data,f,n),'utf8')]))
  const before = files()
  const recallBefore = run(['recall'], {query:'fee', task_id:'T', limit:6})
  const context = input => run(['context'], {query:'fee', task_id:'T', ...input})
  const ids = d => d.items.map(i => i.id).sort()

  const explicit = context({trigger:'explicit', limit:6})
  assert.equal(explicit.present, true)
  assert.deepEqual(ids(explicit), [wiki_id, passed, failed].sort())
  assert.deepEqual(ids(context({trigger:'session_start'})), [wiki_id])
  assert.deepEqual(ids(context({trigger:'before_edit', path:'fee.cjs'})), [wiki_id, passed, failed].sort())
  assert.deepEqual(ids(context({trigger:'before_edit', path:join(root,'settings.json')})), [wiki_id, passed, failed].sort())
  const outside = context({trigger:'before_edit', path:'README.md'})
  assert.deepEqual([outside.present, outside.reason], [false, 'outside_watch_scope'])
  assert.deepEqual(ids(context({trigger:'after_failure', failure:'fee rate'})), [failed])
  assert.equal(context({trigger:'after_failure', failure:'lint'}).reason, 'no_matching_failure')
  const repeated = context({trigger:'after_failure', failure:'fee rate', repeated:1})
  assert.equal(repeated.reason, 'detail')
  assert.ok(repeated.items.every(i => i.detail))

  // A changed watched file is reported as changed and shown again after a minimal showing.
  const shown = context({trigger:'session_start'}).items.map(({id, comparison}) => ({id, comparison}))
  assert.equal(context({trigger:'session_start', shown}).reason, 'already_shown')
  writeFileSync(join(root,'settings.json'), JSON.stringify({rate:0.3}))
  const again = context({trigger:'session_start', shown})
  assert.deepEqual([again.present, again.items[0].comparison], [true, 'changed'])

  // Invalid combinations are refused; nothing was written by any context call.
  run(['context'], {query:'fee', trigger:'before_edit'}, 2)
  run(['context'], {query:'fee', trigger:'explicit', failure:'x'}, 2)
  assert.deepEqual(files(), before)
  writeFileSync(join(root,'settings.json'), JSON.stringify({rate:0.2}))
  assert.deepEqual(run(['recall'], {query:'fee', task_id:'T', limit:6}), recallBefore)
})

test('only same-task failures upgrade once, with explicit detail still available after correction', t => {
  const {run,root,dir} = fixture(t)
  const fail = task => run(['check','--task',task,'--label','fee','--',process.execPath,'-e','process.exit(4)'],
    undefined,4).evidence_id
  const foreign = fail('U')
  const input = {query:'fee',trigger:'after_failure',task_id:'T',failure:'fee'}
  const ask = extra => run(['context'],{...input,...extra})
  const approve = (request_id,evidence_ids,target_id) => {
    const {proposal_id} = run(['propose'],{request_id,evidence_ids,target_id,task_id:'T',
      kind:target_id ? 'correction' : 'decision',basis:'user_statement',claim:'fee private '+request_id})
    const {digest} = run(['review',proposal_id])
    return run(['approve',proposal_id,'--digest',digest]).wiki_id
  }
  const cross = approve('cross',[foreign])
  assert.equal(ask().reason,'no_matching_failure')
  assert.equal(run(['context'],{...input,task_id:undefined},2).code,'INVALID_INPUT')
  assert.equal(run(['context','--current'],input,2).code,'INVALID_INPUT')
  const local = fail('T')
  const old = approve('old',[local])
  const current = approve('corrected',[local],old)
  const first = ask()
  assert.deepEqual(first.items.map(i=>i.id),[current,local])
  assert.deepEqual(first.items[0].source_ids,[local])
  assert.ok(first.items.every(i=>!i.detail))
  const shown = first.items.map(({id,comparison})=>({id,comparison}))
  assert.equal(ask({shown}).reason,'already_shown')
  const second = ask({shown,repeated:1})
  assert.deepEqual(second.items.map(i=>i.detail),[
    {tool:'memory_read',ids:[current]}, {tool:'memory_episode_v1',record_ids:[local]}])
  assert.deepEqual(ask({shown,detail:true}),second)
  const detailed = shown.map(s=>({...s,detail:true}))
  assert.equal(ask({shown:detailed,repeated:2}).reason,'already_shown')
  assert.deepEqual(ask({shown:detailed,detail:true}),second)
  for (const forbidden of [cross,foreign,old,'private',root])
    assert.ok(!JSON.stringify([first,second]).includes(forbidden))
  const limited = ask({limit:1})
  assert.deepEqual([limited.reason,limited.omitted],['item_limit',1])
  const other = join(dir,'other')
  mkdirSync(other)
  assert.equal(run(['context'],input,3,other).code,'UNBOUND')
  run(['bind','--root',other],undefined,0,other)
  assert.equal(run(['context'],input,0,other).reason,'no_matching_failure')
})

test('edit scope rejects parent traversal, same-name siblings and a replaced directory link', t => {
  const {dir,root,run} = fixture(t)
  const sibling = join(dir,'sibling','캐시 작업')
  mkdirSync(join(root,'src'))
  mkdirSync(join(sibling,'src'),{recursive:true})
  for (const cwd of [root,sibling]) writeFileSync(join(cwd,'src','fee.js'),'same')
  const {evidence_id} = run(['check','--task','T','--watch','src/fee.js','--label','fee',
    '--',process.execPath,'-e','process.exit(0)'])
  const edit = path => run(['context'],{trigger:'before_edit',query:'fee',path,detail:true})
  const ok = edit('src/fee.js')
  assert.equal(ok.items[0].id,evidence_id)
  assert.doesNotMatch(JSON.stringify(ok),/fee\.js|캐시 작업/)
  for (const path of ['../캐시 작업/src/fee.js',join(sibling,'src','fee.js')])
    assert.equal(edit(path).reason,'outside_watch_scope')
  writeFileSync(join(root,'src','fee.js'),'changed')
  assert.deepEqual(edit('src/fee.js').items,[{id:evidence_id,kind:'evidence',comparison:'changed',withheld:true}])
  renameSync(join(root,'src'),join(root,'saved'))
  symlinkSync(join(sibling,'src'),join(root,'src'),'junction')
  assert.equal(edit('src/fee.js').reason,'outside_watch_scope')
})
