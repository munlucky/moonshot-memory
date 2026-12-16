import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixtures/project.mjs'
import { hash } from '../dist/domain/records.js'

function project(t) {
  const {run,root,env,data} = fixture(t)
  env.HOME = env.USERPROFILE = env.MOONSHOT_MEMORY_HOME
  mkdirSync(join(root,'src'))
  const save = (path,value)=>writeFileSync(join(root,path),value)
  const evidence = id=>JSON.parse(readFileSync(join(data,'evidence',id+'.json'),'utf8'))
  const check = (event,exit=0)=>run(['check','--task','T1','--host','codex','--session','cli',
    '--event',event,'--watch','src/fee.cjs','--watch-imports','--',process.execPath,'src/fee.cjs'],undefined,exit)
  const read = id=>run(['read'],{ids:[id]}).records[0]
  const runs = ()=>readFileSync(join(root,'runs'),'utf8')
  return {save,check,read,runs,evidence}
}

test('new processes compare cwd JSON and preserve successful and failed events without rerunning',t=>{
  const {save,check,read,runs,evidence} = project(t)
  const source = [
    "const {readFileSync:load,appendFileSync}=require('node:fs')",
    "appendFileSync('runs','x')",
    "const rate=Number(load('요율 설정.json','utf8'))",
    "process.exit(rate===2 ? 0 : 7)"
  ].join('\n')
  save('src/fee.cjs',source)
  save('src/요율 설정.json','9')
  save('요율 설정.json','2')
  const first = check('pass')
  const id = first.evidence_id
  const paths = ['src/fee.cjs','요율 설정.json']
  assert.equal(first.observed,'passed')
  assert.equal(first.comparison,'matched')
  assert.deepEqual(first.watch_imports.added,[paths[1]])
  assert.deepEqual(first.watch_imports.stored,paths)
  const original = evidence(id)
  assert.deepEqual(original.watched,[{path:paths[0],sha256:hash(source)},{path:paths[1],sha256:hash('2')}])
  save('src/요율 설정.json','8')
  assert.equal(read(id).comparison,'matched')
  save('요율 설정.json','3')
  assert.equal(read(id).comparison,'changed')
  const retry = check('pass')
  assert.equal(retry.evidence_id,id)
  assert.equal(retry.comparison,'changed')
  assert.deepEqual(retry.watch_imports,{replayed:true,stored:paths})
  assert.equal(runs(),'x')
  const failed = check('fail',7)
  assert.equal(failed.observed,'failed')
  assert.equal(failed.exit_code,7)
  assert.equal(failed.comparison,'matched')
  assert.deepEqual(failed.watch_imports.stored,paths)
  save('요율 설정.json','2')
  assert.equal(read(id).comparison,'matched')
  const recovered = read(failed.evidence_id)
  assert.equal(recovered.comparison,'changed')
  assert.equal(recovered.observed,'failed')
  const prior = check('fail',7)
  assert.equal(prior.evidence_id,failed.evidence_id)
  assert.equal(prior.comparison,'changed')
  assert.equal(prior.watch_imports.replayed,true)
  assert.equal(runs(),'xx')
  assert.deepEqual(evidence(id),original)
})

test('awaited fs reads detect JSON changes and leave dynamic paths unknown',t=>{
  const {save,check,read} = project(t)
  save('rate.json','2')
  save('src/fee.cjs',"(async()=>{const fs = await import('node:fs'); fs.readFileSync('rate.json')})()")
  const literal = check('literal')
  assert.deepEqual(literal.watch_imports.added,['rate.json'])
  assert.equal(literal.comparison,'matched')
  save('rate.json','3')
  assert.equal(read(literal.evidence_id).comparison,'changed')
  save('src/fee.cjs',"(async()=>{const name='rate.json'; const {readFileSync: load} = await import('fs'); load(name)})()")
  const dynamic = check('dynamic')
  assert.deepEqual(dynamic.watch_imports.issues,{dynamic:1})
  assert.deepEqual(dynamic.watch_imports.stored,[])
  assert.equal(read(dynamic.evidence_id).comparison,'unknown')
})

test('changing JSON during the check leaves no partial watch, even after restoring bytes',t=>{
  const {save,check,read,evidence} = project(t)
  save('rate.json','2')
  save('src/fee.cjs',[
    "const fs=require('fs')",
    "const before=fs.readFileSync('rate.json')",
    "fs.writeFileSync('rate.json','3')",
    "fs.writeFileSync('rate.json',before)"
  ].join('\n'))
  const result = check('unstable')
  assert.deepEqual(result.watch_imports.added,['rate.json'])
  assert.equal(result.watch_imports.issues.unstable,1)
  assert.deepEqual(result.watch_imports.stored,[])
  assert.deepEqual(evidence(result.evidence_id).watched,[])
  assert.equal(result.comparison,'unknown')
  assert.equal(read(result.evidence_id).comparison,'unknown')
})

test('protected input is omitted from CLI output, stored evidence and later reads',t=>{
  const {save,check,read,evidence} = project(t)
  save('credentials.json','"fixture-only"')
  save('src/fee.cjs',"function unused(){return require('fs').readFileSync('credentials.json')}")
  const result = check('blocked')
  assert.deepEqual(result.watch_imports.issues,{blocked:1})
  assert.deepEqual(result.watch_imports.added,[])
  assert.deepEqual(result.watch_imports.stored,[])
  const record = evidence(result.evidence_id)
  assert.deepEqual(record.watched,[])
  const later = read(result.evidence_id)
  assert.equal(later.comparison,'unknown')
  assert.doesNotMatch(JSON.stringify([result,record,later]),/credentials|fixture-only|readFileSync/)
})
