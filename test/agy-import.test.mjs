import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { batchSources, buildReconciliationRows } from '../dist/adapters/sessions/batch.js'
import { discover } from '../dist/adapters/sessions/discover.js'
import { migrateSource, readSource, scanSource } from '../dist/adapters/sessions/read.js'
import { enableSync, runSync } from '../dist/adapters/sessions/sync.js'
import { agyScope } from './fixtures/agy-scope.mjs'
import { conversationId } from './fixtures/agy.mjs'

for (const source of ['agy_cli','agy_app']) {
  test(source+' scoped CLI scan and import keep the source unchanged and replay zero new events',t=>{
    const {copy,save,binding,key,root,manifest,home}=agyScope(t)
    const {path,entry,cases}=copy(source)
    save([entry])
    function cli(action,...flags) {
      const result=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session',action,
        '--host','agy','--source',path,'--scope',manifest,...flags],{cwd:root,encoding:'utf8',timeout:8000})
      assert.equal(result.status,0,result.stdout+result.stderr)
      assert.ok(!result.stdout.includes(conversationId))
      assert.doesNotMatch(result.stdout,/EXCLUDED|정렬|transcript.jsonl|verified_finals/)
      return JSON.parse(result.stdout)
    }
    assert.equal(cli('scan','--dry-run').events,2)
    const plan=cli('import','--dry-run')
    assert.equal(plan.added,2)
    assert.deepEqual(readdirSync(home),['bindings.json'])
    assert.equal(cli('import','--apply',plan.digest).added,2)
    assert.equal(cli('import','--dry-run').added,0)
    assert.equal(readFileSync(path,'utf8'),cases.pair)
    const state=checkpoint(binding,key)
    assert.equal(state.cursor.position,0)
    assert.equal(state.parser,undefined)
    assert.deepEqual(showSession(binding,key).events.map(e=>e.role),['user','assistant'])
  })

  test(source+' rejects unmapped, conflicting, stale and unverifiable inputs before writes',async t=>{
    const {copy,save,binding,manifest,home,temp}=agyScope(t)
    const {path,entry,mapping,cases}=copy(source)
    const scan=()=>scanSource(binding,'agy',path,manifest)
    save([entry])
    const plan=await migrateSource(binding,'agy',path,undefined,manifest)
    const duplicate=join(temp,'duplicate.json')
    writeFileSync(duplicate,readFileSync(manifest))
    await assert.rejects(migrateSource(binding,'agy',path,plan.digest,duplicate),{code:'CONFLICT'})
    assert.equal((await readSource(binding,'agy',path,undefined,{entry})).report.terminal_turn,false)
    save([{...entry,conversations:[]}])
    assert.equal((await scan()).reason,'PROJECT_UNKNOWN')
    save([{...entry,conversations:[{...mapping,conversation_id:cases.conflictingProject}]}])
    assert.equal((await scan()).reason,'PROJECT_UNKNOWN')
    for (const field of ['binding_id','project_id']) {
      save([{...entry,conversations:[{...mapping,[field]:cases.conflictingProject}]}])
      assert.equal((await scan()).reason,'PROJECT_MISMATCH')
    }
    save([{...entry,conversations:[{...mapping,verified_finals:[]}]}])
    assert.equal((await scan()).reason,'AGY_REAPPROVAL_REQUIRED')
    save([{...entry,root:path}])
    await assert.rejects(migrateSource(binding,'agy',path,plan.digest,manifest),{code:'CONFLICT'})
    writeFileSync(path,cases.pair+'{')
    assert.equal((await scan()).reason,'AGY_INCOMPLETE_TURN')
    assert.deepEqual(readdirSync(home),['bindings.json'])
  })
}

test('AGY discovery visits only the approved product layout and rejects hardlinks and unknown parents',async t=>{
  const {copy,save,binding,manifest,temp}=agyScope(t)
  const {path,entry,mapping,cases}=copy('agy_cli')
  const other=join(dirname(path),'other.jsonl')
  writeFileSync(other,cases.pair)
  writeFileSync(join(entry.root,'private.db'),'excluded')
  save([entry])
  assert.deepEqual(discover(manifest).candidates.map(c=>c.path),[path])
  assert.equal((await scanSource(binding,'agy',other,manifest)).reason,'UNSUPPORTED_SOURCE')
  save([{...entry,source:'agy_app'}])
  assert.equal((await scanSource(binding,'agy',path,manifest)).reason,'UNSUPPORTED_SOURCE')
  mapping.root_conversation_id=cases.conflictingProject
  save([entry])
  const child=await batchSources(binding,manifest)
  assert.equal(child.sources.agy_cli.child_files,1)
  assert.equal(child.sources.agy_cli.held,1)
  assert.equal(child.sessions[0].reason,'PARENT_UNKNOWN')
  delete mapping.root_conversation_id
  save([entry])
  linkSync(path,join(temp,'alias'))
  assert.equal((await scanSource(binding,'agy',path,manifest)).reason,'UNSAFE_SOURCE')
  assert.equal((await batchSources(binding,manifest)).sessions[0].reason,'UNSAFE_SOURCE')
})

test('AGY batch vetoes every divergent or unverified copy regardless of order and deduplicates identical copies',async t=>{
  const {copy,save,binding,manifest,key,home}=agyScope(t)
  const a=copy('agy_cli'), b=copy('agy_app')
  const batch=digest=>batchSources(binding,manifest,undefined,digest)
  for (const bytes of [a.cases.repeated,a.cases.pair.replace('정렬','검증'),
    a.cases.pair.replace('THINKING_EXCLUDED','OTHER_EXCLUDED'),a.cases.pair]) {
    b.review(bytes)
    if (bytes===a.cases.pair) b.mapping.verified_finals=[]
    for (const entries of [[a.entry,b.entry],[b.entry,a.entry]]) {
      save(entries)
      const result=await batch()
      assert.equal(result.sessions[0].status,'held')
      assert.equal(result.sessions[0].reason,bytes===a.cases.pair?'AGY_REAPPROVAL_REQUIRED':'EVENT_CONFLICT')
      assert.equal((await batch(result.digest)).stored,0)
    }
  }
  assert.deepEqual(readdirSync(home),['bindings.json'])
  delete b.mapping.verified_finals
  b.review(a.cases.pair)
  save([a.entry,b.entry])
  const plan=await batch()
  assert.equal(plan.totals.copies,1)
  assert.equal(plan.totals.new_events,2)
  assert.deepEqual(plan.blocked,{})
  assert.doesNotMatch(JSON.stringify(plan),/EXCLUDED|transcript.jsonl|verified_finals/)
  assert.equal((await batch(plan.digest)).stored,1)
  const rerun=await batch()
  assert.equal(buildReconciliationRows(plan,rerun).totals.rerun_new,0)
  const before=checkpoint(binding,key)
  writeFileSync(b.path,b.cases.truncated)
  const held=await batch()
  assert.equal((await batch(held.digest)).stored,0)
  assert.deepEqual(checkpoint(binding,key),before)
})

test('legacy AGY scopes cannot silently acquire conversation approvals',async t=>{
  const {copy,save,binding,manifest}=agyScope(t)
  const {entry}=copy('agy_cli')
  save([{source:entry.source,root:entry.root}])
  const plan=enableSync(binding,manifest)
  enableSync(binding,manifest,plan.digest)
  assert.equal((await batchSources(binding,manifest)).totals.selected,0)
  save([entry])
  assert.equal(enableSync(binding,manifest).expansion.expanded,true)
  await assert.rejects(runSync(binding),{code:'SCOPE_CHANGED'})
  assert.throws(()=>enableSync(binding,manifest,plan.digest),{code:'CONFLICT'})
})

test('AGY rejects linked product roots and data-home transcripts before reading bodies',async t=>{
  const {copy,binding,manifest,save,temp,home}=agyScope(t)
  const a=copy('agy_cli')
  const alias=join(temp,'alias','antigravity-cli')
  mkdirSync(dirname(alias))
  symlinkSync(a.entry.root,alias,process.platform==='win32'?'junction':'dir')
  for (const root of [alias,join(home,'antigravity-cli')]) {
    const entry={...a.entry,root}
    const path=a.path.replace(a.entry.root,root)
    if (root!==alias) {
      mkdirSync(dirname(path),{recursive:true})
      writeFileSync(path,a.cases.pair)
    }
    save([entry])
    let bytes=0
    await assert.rejects(readSource(binding,'agy',path,undefined,{entry},n=>bytes+=n),{code:'UNSAFE_SOURCE'})
    assert.equal(bytes,0)
    assert.equal((await batchSources(binding,manifest)).totals.selected,0)
    enableSync(binding,manifest,enableSync(binding,manifest).digest)
    assert.equal((await runSync(binding)).metrics.read_bytes,0)
  }
})

test('AGY holds the entire file for a late invalid row and never advances the checkpoint',async t=>{
  const {copy,binding,manifest,save,key}=agyScope(t)
  const a=copy('agy_app')
  save([a.entry])
  enableSync(binding,manifest,enableSync(binding,manifest).digest)
  await runSync(binding)
  const before=checkpoint(binding,key)
  a.review(a.cases.repeated+JSON.stringify({type:'UNKNOWN'})+'\n')
  assert.equal((await migrateSource(binding,'agy',a.path,undefined,manifest)).reason,'INVALID_ROW')
  const batch=await batchSources(binding,manifest)
  assert.equal(batch.sessions[0].reason,'INVALID_ROW')
  assert.equal((await batchSources(binding,manifest,undefined,batch.digest)).stored,0)
  assert.equal((await runSync(binding)).held,1)
  assert.deepEqual(checkpoint(binding,key),before)
})
