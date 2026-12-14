import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { entry, fixture, input } from './fixtures/project.mjs'

test('four concurrent writers on a new project and non-consuming task selection', async t => {
  const {run,root,env} = fixture(t)
  const results = await Promise.all(['A','B','C','A'].map(key=>new Promise((ok,fail)=>{
    const child = spawn(process.execPath,[entry,'handoff','--json'],{cwd:root,env,timeout:10000})
    let body = ''
    child.stdout.on('data',buf=>body+=buf)
    child.on('error',fail)
    child.on('close',code=>code === 0 ? ok(JSON.parse(body).handoff_id) : fail(Error(body)))
    child.stdin.end(JSON.stringify(input(key,key)))
  })))
  assert.equal(new Set(results).size,3)
  const r = run(['resume'])
  assert.equal(r.status,'choose_task')
  assert.deepEqual(r.task_ids,['A','B','C'])
  assert.equal(run(['resume','--task','B']).handoffs[0].id,results[1])
})

test('busy timeout, interrupted index update, same-key repair and invalid file preservation', t => {
  const {run,db,data} = fixture(t)
  assert.equal(run(['doctor']).fts5,true)
  const sql = db()
  try {
    sql.exec('BEGIN IMMEDIATE')
    assert.equal(run(['handoff'],input('blocked'),4).code,'BUSY')
    sql.exec("ROLLBACK; CREATE TRIGGER interrupt BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT,'stop'); END")
    const pending = run(['handoff'],input('retry'),4)
    assert.equal(pending.code,'INDEX_PENDING')
    assert.equal(sql.prepare('SELECT count(*) n FROM docs').get().n,0)
    sql.exec('DROP TRIGGER interrupt')
    assert.equal(run(['handoff'],input('retry')).handoff_id,pending.record_id)
    assert.equal(sql.prepare('SELECT count(*) n FROM docs').get().n,1)
    assert.equal(readdirSync(join(data,'handoffs')).length,1)
    const bad = join(data,'handoffs','future.json')
    writeFileSync(bad,'{"schema_version":2}')
    assert.deepEqual(run(['reindex']).diagnostics,['handoffs/future.json'])
    assert.equal(readFileSync(bad,'utf8'),'{"schema_version":2}')
  } finally { sql.close() }
})

test('abrupt termination after publication recovers before any new write', t => {
  const {root,env,run,data,db} = fixture(t)
  run(['doctor'])
  const module = file => JSON.stringify(pathToFileURL(resolve('dist', file)).href)
  const body = input('abrupt')
  const child = spawnSync(process.execPath, ['--input-type=module','-e',`
    import { current } from ${module('store/bindings.js')}
    import { withProject } from ${module('store/project.js')}
    import { handoff } from ${module('domain/handoffs.js')}
    withProject(current(), project => {
      handoff(project, ${JSON.stringify(body)})
      process.exit(86)
    })
  `], {cwd:root,env,timeout:10000})
  assert.equal(child.status,86)
  const sql = db()
  assert.equal(sql.prepare('SELECT count(*) n FROM docs').get().n,0)
  sql.close()
  const id = run(['resume']).handoffs[0].id
  assert.equal(run(['handoff'],body).handoff_id,id)
  assert.deepEqual(readdirSync(join(data,'handoffs')),[id+'.json'])
  const path = join(data,'handoffs',id+'.json')
  const original = readFileSync(path,'utf8')
  writeFileSync(path,original.replace('재검사','변조'))
  assert.equal(run(['resume']).status,'none')
  assert.equal(run(['reindex']).diagnostics.length,1)
  assert.equal(run(['resume']).status,'none')
  writeFileSync(path,original)
  assert.equal(run(['resume']).handoffs[0].id,id)
})

test('simultaneous WAL initialization on fresh indexes respects the lock wait', async t => {
  const { Worker } = await import('node:worker_threads')
  const { root, env } = fixture(t)
  const module = new URL('../dist/store/project.js',import.meta.url).href
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const ids = Array.from({length:8},()=>crypto.randomUUID())
  const jobs = Array.from({length:4},()=>new Promise((ok,fail)=>{
    const worker = new Worker(`
      const {workerData:{module:source,root,gate,ids}} = require('node:worker_threads')
      import(source).then(({Project})=>{
        for (const [i,project_id] of ids.entries()) {
          const p = new Project({root,project_id})
          try {
            Atomics.add(gate,0,1)
            Atomics.notify(gate,0)
            for (;;) {
              const n = Atomics.load(gate,0)
              if (n >= (i+1)*4) break
              if (Atomics.wait(gate,0,n,5000)==='timed-out') throw Error('start barrier')
            }
            p.sync(false)
            p.db.exec('COMMIT')
          } finally { p.db.close() }
        }
      })
    `,{eval:true,env,workerData:{module,root,gate,ids}})
    worker.on('error',fail)
    worker.on('exit',code=>code ? fail(Error('worker exit '+code)) : ok())
  }))
  await Promise.all(jobs)
})
