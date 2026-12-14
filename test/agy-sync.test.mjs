import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agyScope } from './fixtures/agy-scope.mjs'
import { enableSync, pauseSync, runSync, syncStatus } from '../dist/adapters/sessions/sync.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { Project } from '../dist/store/project.js'

function fixture(t) {
  const f=agyScope(t)
  const {home,binding,manifest,save,temp,root}=f
  const path=join(home,'projects',binding.project_id,'collection','sync-state.json')
  const state=()=>JSON.parse(readFileSync(path,'utf8'))
  function enable(entries) {
    save(entries)
    const plan=enableSync(binding,manifest)
    enableSync(binding,manifest,plan.digest)
    return plan
  }
  function claude() {
    const path=join(temp,'other.jsonl')
    const input=['user','assistant'].map((role,i)=>JSON.stringify({
      timestamp:'2026-01-01T00:00:00Z',type:role,sessionId:'other',uuid:'e'+i,cwd:root,
      message:{role,content:'ordinary message',stop_reason:i?'end_turn':undefined}
    })+'\n').join('')
    writeFileSync(path,input)
    return {source:'claude',root:path}
  }
  return {...f,path,state,enable,claude}
}

test('older approvals block AGY bodies while other sources sync and require a new digest',async t=>{
  const {copy,binding,manifest,enable,claude,state,path}=fixture(t)
  const a=copy('agy_cli')
  const entries=[a.entry,claude()]
  const plan=enable(entries)
  assert.deepEqual(plan.support_changes,[{source:'agy_cli',access:'full_reconcile'}])
  const old=state()
  delete old.agy_support
  writeFileSync(path,JSON.stringify(old))
  const run=await runSync(binding)
  assert.equal(run.added_events,2)
  assert.equal(run.metrics.full_reads,1)
  assert.equal(run.sources.claude.synced_sessions,1)
  assert.equal(run.blocked.agy_cli,'AGY_REAPPROVAL_REQUIRED')
  assert.equal(syncStatus(binding).sources.agy_cli.blocked_reason,run.blocked.agy_cli)
  const preview=enableSync(binding,manifest)
  assert.equal(preview.expansion.expanded,true)
  assert.deepEqual(preview.support_changes,plan.support_changes)
  assert.throws(()=>enableSync(binding,manifest,plan.digest),{code:'CONFLICT'})
  enableSync(binding,manifest,preview.digest)
  assert.equal(syncStatus(binding).blocked.agy_cli,undefined)
  const approved=await runSync(binding)
  assert.equal(approved.unchanged_files,1)
  assert.equal(approved.sources.agy_cli.synced_sessions,1)
  assert.equal(approved.added_events,2)
})

for (const source of ['agy_cli','agy_app']) {
  test(source+' full reads, preview, incomplete suffix and automatic append within the same approval',async t=>{
    const {copy,enable,state,binding,key}=fixture(t)
    const a=copy(source)
    enable([a.entry])
    const before=state()
    const preview=await runSync(binding,{dryRun:true})
    assert.equal(preview.added_events,2)
    assert.deepEqual(state(),before)
    const multiPreview=await runSync(binding,{dryRun:true,interval:'1',cycles:'2'})
    assert.equal(multiPreview.added_events,2)
    assert.deepEqual(state(),before)
    assert.equal((await runSync(binding)).added_events,2)
    const prior=checkpoint(binding,key)
    const repeated=await runSync(binding)
    assert.equal(repeated.added_events,0)
    assert.equal(repeated.metrics.full_reads,1)
    assert.equal(repeated.metrics.read_bytes,Buffer.byteLength(a.cases.pair))
    assert.equal(repeated.metrics.incremental_reads,0)
    assert.equal(repeated.unchanged_files,0)
    writeFileSync(a.path,a.cases.repeated.slice(0,-1))
    const held=await runSync(binding)
    assert.equal(held.held,1)
    assert.equal(held.deferred,0)
    assert.equal(held.metrics.read_bytes,Buffer.byteLength(a.cases.repeated.slice(0,-1)))
    assert.equal(held.sources[source].held_files,1)
    const [file]=Object.values(state().files)
    assert.equal(file.status,'held')
    assert.equal(file.next,2)
    assert.equal(file.reason,'AGY_INCOMPLETE_TURN')
    assert.equal(file.cursor,undefined)
    assert.deepEqual(checkpoint(binding,key),prior)
    a.review(a.cases.repeated)
    assert.equal((await runSync(binding)).added_events,2)
    assert.equal(showSession(binding,key).events.length,4)
    writeFileSync(a.path,a.cases.pair)
    const shorter=await runSync(binding)
    assert.equal(shorter.added_events,0)
    assert.equal(shorter.held,1)
    assert.equal(checkpoint(binding,key).next,4)
    assert.equal(Object.values(state().files)[0].next,4)
  })
}

test('full sync vetoes changed and unreadable copies before storage, in both orders',async t=>{
  const {copy,binding,enable,key}=fixture(t)
  const a=copy('agy_cli'), b=copy('agy_app')
  b.review(a.cases.repeated)
  for (const entries of [[a.entry,b.entry],[b.entry,a.entry]]) {
    enable(entries)
    const result=await runSync(binding)
    assert.equal(result.held,2)
    assert.equal(result.sources.agy_app.last_error,'EVENT_CONFLICT')
    assert.equal(checkpoint(binding,key),undefined)
  }
  b.review(a.cases.pair)
  enable([a.entry,b.entry])
  writeFileSync(b.path,a.cases.truncated)
  assert.equal((await runSync(binding)).added_events,0)
  assert.equal(checkpoint(binding,key),undefined)
  writeFileSync(b.path,a.cases.pair)
  const identical=await runSync(binding)
  assert.equal(identical.metrics.full_reads,2)
  assert.equal(identical.stored_sessions,1)
  assert.equal(identical.added_events,2)
  assert.equal((await runSync(binding)).added_events,0)
})

test('concurrent runs fail closed and pause wins over an in-flight read',async t=>{
  const {copy,binding,enable,claude,state,key}=fixture(t)
  const a=copy('agy_cli')
  enable([a.entry,claude()])
  await runSync(binding)
  const results=await Promise.allSettled([runSync(binding),runSync(binding)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'SYNC_STATE_CHANGED')
  assert.equal(showSession(binding,key).events.length,2)
  a.review(a.cases.repeated)
  enable([a.entry,claude()])
  const pending=runSync(binding)
  pauseSync(binding)
  await assert.rejects(pending,{code:'SYNC_PAUSED'})
  assert.equal(state().status,'paused')
  assert.equal(checkpoint(binding,key).next,2)
})

test('restart reconciles committed L0 after interruption before synchronization state publication',async t=>{
  const {copy,enable,binding,key,state}=fixture(t)
  const a=copy('agy_app')
  enable([a.entry])
  const original=Project.prototype.beginWrite
  let writes=0
  const crash=t.mock.method(Project.prototype,'beginWrite',function(){
    if (++writes===2) throw Error('synthetic interruption')
    return original.call(this)
  })
  await assert.rejects(runSync(binding),{code:'RECOVERY_REQUIRED'})
  crash.mock.restore()
  assert.equal(checkpoint(binding,key).next,2)
  assert.deepEqual(state().files,{})
  assert.equal((await runSync(binding)).added_events,0)
  assert.equal(Object.values(state().files)[0].status,'synced')
  assert.equal(showSession(binding,key).events.length,2)
})

function swapCase(text) {
  return [...text].map(ch=>ch===ch.toLowerCase()?ch.toUpperCase():ch.toLowerCase()).join('')
}

test('sync accepts Windows case-variant manifest path while rejecting different manifest paths and tampered AGY scopes',async t=>{
  const {copy,binding,manifest,enable,claude,temp,key}=fixture(t)
  const a=copy('agy_cli')
  const entries=[a.entry,claude()]
  enable(entries)

  // Negative checks (all platforms): a different manifest path (even with identical bytes) must fail with SCOPE_CHANGED.
  const otherManifest=join(temp,'other-manifest.json')
  writeFileSync(otherManifest,readFileSync(manifest))
  await assert.rejects(runSync(binding,{source:otherManifest}),{code:'SCOPE_CHANGED'})

  // Negative check: tampered AGY product directory casing in manifest root must be rejected.
  const badManifest=join(temp,'bad-agy-manifest.json')
  writeFileSync(badManifest,JSON.stringify([{...a.entry,root:a.entry.root.replace('antigravity-cli','ANTIGRAVITY-CLI')}]))
  assert.throws(()=>enableSync(binding,badManifest),{code:'UNSUPPORTED_SOURCE'})

  const variantManifest=swapCase(manifest)
  assert.notEqual(variantManifest,manifest)
  if (process.platform==='win32') {
    const run=await runSync(binding,{source:variantManifest})
    assert.equal(run.added_events,4)
    assert.equal(run.sources.agy_cli.synced_sessions,1)
    assert.equal(run.sources.claude.synced_sessions,1)
    assert.equal(showSession(binding,key).events.length,2)
  } else {
    await assert.rejects(runSync(binding,{source:variantManifest}),{code:'SCOPE_CHANGED'})
  }
})
