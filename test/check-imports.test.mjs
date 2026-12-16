import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixtures/project.mjs'
import { inputDigest, hash } from '../dist/domain/records.js'

const base = ['check','--task','T1']
const watch = ['--watch','fee.cjs']
const expand = '--watch-imports'
const event = id => ['--host','codex','--session','test','--event',id]
const node = code => ['--',process.execPath,'-e',code]
const evidence = (data,result) => JSON.parse(readFileSync(join(data,'evidence',result.evidence_id+'.json'),'utf8'))

test('option requires check and at least one nonempty watch before executing',t=>{
  const {run} = fixture(t)
  const command = node('process.exit(9)')
  for (const args of [['status',expand],[...base,expand,...command],[...base,expand,'--watch','',...command]]) {
    assert.equal(run(args,undefined,2).code,'INVALID_INPUT')
  }
})

test('default digest and output stay compatible, replay compares original scope without running again',t=>{
  const {run,root,data} = fixture(t)
  const source = "module.exports = amount => amount * require('./rate.json').rate"
  const save = (name,text)=>writeFileSync(join(root,name),text)
  save('fee.cjs',source)
  save('rate.json','{"rate":2}')
  const code = "require('fs').appendFileSync('runs','x');process.exit(require('./fee.cjs')(5)===10?0:7)"
  const command = node(code)
  const standard = [...base,...watch,...event('old'),'--label','fee',...command]
  const extended = [...base,...watch,expand,...event('new'),'--label','fee',...command]
  const old = run(standard)
  assert.deepEqual(old,{evidence_id:old.evidence_id,observed:'passed',exit_code:0,
    comparison:'matched',reason:'기록한 비교 범위 일치'})
  assert.equal(evidence(data,old).command_digest,inputDigest('check',{
    task:'T1',paths:['fee.cjs'],command:command.slice(1),label:'fee',cwd:root,
    origin:{event:{host:'codex',session_id:'test',event_id:'old'}}
  }))
  const result = run(extended)
  assert.equal(result.comparison,'matched')
  assert.deepEqual(result.watch_imports,{replayed:false,explicit:['fee.cjs'],added:['rate.json'],
    stored:['fee.cjs','rate.json'],outside:{builtin:0,packages:0},issues:{}})
  const record = evidence(data,result)
  assert.deepEqual(record.watched,[{path:'fee.cjs',sha256:hash(source)},{path:'rate.json',sha256:hash('{"rate":2}')}])
  assert.doesNotMatch(JSON.stringify(record),/appendFileSync|module.exports|watch_imports|process.exit/)
  save('rate.json','{"rate":3}')
  assert.equal(run(standard).comparison,'matched')
  assert.equal(run(extended).comparison,'changed')
  assert.equal(run([...base,...watch,expand,...command],undefined,7).observed,'failed')
  save('fee.cjs',"require('./never-discovered.json')")
  const replay = run(extended)
  assert.equal(replay.evidence_id,result.evidence_id)
  assert.equal(replay.comparison,'changed')
  assert.deepEqual(replay.watch_imports,{replayed:true,stored:['fee.cjs','rate.json']})
  for (const args of [extended.filter(x=>x!==expand),[...base,expand,...standard.slice(3)],
    [...base,'--watch','./fee.cjs',...extended.slice(5)]]) {
    assert.equal(run(args,undefined,3).code,'CONFLICT')
  }
  assert.equal(readFileSync(join(root,'runs'),'utf8'),'xxx')
  assert.deepEqual(evidence(data,replay),record)
})

test('subdirectory input and peer binding compare root-relative paths',t=>{
  const {run,root,dir,project_id} = fixture(t)
  const peer = join(dir,'peer')
  for (const checkout of [root,peer]) {
    mkdirSync(join(checkout,'src'),{recursive:true})
    writeFileSync(join(checkout,'src','fee.cjs'),"require('node:fs');require('external');require('../rate.json')")
    writeFileSync(join(checkout,'rate.json'),'{}')
  }
  const result = run([...base,...watch,expand,...node('')],undefined,0,join(root,'src'))
  assert.deepEqual(result.watch_imports.outside,{builtin:1,packages:1})
  assert.deepEqual(result.watch_imports.stored,['src/fee.cjs','rate.json'])
  run(['bind','--root',peer,'--project',project_id],undefined,0,peer)
  const read = cwd=>run(['read'],{ids:[result.evidence_id]},0,cwd).records[0].comparison
  assert.equal(read(peer),'matched')
  writeFileSync(join(peer,'rate.json'),'{"rate":0}')
  assert.equal(read(peer),'changed')
  assert.equal(read(root),'matched')
})

test('incomplete discovery discloses only safe reasons and never commits a partial watch',t=>{
  const {run,root,data} = fixture(t)
  writeFileSync(join(root,'fee.cjs'),"require('./ok.json');require(name);require('./.env.hidden.json');require('../private.js')")
  writeFileSync(join(root,'ok.json'),'{}')
  const args = [...base,...watch,expand,...event('incomplete'),...node('process.exit(8)')]
  const result = run(args,undefined,8)
  assert.equal(result.comparison,'unknown')
  assert.deepEqual(result.watch_imports.added,['ok.json'])
  assert.deepEqual(result.watch_imports.issues,{dynamic:1,blocked:2})
  assert.deepEqual(result.watch_imports.stored,[])
  const record = evidence(data,result)
  assert.deepEqual(record.watched,[])
  assert.doesNotMatch(JSON.stringify([record,result]),/hidden|private|require\(/)
  writeFileSync(join(root,'fee.cjs'),'')
  const replay = run(args,undefined,8)
  assert.equal(replay.comparison,'unknown')
  assert.deepEqual(replay.watch_imports,{replayed:true,stored:[]})
})

test('replacement, deletion, restored contents and resolution changes invalidate snapshots',t=>{
  const {run,root,data} = fixture(t)
  for (const [spec,mutation,reason] of [
    ['./rate.json',"fs.renameSync('rate.json','old');fs.copyFileSync('old','rate.json')"],
    ['./rate.json',"fs.unlinkSync('rate.json')",'missing'],
    ['./rate.json',"fs.writeFileSync('rate.json','1');fs.writeFileSync('rate.json','0')"],
    ['./rate.json',"fs.writeFileSync('fee.cjs','')"],
    ['./rate',"fs.writeFileSync('rate.js','')",'ambiguous']
  ]) {
    writeFileSync(join(root,'fee.cjs'),"require('"+spec+"')")
    writeFileSync(join(root,'rate.json'),'0')
    const result = run([...base,...watch,expand,...node("const fs=require('node:fs');"+mutation)])
    assert.equal(result.comparison,'unknown',mutation)
    assert.equal(result.watch_imports.issues.unstable,1)
    if (reason) assert.equal(result.watch_imports.issues[reason],1)
    assert.deepEqual(evidence(data,result).watched,[])
  }
})
