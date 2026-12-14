import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, input } from './fixtures/project.mjs'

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
  const ids=[e.evidence_id]
  assert.equal(run(['read','--environment',digest],{ids}).records[0].comparison,'matched')
  assert.equal(run(['read','--environment','b'.repeat(64)],{ids}).records[0].comparison,'changed')
  assert.equal(run(['status','--environment',digest]).comparisons.matched,1)
})
