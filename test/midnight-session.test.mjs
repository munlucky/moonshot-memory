import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { localKey, segmentKey } from '../dist/domain/session.js'
import { enableSync } from '../dist/adapters/sessions/sync.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { agyScope } from './fixtures/agy-scope.mjs'
import { conversationId } from './fixtures/agy.mjs'
import { threeHosts } from './fixtures/three-hosts.mjs'

test('manual and midnight CLI runs in independent homes agree across missed days and reapproval',t=>{
  const {temp,root,home,binding,manifest,save,copy,key}=agyScope(t)
  const {entries,originals}=threeHosts(temp,root,'midnight')
  const cli=copy('agy_cli'), app=copy('agy_app')
  entries.push(cli.entry,app.entry)
  save(entries)
  const otherId=cli.cases.conflictingProject
  const otherKey=localKey(binding.project_id,'agy',otherId)
  const other=cli.path.replace(conversationId,otherId)
  mkdirSync(dirname(other),{recursive:true})
  writeFileSync(other,cli.cases.pair)
  const scheduled=join(temp,'scheduled')
  mkdirSync(scheduled)
  // Only the project identity is shared. No approval, session, index or checkpoint is copied.
  copyFileSync(join(home,'bindings.json'),join(scheduled,'bindings.json'))
  const homes=[home,scheduled]
  function inHome(dir,fn) {
    const previous=process.env.MOONSHOT_MEMORY_HOME
    process.env.MOONSHOT_MEMORY_HOME=dir
    try { return fn() } finally { process.env.MOONSHOT_MEMORY_HOME=previous }
  }
  const approve=dir=>inHome(dir,()=>{
    const plan=enableSync(binding,manifest)
    enableSync(binding,manifest,plan.digest)
    return plan
  })
  const main=resolve('dist/cli/main.js')
  const ids=['codex','claude','qwen'].map(host=>localKey(binding.project_id,host,'fixture'))
  function run(dir) {
    const env={...process.env,HOME:temp,USERPROFILE:temp,MOONSHOT_MEMORY_HOME:dir}
    delete env.MOONSHOT_MEMORY_BINDING
    const r=spawnSync(process.execPath,[main,'session','sync','run'],{cwd:root,env,encoding:'utf8',timeout:10000})
    assert.equal(r.status,0,r.stderr+r.stdout)
    assert.doesNotMatch(r.stdout,/EXCLUDED|PUBLIC_FIXTURE|transcript\.jsonl/)
    const report=JSON.parse(r.stdout)
    assert.equal(report.cycles_run,1)
    assert.equal(report.boundaries.recovered,0)
    const state=JSON.parse(readFileSync(join(dir,'projects',binding.project_id,'collection','sync-state.json'),'utf8'))
    const held=Object.values(state.files).filter(f=>f.status==='held').map(f=>[f.source,f.session_key,f.reason])
    const events=inHome(dir,()=>[...ids,key,otherKey].map(id=>{
      if (!checkpoint(binding,id)) return []
      const saved=showSession(binding,id).events
      // Segment hashes include each run's collection time. Verify them locally.
      for (const [hash,group] of Map.groupBy(saved,e=>e.segment_id))
        assert.equal(segmentKey(group),hash)
      return saved.map(({collected_at,segment_id,...event})=>event)
    }))
    return {events,held,added:report.added_events,stored:report.stored_sessions,
      bytes:report.metrics.read_bytes,blocked:report.blocked}
  }
  function compare() {
    const manual=run(home)
    const midnight=run(scheduled)
    assert.deepEqual(midnight,manual)
    return manual
  }

  // Local midnight in Korea is 15:00 UTC. Advance the source history, never the machine clock.
  const midnight=Date.parse('2026-01-02T00:00:00+09:00')
  const [user,reply]=cli.cases.pair.trim().split('\n').map(line=>JSON.parse(line))
  const {tool,system,checkpoint:internal}=cli.cases.privateRows
  const rows=[]
  function add(row,seconds) {
    rows.push({...row,step_index:rows.length,created_at:new Date(midnight+seconds*1000).toISOString()})
    const body=rows.map(r=>JSON.stringify(r)+'\n').join('')
    cli.review(body)
    app.review(body)
    return body
  }
  const initial=add(user,-2)
  const plans=homes.map(approve)
  assert.notEqual(plans[0].digest,plans[1].digest)
  const first=compare()
  assert.deepEqual(first.held,[['agy_cli',otherKey,'PROJECT_UNKNOWN']])
  assert.equal(first.added,7)
  assert.equal(first.stored,4)
  assert.equal(first.bytes,[...originals.values(),initial,initial].reduce((n,s)=>n+Buffer.byteLength(s),0))
  for (const events of first.events.slice(0,3)) assert.deepEqual(events.map(e=>e.role),['user','assistant'])
  assert.deepEqual(first.events[3].map(e=>e.role),['user'])
  assert.deepEqual(first.events[4],[])

  add({...tool,status:'RUNNING',content:'MIXED_EXCLUDED'},-1)
  add({...reply,content:'first'},0)
  add({...system,status:'ERROR',error:'ERROR_EXCLUDED'},1)
  add({...reply,content:'second'},2)
  add({...internal,status:'RUNNING'},86400)
  const final=add({...reply,content:'third'},2*86400+1)
  const catchup=compare()
  assert.equal(catchup.added,3)
  assert.equal(catchup.stored,1)
  assert.equal(catchup.bytes,2*Buffer.byteLength(final))
  assert.deepEqual(catchup.held,first.held)
  const sequence=catchup.events[3]
  assert.deepEqual(sequence.map(e=>[e.seq,e.role,e.body]),[
    [0,'user','다음 확인 항목은 무엇인가요?'],[1,'assistant','first'],
    [2,'assistant','second'],[3,'assistant','third']
  ])
  assert.equal(new Set(sequence.map(e=>e.event_key)).size,4)
  assert.doesNotMatch(JSON.stringify(sequence),/EXCLUDED/)
  assert.ok(Date.parse(sequence[3].observed_at)-Date.parse(sequence[0].observed_at)>2*86400000)
  assert.equal(compare().added,0)

  cli.entry.conversations.push({...cli.mapping,conversation_id:otherId})
  save(entries)
  for (const [i,dir] of homes.entries()) {
    inHome(dir,()=>assert.throws(()=>enableSync(binding,manifest,plans[i].digest),{code:'CONFLICT'}))
    assert.equal(approve(dir).expansion.expanded,true)
  }
  const resumed=compare()
  assert.deepEqual(resumed.held,[])
  assert.equal(resumed.added,2)
  assert.deepEqual(resumed.events.slice(0,4),catchup.events.slice(0,4))
  assert.deepEqual(resumed.events[4].map(e=>e.role),['user','assistant'])
  assert.equal(compare().added,0)
  for (const [path,data] of originals) assert.equal(readFileSync(path,'utf8'),data)
  assert.equal(readFileSync(other,'utf8'),cli.cases.pair)
})
