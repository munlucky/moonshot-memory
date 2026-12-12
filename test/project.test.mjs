import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { catalog, requestId } from '../dist/domain/records.js'

const entry = resolve('dist/cli/main.js')
const ajv = new Ajv2020({strict:false})
const valid = Object.fromEntries(catalog.map(t => [t.name, ajv.compile(t.outputSchema)]))
function fixture(t) {
  const dir = mkdtempSync(resolve('p1-'))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const root = join(dir,'캐시 작업')
  const home = join(dir,'home')
  mkdirSync(root)
  const env = {...process.env, MOONSHOT_MEMORY_HOME:home}
  function run(args, input, exit = 0, cwd = root) {
    const r = spawnSync(process.execPath, [entry, args[0], '--json', ...args.slice(1)],
      {cwd, env, input:JSON.stringify(input), encoding:'utf8', timeout:12000})
    assert.equal(r.status, exit, String(r.error ?? r.stdout + r.stderr))
    const result = JSON.parse(r.stdout)
    const validate = valid['memory_' + args[0]]
    if (validate && exit === 0) assert.ok(validate(result), JSON.stringify(validate.errors))
    return result
  }
  run(['init'])
  const {project_id} = run(['bind','--root',root])
  const data = join(home,'projects',project_id)
  const db = () => new DatabaseSync(join(data,'index.sqlite'))
  return {dir, root, env, run, data, db, project_id}
}
const input = (request_id, task_id = 'T1') => ({
  request_id, task_id, progress:'캐시 경계 확인', next_action:'재검사', evidence_ids:[]
})

test('rebuilding without a prior index rejects changed handoff input and preserves the original file', t => {
  const {run,data} = fixture(t)
  const previous_id = run(['handoff'],input('first')).handoff_id
  const body = {...input('second'),previous_id,failed_attempts:['attempt']}
  const {handoff_id:id} = run(['handoff'],body)
  const file = join(data,'handoffs',id+'.json')
  const original = readFileSync(file,'utf8')
  const changed = JSON.stringify({...JSON.parse(original),next_action:'changed'})+'\n'
  writeFileSync(file,changed)
  rmSync(join(data,'index.sqlite'))
  assert.deepEqual(run(['reindex']),{records:1,diagnostics:['handoffs/'+id+'.json']})
  assert.equal(run(['resume']).handoffs[0].id,previous_id)
  assert.equal(run(['handoff'],body,3).code,'CONFLICT')
  assert.equal(readFileSync(file,'utf8'),changed)
  writeFileSync(file,original)
  assert.deepEqual(run(['reindex']),{records:2,diagnostics:[]})
  assert.equal(run(['handoff'],body).handoff_id,id)
})

test('check stores only the observed result and compares the current checkout', t => {
  const {run, root, data} = fixture(t)
  const file = join(root,'cache')
  writeFileSync(file,'old')
  const args = ['check','--task','T1','--watch','cache','--',process.execPath,'-e']
  const failed = run([...args,"console.log('PRIVATE'); process.exit(7)"],undefined,7)
  assert.equal(failed.observed,'failed')
  assert.equal(failed.comparison,'matched')
  writeFileSync(file,'new')
  const passed = run([...args,'process.exit(0)'])
  const restored = run([...args,"const fs=require('fs');fs.writeFileSync('cache','x');fs.writeFileSync('cache','new')"])
  assert.equal(restored.comparison,'unknown')
  const during = run([...args,"require('fs').writeFileSync('cache','edited')"])
  assert.equal(during.comparison,'unknown')
  writeFileSync(file,'new')
  const unscoped = run(['check','--task','T1','--',process.execPath,'-v'])
  assert.equal(unscoped.comparison,'unknown')
  const ids = [failed,passed,during].map(x=>x.evidence_id)
  const raw = readFileSync(join(data,'evidence',ids[0]+'.json'),'utf8')
  assert.doesNotMatch(raw,/PRIVATE|process.exit|\r/)
  const h = {...input('r'),evidence_ids:ids,failed_attempts:['TTL 변경']}
  run(['handoff'],h)
  const resumed = run(['resume'])
  assert.deepEqual(resumed,run(['resume','--task','T1']))
  assert.deepEqual(resumed.checks.map(c=>[c.observed,c.comparison]),
    [['failed','changed'],['passed','matched'],['passed','unknown']])
  rmSync(file)
  assert.equal(run(['resume']).checks[1].comparison,'changed')
  const e = join(data,'evidence',ids[1]+'.json')
  writeFileSync(e,readFileSync(e,'utf8').replace('passed','forged'))
  const damaged = run(['resume'])
  assert.equal(damaged.handoffs[0].comparison,'unknown')
  assert.ok(!damaged.checks.some(c=>c.id === ids[1]))
  rmSync(e)
  assert.equal(run(['resume']).handoffs[0].comparison,'unknown')
  assert.equal(run(['check','--task','T1','--watch','../outside','--',process.execPath,'-v'],
    undefined,2).code,'INVALID_INPUT')
})

test('idempotency, parallel branches, closure and restoration from immutable files', t => {
  const {run, data, db, project_id} = fixture(t)
  const parent = run(['handoff'],input('r')).handoff_id
  assert.equal(parent,requestId(project_id,'memory_handoff','r'))
  assert.equal(run(['handoff'],{failed_attempts:[],...input('r')}).handoff_id,parent)
  assert.equal(run(['handoff'],{...input('r'),progress:'different'},3).code,'CONFLICT')
  const branch = id => ({...input(id),previous_id:parent})
  const a = run(['handoff'],branch('a')).handoff_id
  const b = run(['handoff'],branch('b')).handoff_id
  assert.equal(run(['resume']).status,'choose_handoff')
  assert.equal(run(['resume','--head',a]).status,'ready')
  assert.equal(run(['handoff'],{...branch('c'),task_id:'T2'},2).code,'INVALID_REFERENCE')
  run(['close','--task','T1','--head',a])
  assert.equal(run(['handoff'],{...input('d'),previous_id:a},2).code,'INVALID_REFERENCE')
  const expected = run(['resume'])
  assert.equal(expected.handoffs[0].id,b)
  assert.equal(run(['reindex']).records,4)
  const sql = db()
  assert.equal(sql.prepare('SELECT count(*) n FROM refs').get().n,3)
  assert.equal(sql.prepare('SELECT count(*) n FROM search JOIN docs ON docs.rid=search.rowid').get().n,4)
  sql.close()
  renameSync(join(data,'index.sqlite'),join(data,'old.sqlite'))
  assert.deepEqual(run(['resume']),expected)
  run(['close','--task','T1','--head',b])
  assert.equal(run(['resume']).status,'none')
  assert.equal(run(['handoff'],input('r')).handoff_id,parent)
  assert.equal(run(['resume']).status,'none')
})

test('nearest binding, unbound cwd, same project worktrees, foreign IDs', t => {
  const {dir,root,run,project_id} = fixture(t)
  const id = run(['handoff'],input('r')).handoff_id
  assert.equal(run(['resume'],undefined,3,dir).code,'UNBOUND')
  const sibling = join(dir,'sibling')
  mkdirSync(sibling)
  run(['bind','--root',sibling,'--project',project_id])
  assert.equal(run(['resume'],undefined,0,sibling).handoffs[0].id,id)
  const child = join(root,'other')
  mkdirSync(child)
  run(['bind','--root',child])
  assert.equal(run(['resume','--head',id],undefined,0,child).status,'none')
  assert.equal(run(['handoff'],{...input('x'),previous_id:id},2,child).code,'INVALID_REFERENCE')
  assert.equal(run(['bind','--root',child,'--project',project_id],undefined,3).code,'CONFLICT')
  assert.equal(run(['handoff'],{...input('bad'),run_id:'R1'},2).code,'INVALID_INPUT')
})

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

test('environment comparison distinguishes omitted, changed and matched values', t => {
  const {root,run} = fixture(t)
  writeFileSync(join(root,'file'),'same')
  const digest = 'a'.repeat(64)
  const e = run(['check','--task','T1','--watch','file','--environment',digest,
    '--',process.execPath,'-v'])
  run(['handoff'],{...input('env'),evidence_ids:[e.evidence_id]})
  assert.equal(run(['resume']).checks[0].comparison,'unknown')
  assert.equal(run(['resume','--environment','b'.repeat(64)]).checks[0].comparison,'changed')
  assert.equal(run(['resume','--environment',digest]).checks[0].comparison,'matched')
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

test('delete binds confirmation to local target and live references, then rebuilds without stale hits', t=>{
  const {run,db,data,project_id,root} = fixture(t)
  const {evidence_id:id} = run(['check','--task','T1','--label','캐시 검사','--',process.execPath,'-v'])
  const args = ['delete',id]
  const preview = run(args)
  assert.equal(preview.status,'confirmation_required')
  assert.equal(preview.project_id,project_id)
  assert.equal(preview.target.id,id)
  assert.deepEqual(preview.incoming,[])
  assert.match(preview.warnings.join(' '),/Git.*백업/)
  assert.equal(run(['delete','../bindings.json'],undefined,2).code,'INVALID_REFERENCE')
  const evidence_ids = [id]
  const {handoff_id} = run(['handoff'],{...input('delete'),evidence_ids})
  const {proposal_id} = run(['propose'],{request_id:'p',task_id:'T1',kind:'decision',
    claim:'캐시 검증',basis:'observed',evidence_ids})
  const review = run(['review',proposal_id])
  const {wiki_id} = run(['approve',proposal_id,'--digest',review.digest])
  assert.equal(run([...args,'--digest',preview.digest],undefined,3).code,'CONFLICT')
  assert.deepEqual(readdirSync(join(data,'evidence')),[id+'.json'])
  const current = run(args)
  assert.deepEqual(current.incoming.map(ref=>ref.id).sort(),[handoff_id,proposal_id,wiki_id].sort())
  assert.ok(current.incoming.every(ref=>ref.relations[0]==='evidence'))
  assert.match(current.warnings.join(' '),/근거.*누락/)
  const other = join(root,'other')
  mkdirSync(other)
  run(['bind','--root',other,'--project',project_id])
  const confirm = [...args,'--digest',current.digest]
  assert.equal(run(confirm,undefined,3,other).code,'CONFLICT')
  const removed = run(confirm)
  assert.equal(removed.status,'deleted')
  assert.equal(removed.records,3)
  assert.deepEqual(readdirSync(join(data,'evidence')),[])
  const sql = db()
  try {
    assert.equal(sql.prepare('SELECT count(*) n FROM docs WHERE id=?').get(id).n,0)
    assert.equal(sql.prepare('SELECT count(*) n FROM refs WHERE dst=?').get(id).n,3)
    assert.equal(sql.prepare('SELECT count(*) n FROM search').get().n,3)
  } finally { sql.close() }
  assert.equal(run(['resume']).handoffs[0].comparison,'unknown')
  const hits = run(['recall'],{query:'캐시'})
  assert.deepEqual(hits.evidence,[])
  assert.deepEqual(hits.missing_source_ids,[id])
  assert.equal(hits.wiki[0].comparison,'unknown')
  assert.deepEqual(run(['read'],{ids:[id]}).unavailable_ids,[id])
  assert.equal(run(confirm,undefined,2).code,'INVALID_REFERENCE')
})

test('delete interruption reports the removed ID and repairs the index on restart', t=>{
  const {run,db,data} = fixture(t)
  const {handoff_id:id} = run(['handoff'],input('remove'))
  const {closure_id:closure} = run(['close','--task','T1','--head',id])
  const preview = run(['delete',closure])
  assert.deepEqual(preview.outgoing,[{relation:'closes',dst:id}])
  assert.equal(run(['resume']).status,'none')
  const sql = db()
  try {
    sql.exec("CREATE TRIGGER interrupt BEFORE DELETE ON docs BEGIN SELECT RAISE(ABORT,'stop'); END")
    const pending = run(['delete',closure,'--digest',preview.digest],undefined,4)
    assert.equal(pending.code,'INDEX_PENDING')
    assert.equal(pending.record_id,closure)
    assert.deepEqual(readdirSync(join(data,'closures')),[])
    assert.equal(sql.prepare('SELECT count(*) n FROM docs').get().n,2)
    sql.exec('DROP TRIGGER interrupt')
    assert.equal(run(['resume']).handoffs[0].id,id)
    assert.equal(sql.prepare('SELECT count(*) n FROM docs').get().n,1)
    assert.equal(sql.prepare('SELECT count(*) n FROM refs').get().n,0)
  } finally { sql.close() }
})
