import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { transaction } from '../dist/store/session-index.js'
import { threeHosts } from './fixtures/three-hosts.mjs'
import { agyScope } from './fixtures/agy-scope.mjs'
import { bind } from '../dist/store/bindings.js'
import { check } from '../dist/domain/check.js'
import { showSession } from '../dist/store/sessions.js'
import { localKey } from '../dist/domain/session.js'
import { inputDigest } from '../dist/domain/records.js'
import { enableSync } from '../dist/adapters/sessions/sync.js'

test('start reviews the first run separately and reports approval, interruption and recovery',t=>{
  const {temp,root,home,manifest,save}=agyScope(t)
  const {entries,originals}=threeHosts(temp,root,'start')
  save(entries)
  const cli=(args,exit=0)=>{
    const env={...process.env,MOONSHOT_MEMORY_HOME:home}
    delete env.MOONSHOT_MEMORY_BINDING
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','sync',...args],
      {cwd:root,env,encoding:'utf8',timeout:10000})
    assert.equal(r.status,exit,r.stdout+r.stderr)
    assert.doesNotMatch(r.stdout,/PUBLIC_FIXTURE/)
    return JSON.parse(r.stdout)
  }
  const start=['start','--source',manifest]
  const plan=cli([...start,'--dry-run'])
  assert.equal(plan.first_run,true)
  assert.equal(cli(['status']).state,'disabled')
  assert.equal(cli(['enable','--source',manifest,'--apply',plan.digest],3).code,'CONFLICT')
  const file=entries[0].root
  writeFileSync(file,'{')
  assert.equal(cli([...start,'--apply',plan.digest],3).code,'CONFLICT')
  writeFileSync(file,originals.get(file))
  const first=cli([...start,'--apply',cli([...start,'--dry-run']).digest])
  assert.equal(first.run.added_events,6)
  const saved=cli(['status'])
  assert.equal(saved.schedule.approved,false)
  assert.equal(saved.schedule.execution,'NOT_RUN')
  assert.equal(saved.collection.status,'complete')
  assert.equal(saved.collection.added_events,6)
  assert.equal(saved.derivation.status,'complete')
  const schedule=cli(['schedule','--dry-run'])
  assert.equal(schedule.time,'00:00')
  assert.equal(cli(['scheduled'],3).code,'SCHEDULE_DISABLED')
  assert.equal(cli(['schedule','--apply',plan.digest],3).code,'CONFLICT')
  writeFileSync(file,originals.get(file).split('\n')[0]+'\n')
  cli(['run'])
  const partial=cli(['status'])
  assert.notEqual(partial.collection.status,'complete')
  assert.equal(partial.last_success_at,saved.last_success_at)
  writeFileSync(file,originals.get(file))
  assert.equal(cli(['run']).added_events,0)
  assert.equal(cli(['status']).collection.status,'complete')
  save(entries.slice(1))
  assert.equal(cli(['status']).approval,'reapproval_required')
  assert.equal(cli(['run'],3).code,'SCOPE_CHANGED')
  cli(['pause'])
  assert.equal(cli(['status']).state,'paused')
  assert.equal(cli(['scheduled'],3).code,'SYNC_PAUSED')
})

test('four hosts share a one-shot CLI run with explicit scope, replay and independent stop controls',t=>{
  const {temp,home,root,binding,manifest,save,copy,key}=agyScope(t)
  const env={...process.env,HOME:temp,USERPROFILE:temp,MOONSHOT_MEMORY_HOME:home}
  delete env.MOONSHOT_MEMORY_BINDING
  const main=resolve('dist/cli/main.js')
  const cli=(cwd,status,...args)=>{
    const r=spawnSync(process.execPath,[main,'session',...args],{cwd,env,encoding:'utf8',timeout:10000})
    assert.equal(r.status,status,r.stdout+r.stderr)
    assert.doesNotMatch(r.stdout+r.stderr,/EXCLUDED|transcript\.jsonl|정렬 순서/)
    if (args[0]==='sync') assert.doesNotMatch(r.stdout+r.stderr,/PUBLIC_FIXTURE/)
    return JSON.parse(r.stdout)
  }
  const sync=(...args)=>cli(root,0,'sync',...args)
  const run=()=>sync('run')
  const enable=['enable','--source',manifest]
  const review=()=>sync(...enable,'--dry-run')
  const apply=plan=>sync(...enable,'--apply',plan.digest)
  const task='four-host-check'
  const evidence=check(binding,task,[],[process.execPath,'-e','process.exit(0)'],undefined,'verify').evidence_id
  const {entries,originals}=threeHosts(temp,root,evidence)
  const a=copy('agy_cli'), b=copy('agy_app')
  b.review(a.cases.pair)
  entries.push(a.entry,b.entry)
  save(entries)
  assert.equal(sync('status').state,'disabled')
  assert.equal(cli(root,3,'sync','run').code,'SYNC_DISABLED')
  // Reproduce a mixed pre-v2 approval, including the old per-source hashes.
  for (const file of [a,b]) file.mapping.verified_finals=['a'.repeat(64)]
  save(entries)
  const old=enableSync(binding,manifest)
  enableSync(binding,manifest,old.digest)
  const statePath=join(home,'projects',binding.project_id,'collection','sync-state.json')
  const state=JSON.parse(readFileSync(statePath,'utf8'))
  for (const name of ['agy_cli','agy_app']) {
    state.agy_support[name]=inputDigest('agy full reconcile v1',
      [binding.project_id,binding.binding_id,state.entries.filter(e=>e.source===name)])
    delete state.sources[name].blocked_reason
  }
  writeFileSync(statePath,JSON.stringify(state))
  const legacy=sync('run','--dry-run')
  assert.equal(legacy.added_events,6)
  assert.equal(legacy.metrics.full_reads,3)
  assert.equal(legacy.metrics.read_bytes,[...originals.values()].reduce((n,v)=>n+Buffer.byteLength(v),0))
  for (const name of ['agy_cli','agy_app'])
    assert.equal(legacy.blocked[name],'AGY_REAPPROVAL_REQUIRED')
  // Exercise actual writes on an independent copy of the pre-upgrade state.
  const oldHome=join(temp,'legacy')
  cpSync(home,oldHome,{recursive:true})
  env.MOONSHOT_MEMORY_HOME=oldHome
  const migrated=run()
  assert.equal(migrated.metrics.read_bytes,legacy.metrics.read_bytes)
  assert.equal(migrated.stored_sessions,3)
  assert.equal(migrated.added_events,6)
  assert.deepEqual(migrated.blocked,legacy.blocked)
  assert.equal(run().added_events,0)
  env.MOONSHOT_MEMORY_HOME=home
  for (const file of [a,b]) delete file.mapping.verified_finals
  save(entries)
  const plan=review()
  assert.equal(plan.support_changes.length,2)
  apply(plan)
  assert.equal(sync('status').tracked_files,0)
  const preview=sync('run','--dry-run')
  assert.equal(preview.added_events,8)
  assert.equal(sync('status').tracked_files,0)
  const first=run()
  assert.equal(first.cycles_run,1)
  assert.equal(first.stored_sessions,4)
  assert.equal(first.added_events,8)
  assert.equal(first.boundaries.recovered,1)
  assert.equal(first.boundaries.failed.length,0)
  for (const name of ['codex_jsonl','claude','qwen','agy_cli','agy_app'])
    assert.equal(first.sources[name].synced_sessions,1,name)
  for (const id of [key,...['codex','claude','qwen'].map(h=>localKey(binding.project_id,h,'fixture'))])
    assert.deepEqual(showSession(binding,id).events.map(e=>e.role),['user','assistant'])
  const episode=()=>cli(root,0,'episode','--task',task)
  const before=episode()
  assert.equal(before.goal.text,'PUBLIC_FIXTURE '+evidence)
  assert.deepEqual(before.evidence_ids,[evidence])
  const records=()=>transaction(binding,false,p=>({
    docs:p.db.prepare('SELECT id,kind,digest FROM docs ORDER BY id').all(),
    episodes:p.db.prepare('SELECT episode_id FROM episodes ORDER BY episode_id').all()
  }))
  const initial=records()
  // Same executable, arguments, working directory and environment as the optional scheduler action.
  const replay=run()
  assert.equal(replay.cycles_run,1)
  assert.equal(replay.added_events,0)
  assert.equal(replay.metrics.full_reads,2)
  assert.equal(replay.unchanged_files,3)
  assert.equal(replay.boundaries.recovered,0)
  assert.deepEqual(records(),initial)
  assert.deepEqual(episode(),before)
  const other=join(temp,'other')
  mkdirSync(other)
  assert.equal(cli(other,3,'sync','run').code,'UNBOUND')
  bind(other)
  assert.equal(cli(other,3,'sync','run').code,'SYNC_DISABLED')
  save(entries.slice(0,-1))
  assert.equal(cli(root,3,'sync','run').code,'SCOPE_CHANGED')
  assert.equal(cli(root,3,'sync',...enable,'--apply',plan.digest).code,'CONFLICT')
  apply(review())
  a.review(a.cases.repeated)
  sync('pause')
  assert.equal(cli(root,3,'sync','run').code,'SYNC_PAUSED')
  assert.equal(showSession(binding,key).events.length,2)
  apply(review())
  assert.equal(run().added_events,2)
  assert.deepEqual(records(),initial)
  assert.deepEqual(episode(),before)
  sync('disable')
  assert.equal(cli(root,3,'sync','run').code,'SYNC_DISABLED')
  assert.equal(showSession(binding,key).events.length,4)
  assert.equal(readFileSync(a.path,'utf8'),a.cases.repeated)
  assert.equal(readFileSync(b.path,'utf8'),a.cases.pair)
  for (const [path,data] of originals) assert.equal(readFileSync(path,'utf8'),data)
})
