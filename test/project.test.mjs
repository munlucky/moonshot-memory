import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, rmSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { requestId } from '../dist/domain/records.js'
import { fixture, input } from './fixtures/project.mjs'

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
