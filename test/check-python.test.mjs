import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fixture, input } from './fixtures/project.mjs'
import { inputDigest } from '../dist/domain/records.js'

const windows = process.platform === 'win32'
const python = execFileSync(windows?'py':'python3',
  [...(windows?['-3']:[]),'-I','-S','-B','-c','import sys; print(sys.executable)'],
  {encoding:'utf8'}).trim()
const base = ['check','--task','T1','--watch','main.py','--label','pyprobe']
const expand = '--watch-imports'
const option = '--python-executable'
const extended = [expand,option,python]
const event = id=>['--host','codex','--session','test','--event',id]
const command = ['--',python,'-B','-S','main.py']
const record = (data,id)=>JSON.parse(readFileSync(join(data,'evidence',id+'.json'),'utf8'))

test('dependency and setting edits change stored comparisons across CLI processes and checkouts',t=>{
  const {run,dir,root,project_id,data} = fixture(t)
  const peer = join(dir,'peer')
  mkdirSync(peer)
  const files = {
    'main.py':'import fee\nraise SystemExit(0 if fee.total(5)==10 else 7)',
    'fee.py':'from calc import total',
    'calc.py':'import config\ndef total(n): return n * config.rate',
    'config.py':'rate=2'
  }
  for (const cwd of [root,peer]) {
    for (const [name,source] of Object.entries(files)) writeFileSync(join(cwd,name),source)
  }
  const plain = [...base,...event('plain'),...command]
  const full = [...base,...extended,...event('full'),...command]
  const first = run(plain)
  const second = run(full)
  assert.equal(first.comparison,'matched')
  assert.equal(second.comparison,'matched',JSON.stringify(second.watch_imports))
  assert.deepEqual(second.watch_imports.stored,Object.keys(files))
  const ids = [first.evidence_id,second.evidence_id]
  assert.deepEqual(record(data,ids[0]).watched.map(w=>w.path),['main.py'])
  const saved = record(data,ids[1])
  assert.ok(!JSON.stringify([saved,second]).includes(JSON.stringify(python).slice(1,-1)))
  assert.doesNotMatch(JSON.stringify(saved),/SystemExit|python_executable|config\.rate/)
  run(['handoff'],{...input('pair'),evidence_ids:ids})
  const compare = (rows,expected)=>assert.deepEqual(ids.map(id=>{
    const row = rows.find(r=>r.id===id)
    assert.equal(row.observed,'passed')
    return row.comparison
  }),['matched',expected])
  const read = cwd=>run(['read'],{ids},0,cwd).records
  for (const [name,edit] of [['calc.py','def total(n): return n'],['config.py','rate=3']]) {
    writeFileSync(join(root,name),edit)
    compare(read(root),'changed')
    assert.equal(run(plain).comparison,'matched')
    assert.equal(run(full).comparison,'changed')
    const fresh = run([...base,...extended,...command],undefined,7)
    assert.equal(fresh.observed,'failed')
    assert.equal(fresh.exit_code,7)
    writeFileSync(join(root,name),files[name])
  }
  compare(read(root),'matched')
  writeFileSync(join(root,'config.py'),'rate=4')
  compare(run(['recall'],{query:'pyprobe',limit:4}).evidence,'changed')
  compare(run(['resume']).checks,'changed')
  run(['bind','--root',peer,'--project',project_id],undefined,0,peer)
  compare(read(peer),'matched')
  writeFileSync(join(peer,'config.py'),'rate=8')
  compare(read(peer),'changed')
  assert.deepEqual(record(data,ids[1]),saved)
})

test('invalid flags and runtime paths fail before the command runs',t=>{
  const {root,run,dir} = fixture(t)
  writeFileSync(join(root,'main.py'),'open("ran","w").close()')
  const inside = join(root,'local.exe')
  writeFileSync(inside,'')
  const link = join(dir,'redirect')
  symlinkSync(root,link,'junction')
  assert.equal(run(['status',option,python],undefined,2).code,'INVALID_INPUT')
  for (const flags of [[option,python],[expand,option],[...extended,option,python],
    ...['','python','./python.exe',join(dir,'missing.exe'),inside,join(link,'local.exe'),
      join(dir,'bad.cmd'),join(dir,'bad.bat')].map(p=>[expand,option,p])]) {
    assert.equal(run([...base,...flags,...command],undefined,2).code,'INVALID_INPUT')
  }
  assert.equal(existsSync(join(root,'ran')),false)
})

test('event identity preserves the earlier digest and distinguishes omitted and supplied paths',t=>{
  const {run,root,data} = fixture(t)
  writeFileSync(join(root,'main.py'),'open("runs","a").write("x")\nraise SystemExit(9)')
  const args = [...base,expand,...event('old'),...command]
  const missing = run(args,undefined,9)
  assert.equal(missing.comparison,'unknown')
  assert.match(missing.reason,/--python-executable/)
  assert.deepEqual(missing.watch_imports.issues,{python_required:1})
  assert.deepEqual(missing.watch_imports.stored,[])
  assert.equal(record(data,missing.evidence_id).command_digest,inputDigest('check',{
    task:'T1',paths:['main.py'],command:command.slice(1),label:'pyprobe',cwd:root,
    origin:{event:{host:'codex',session_id:'test',event_id:'old'}},watch_imports:true
  }))
  assert.equal(run([...base,...extended,...event('old'),...command],undefined,3).code,'CONFLICT')
  assert.equal(run(args,undefined,9).comparison,'unknown')
  assert.equal(readFileSync(join(root,'runs'),'utf8'),'x')
})

test('replay skips the analyzer and command even when the original executable link is gone',t=>{
  const {run,root,dir} = fixture(t)
  const link = join(dir,'runtime')
  symlinkSync(dirname(python),link,'junction')
  const exe = join(link,basename(python))
  writeFileSync(join(root,'main.py'),'import config\nopen("runs","a").write("x")\nraise SystemExit(6)')
  writeFileSync(join(root,'config.py'),'rate=1')
  const args = flags=>[...base,expand,...flags,...event('retry'),...command]
  const original = args([option,exe])
  const first = run(original,undefined,6)
  assert.equal(first.comparison,'matched')
  unlinkSync(link)
  writeFileSync(join(root,'config.py'),'rate=2')
  const replay = run(original,undefined,6)
  assert.equal(replay.evidence_id,first.evidence_id)
  assert.equal(replay.observed,'failed')
  assert.equal(replay.comparison,'changed')
  assert.deepEqual(replay.watch_imports,{replayed:true,stored:['main.py','config.py']})
  for (const flags of [[],[option,python]]) assert.equal(run(args(flags),undefined,3).code,'CONFLICT')
  assert.equal(readFileSync(join(root,'runs'),'utf8'),'x')
})

test('analysis failure or a dependency edit during execution preserves the observed exit',t=>{
  const {root,dir,run,data} = fixture(t)
  const save = source=>writeFileSync(join(root,'main.py'),source)
  const check = (flags,reason,exit)=>{
    const result = run([...base,...flags,...command],undefined,exit)
    assert.equal(result.observed,exit?'failed':'passed')
    assert.equal(result.exit_code,exit)
    assert.equal(result.comparison,'unknown')
    assert.ok(result.watch_imports.issues[reason])
    assert.deepEqual(record(data,result.evidence_id).watched,[])
  }
  writeFileSync(join(root,'config.py'),'rate=2')
  save('import config\nopen("config.py","w").write("rate=3")\nraise SystemExit(8)')
  check(extended,'unstable',8)
  save('__import__("config")')
  check(extended,'dynamic',0)
  save('raise SystemExit(5)')
  check([expand,option,process.execPath],'python_error',5)
  const link = join(dir,'runtime')
  symlinkSync(dirname(python),link,'junction')
  save('import os\nos.'+(windows?'rmdir':'unlink')+'("../runtime")\nraise SystemExit(7)')
  check([expand,option,join(link,basename(python))],'python_error',7)
})
