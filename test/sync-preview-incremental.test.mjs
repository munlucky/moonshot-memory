import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { enableSync, runSync } from '../dist/adapters/sessions/sync.js'
import { sessionStatus } from '../dist/store/sessions.js'
import { completed, fixture, lines, meta, stop } from './fixtures/session-adapters.mjs'

const turn=id=>lines([
  {type:'event_msg',payload:{type:'task_started'}},
  completed({type:'UserMessage',id,content:[{type:'text',text:id}]}),
  stop
])

for (const [scenario,archiveTurn,held] of [
  ['shorter prefix','B',0],
  ['divergent suffix','D',1],
  ['single file',null,0]
]) test('incremental preview matches sync after a shared checkpoint: '+scenario,async t=>{
  const {binding,root,temp,file}=fixture(t)
  const sources=archiveTurn ? ['codex','codex_archive'] : ['codex']
  const scope=sources.map(source=>({source,root:join(temp,source)}))
  const seed=lines([meta(root)])+turn('A')
  for (const entry of scope) {
    mkdirSync(entry.root)
    file(entry.source+'/session.jsonl',seed)
  }
  const manifest=file('scope.json',JSON.stringify(scope))
  enableSync(binding,manifest,enableSync(binding,manifest).digest)
  const initial=await runSync(binding)
  assert.equal(initial.added_events,1)
  assert.equal(initial.held,0)

  appendFileSync(join(temp,'codex','session.jsonl'),turn('B')+turn('C'))
  if (archiveTurn) appendFileSync(join(temp,'codex_archive','session.jsonl'),turn(archiveTurn))
  const before=sessionStatus(binding)
  const preview=await runSync(binding,archiveTurn ? {dryRun:true} : {dryRun:true,interval:'1',cycles:'2'})
  assert.deepEqual(sessionStatus(binding),before)
  if (!archiveTurn) {
    assert.equal(preview.metrics.incremental_reads,2)
    assert.equal(preview.metrics.full_reads,0)
  }
  const live=await runSync(binding)
  assert.equal(live.added_events,2)
  assert.equal(live.held,held)
  assert.equal(preview.added_events,live.added_events)
  assert.equal(preview.held,live.held)
})
