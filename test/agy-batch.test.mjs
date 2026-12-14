import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { check } from '../dist/domain/check.js'
import { inputDigest } from '../dist/domain/records.js'
import { batchSources } from '../dist/adapters/sessions/batch.js'
import { migrateSource, readSource, scanSource } from '../dist/adapters/sessions/read.js'
import { enableSync, reconcileBoundaries, runSync, syncStatus } from '../dist/adapters/sessions/sync.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { agyScope } from './fixtures/agy-scope.mjs'

test('retired hook commands reject input without changing host settings or starting collection',t=>{
  const {temp,root,home}=agyScope(t)
  const dir=join(temp,'.gemini','config')
  mkdirSync(dir,{recursive:true})
  const file=join(dir,'hooks.json')
  const original='{"Stop":[{"name":"unrelated"}]}'
  writeFileSync(file,original)
  for (const args of [['agy-stop',home],['setup','agy','--hook','--dry-run'],['setup','agy','--disable']]) {
    const result=spawnSync(process.execPath,[resolve('dist/cli/main.js'),...args],{
      cwd:root,input:'{"private":"EXCLUDED"}',encoding:'utf8',timeout:8000,
      env:{...process.env,HOME:temp,USERPROFILE:temp}
    })
    assert.equal(result.status,2)
    assert.equal(JSON.parse(result.stdout).code,'INVALID_INPUT')
    assert.doesNotMatch(result.stdout+result.stderr,/EXCLUDED|decision/)
  }
  assert.equal(readFileSync(file,'utf8'),original)
  assert.deepEqual(readdirSync(home),['bindings.json'])
})

for (const source of ['agy_cli','agy_app']) {
  test(source+' v1 mapping never grants body access before v2 approval',async t=>{
    const {copy,binding,save,manifest,home,key}=agyScope(t)
    const {mapping,entry,path}=copy(source)
    const reason='AGY_REAPPROVAL_REQUIRED'
    mapping.verified_finals=['a'.repeat(64)]
    save([entry])
    const old=enableSync(binding,manifest)
    assert.equal(old.blocked[source],reason)
    enableSync(binding,manifest,old.digest)
    const file=join(home,'projects',binding.project_id,'collection','sync-state.json')
    const state=JSON.parse(readFileSync(file,'utf8'))
    state.agy_support[source]=inputDigest('agy full reconcile v1',
      [binding.project_id,binding.binding_id,state.entries])
    delete state.sources[source].blocked_reason
    writeFileSync(file,JSON.stringify(state))
    assert.equal(syncStatus(binding).blocked[source],reason)
    let bytes=0
    await assert.rejects(readSource(binding,'agy',path,undefined,{entry},n=>bytes+=n),{code:reason})
    assert.equal(bytes,0)
    assert.equal((await scanSource(binding,'agy',path,manifest)).reason,reason)
    assert.equal((await migrateSource(binding,'agy',path,undefined,manifest)).reason,reason)
    const batch=await batchSources(binding,manifest)
    assert.equal(batch.sessions[0].reason,reason)
    assert.equal(batch.totals.selected,0)
    const run=await runSync(binding)
    assert.equal(run.metrics.read_bytes,0)
    assert.equal(run.metrics.full_reads,0)
    assert.equal(checkpoint(binding,key),undefined)
    delete mapping.verified_finals
    save([entry])
    await assert.rejects(runSync(binding),{code:'SCOPE_CHANGED'})
    assert.throws(()=>enableSync(binding,manifest,old.digest),{code:'CONFLICT'})
    const plan=enableSync(binding,manifest)
    assert.deepEqual(plan.support_changes,[{source,access:'full_reconcile'}])
    enableSync(binding,manifest,plan.digest)
    assert.equal((await runSync(binding)).added_events,2)
  })

  test(source+' open public sequence imports, batches and syncs without an implicit end',async t=>{
    const {copy,binding,save,manifest,key}=agyScope(t)
    const a=copy(source)
    const id=check(binding,'batch-open',[],[process.execPath,'-e','process.exit(0)'],undefined,'verify').evidence_id
    const [user,reply,next]=a.cases.repeated.trim().split('\n').map(line=>JSON.parse(line))
    user.content=user.content.replace('다음',id+' 다음')
    const put=(...rows)=>a.review(rows.map(r=>JSON.stringify(r)+'\n').join(''))
    put(user)
    save([a.entry])
    const plan=await migrateSource(binding,'agy',a.path,undefined,manifest)
    assert.equal(plan.terminal_turn,false)
    assert.equal((await migrateSource(binding,'agy',a.path,plan.digest,manifest)).added,1)
    put(user,reply)
    const batch=await batchSources(binding,manifest)
    assert.equal(batch.totals.new_events,1)
    assert.equal((await batchSources(binding,manifest,undefined,batch.digest)).stored,1)
    put(user,reply,next)
    enableSync(binding,manifest,enableSync(binding,manifest).digest)
    const options={now:Date.parse(next.created_at)+1,idleMs:60000}
    const run=await runSync(binding,options)
    assert.equal(run.added_events,1)
    assert.equal(run.boundaries.recovered,0)
    assert.equal(reconcileBoundaries(binding,options).recovered,0)
    assert.deepEqual(showSession(binding,key).events.map(e=>e.role),['user','assistant','user'])
    const explicit=reconcileBoundaries(binding,{...options,dryRun:true,
      terminalBySession:new Map([[key,{terminal:true,archived:false}]])})
    assert.equal(explicit.recovered,1)
    assert.equal(explicit.events[0].boundary,'end')
  })
}
