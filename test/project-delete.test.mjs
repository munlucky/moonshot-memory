import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, input } from './fixtures/project.mjs'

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
