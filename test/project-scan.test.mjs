import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixtures/project.mjs'
import { verifyRows } from '../dist/store/project.js'
import { RecallDrift } from '../dist/store/recall-catalog.js'
import { base, hash } from '../dist/domain/records.js'

test('full scans preserve source order, trusted digests and recovery across batches', t => {
  const {run, data, db, project_id} = fixture(t)
  run(['doctor'])
  const dir = join(data,'evidence')
  for (let i=0;i<35;i++) {
    const r = base(project_id,'T1','entry '+i)
    const record = {...r,kind:'evidence',source:'check',observed:'passed',observed_at:r.recorded_at,
      label:'entry '+i,exit_code:0,refs:[],watched:[]}
    writeFileSync(join(dir,r.id+'.json'),JSON.stringify(record)+'\n')
  }
  const files = readdirSync(dir,{withFileTypes:true}).map(f=>f.name).sort()
  assert.equal(run(['reindex']).records,35)
  const before = run(['review','--task','T1'])
  assert.equal(before.events.length,35)
  const damaged = [files[1],files[15],files[16],files[33]]
  const bytes = damaged.map(name=>readFileSync(join(dir,name)))
  const digests = () => {
    const sql = db()
    try { return sql.prepare('SELECT id,digest FROM docs ORDER BY id').all() }
    finally { sql.close() }
  }
  const trusted = digests()
  damaged.forEach((name,i)=>writeFileSync(join(dir,name),
    i%2 ? Buffer.from([0xc0,0x80]) : bytes[i].toString().replace('entry','other')))
  assert.equal(run(['status']).index_state,'stale')
  assert.equal(run(['review','--task','x'.repeat(129)],undefined,2).code,'INVALID_INPUT')
  for (const command of ['doctor','reindex']) {
    const result = run([command])
    assert.deepEqual(result.diagnostics,damaged.map(name=>'evidence/'+name))
    assert.equal(result.records,31)
    assert.deepEqual(digests(),trusted)
  }
  assert.equal(run(['review','--task','T1']).events.length,31)
  damaged.forEach((name,i)=>writeFileSync(join(dir,name),bytes[i]))
  assert.deepEqual(run(['doctor']).diagnostics,[])
  assert.deepEqual(run(['review','--task','T1']),before)
  assert.equal(run(['status']).index_state,'ready')
  assert.deepEqual(digests(),trusted)
})

test('verification reports the first bad row in input order across concurrent batches', async t => {
  const {data, project_id, run} = fixture(t)
  run(['doctor'])
  const p = {root:data, binding:{project_id}, checkedDirs:new Set()}
  const rows = Array.from({length:35}, (_,i) => {
    const r = base(project_id, 'T', 'row '+i)
    const bytes = i===19 ? Buffer.from([0xc0,0x80]) : Buffer.from(JSON.stringify({
      ...r, kind:'evidence', source:'check', observed:'passed', observed_at:r.recorded_at,
      label:'row '+i, exit_code:0, refs:[], watched:[]
    }))
    const relative_path = 'evidence/'+r.id+'.json'
    writeFileSync(join(data,relative_path),bytes)
    return {id:r.id, relative_path, digest:hash(bytes)}
  })
  const check = async (list, index, error) => {
    const seen = []
    await assert.rejects(verifyRows(p, list, row=>seen.push(row.id)), error)
    assert.deepEqual(seen, list.slice(0,index).map(row=>row.id))
  }
  await check(rows.with(3,{...rows[3],digest:'0'.repeat(64)}),3,RecallDrift)
  await check(rows,19,TypeError)
})
