import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixtures/project.mjs'

const windows = process.platform==='win32'
const python = execFileSync(windows?'py':'python3',
  [...(windows?['-3']:[]),'-I','-S','-B','-c','import sys; print(sys.executable)'],
  {encoding:'utf8',timeout:10000}).trim()
const command = [python,'-E','-S','-B','main.py']
const calc = 'from . import config\ndef total(n): return n * config.rate'
const files = {
  'main.py':'with open("runs","a") as f: f.write("x")\nfrom shop import total\nraise SystemExit(0 if total(5)==10 else 7)',
  'shop/__init__.py':'from .calc import total',
  'shop/calc.py':calc,
  'shop/config.py':'rate=2',
  'other.py':'rate=2'
}
const setting = 'shop/config.py'
const modulePath = 'shop/calc.py'
const cases = [
  {name:'initializer',file:'shop/__init__.py',edit:'from .calc import total\ndef total(n): return 0',exit:7},
  {name:'same-signature',file:modulePath,edit:calc+' + 1',exit:7},
  {name:'setting',file:setting,edit:'rate=3',exit:7},
  {name:'delete',file:setting,exit:1},
  {name:'move',file:modulePath,exit:1},
  {name:'repair',file:setting,initial:'rate=3',before:7,edit:'rate=2',exit:0},
  {name:'unrelated',file:'other.py',edit:'rate=3',exit:0,expected:'matched'},
  {name:'comment',file:modulePath,edit:calc+'\n# units',exit:0},
  {name:'equivalent',file:setting,edit:'rate=1+1',exit:0},
  {name:'restore',file:setting,edit:'rate=2',exit:0,expected:'matched'},
  {name:'dynamic',file:setting,edit:'rate=3',exit:7,issue:'dynamic',
    source:'from importlib import import_module\nconfig=import_module("shop.config")\ndef total(n): return n * config.rate'},
  {name:'conditional',file:setting,edit:'rate=3',exit:7,issue:'conditional',
    source:'if True:\n    from . import config\ndef total(n): return n * config.rate'}
]

test('compare saved Python scopes with independent exits and count event executions',t=>{
  const rows = []
  const times = [[],[]]
  for (const [index,c] of cases.entries()) {
    const {root,run,env} = fixture(t)
    env.HOME = env.USERPROFILE = env.MOONSHOT_MEMORY_HOME
    mkdirSync(join(root,'shop'))
    for (const [file,text] of Object.entries(files)) writeFileSync(join(root,file),text)
    const target = join(root,c.file)
    if (c.initial) writeFileSync(target,c.initial)
    if (c.source) writeFileSync(join(root,modulePath),c.source)
    const runs = ()=>readFileSync(join(root,'runs'),'utf8').length
    const execute = expected=>{
      const r = spawnSync(python,command.slice(1),{cwd:root,env,timeout:10000,encoding:'utf8'})
      assert.equal(r.status,expected,c.name)
      if (expected===1) assert.match(r.stderr,/ImportError|ModuleNotFoundError/)
      return r.status
    }
    const before = execute(c.before ?? 0)
    const pair = []
    for (const mode of index%2 ? [1,0] : [0,1]) {
      const args = ['check','--task','T1','--host','codex','--session','paired','--event','mode'+mode,
        '--watch','main.py',...(mode?['--watch-imports','--python-executable',python]:[]),'--',...command]
      const start = performance.now()
      const first = run(args,undefined,before)
      times[mode].push(performance.now()-start)
      assert.equal(first.exit_code,before)
      assert.equal(first.observed,before?'failed':'passed')
      assert.equal(first.comparison,mode && c.issue?'unknown':'matched')
      if (mode) {
        assert.deepEqual(first.watch_imports.stored,c.issue?[]:Object.keys(files).filter(f=>f!=='other.py'))
        if (c.issue) assert.ok(first.watch_imports.issues[c.issue])
      } else assert.ok(!first.watch_imports)
      pair[mode] = {args,first}
    }
    assert.equal(runs(),3)
    const ids = pair.map(p=>p.first.evidence_id)
    assert.notEqual(ids[0],ids[1])
    const read = ()=>{
      const records = run(['read'],{ids}).records
      return ids.map(id=>records.find(record=>record.id===id).comparison)
    }
    if (c.name==='restore') {
      writeFileSync(target,'rate=3')
      execute(7)
      assert.deepEqual(read(),['matched','changed'])
    }
    if (c.name==='move') renameSync(target,join(root,'shop/moved.py'))
    else if (c.name==='delete') unlinkSync(target)
    else writeFileSync(target,c.edit)
    const after = execute(c.exit)
    const count = runs()
    const states = read()
    assert.deepEqual(states,['matched',c.issue?'unknown':c.expected ?? 'changed'],c.name)
    const reruns = []
    for (const [mode,{args,first}] of pair.entries()) {
      const replay = run(args,undefined,before)
      assert.equal(replay.evidence_id,first.evidence_id)
      assert.equal(replay.observed,first.observed)
      assert.equal(replay.exit_code,before)
      assert.equal(replay.comparison,states[mode])
      if (mode) assert.equal(replay.watch_imports.replayed,true)
      reruns.push(runs()-count)
      assert.equal(reruns[mode],0)
    }
    rows.push({name:c.name,flip:before!==after,issue:c.issue,states,reruns})
    t.diagnostic([c.name,before,after,...states].join(' '))
  }
  for (const [mode,samples] of times.entries()) {
    const report = (label,filter,miss)=>{
      const selected = rows.filter(filter)
      t.diagnostic(mode+' '+label+' '+selected.filter(r=>miss(r.states[mode],r)).length+'/'+selected.length)
    }
    report('supported flips missed',r=>r.flip&&!r.issue,state=>state!=='changed')
    report('all flips matched',r=>r.flip,state=>state==='matched')
    report('same exit changed',r=>!r.flip,state=>state==='changed')
    report('unrelated changed',r=>r.name==='unrelated',state=>state==='changed')
    report('unresolved matched',r=>r.issue,state=>state==='matched')
    report('unknown',()=>true,state=>state==='unknown')
    report('reruns',()=>true,(_,r)=>r.reruns[mode]>0)
    samples.sort((a,b)=>a-b)
    const mid = samples.length/2
    t.diagnostic(mode+' first check ms min/median/max '+
      [samples[0],(samples[mid-1]+samples[mid])/2,samples.at(-1)].map(v=>v.toFixed(1)).join('/'))
  }
})
