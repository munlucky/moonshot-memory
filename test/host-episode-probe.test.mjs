import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkInventory, expectedNames } from '../research/host-discovery.mjs'
import { verifyDecision, verifyForeignEpisode } from '../research/codex-probe.mjs'

const legacy = ['memory_handoff','memory_propose','memory_read','memory_recall','memory_resume']
const tool = 'memory_episode_v1'
const current = [...legacy,tool]

test('default discovery requires all six moonmem tools, only Codex requires exact equality',()=>{
  assert.deepEqual(expectedNames(true),legacy)
  assert.deepEqual(expectedNames(),[...current].sort())
  for (const host of ['codex','claude']) {
    checkInventory(host,current)
    for (const missing of current)
      assert.throws(()=>checkInventory(host,current.filter(n=>n!==missing)),assert.AssertionError)
  }
  checkInventory('claude',[...current,'extra'])
  assert.throws(()=>checkInventory('codex',[...current,'extra']),assert.AssertionError)
})

const checkId = 'failed-check'
const summary = {
  schema_version:1,task_id:'T1',result:'failed',checks:[{id:checkId,observed:'failed'}],
  source_ids:['a'.repeat(64)]
}

function fixture(id,episode=summary) {
  const calls = []
  const call = async (name,args)=>{
    calls.push([name,args])
    if (name==='memory_recall') return {wiki:id?[{id}]:[]}
    if (name==='memory_read') return {records:[{id},{id:checkId}]}
    if (name===tool) return episode
    throw Error('unexpected tool')
  }
  return {call,calls}
}

test('pending decision stops at recall, approval and correction use only the current wiki reference',async ()=>{
  const pending = fixture()
  await verifyDecision(pending.call,undefined,checkId)
  assert.deepEqual(pending.calls,[['memory_recall',{query:'임시보관'}]])
  for (const id of ['approved','corrected']) {
    const {call,calls} = fixture(id)
    const recalled = await verifyDecision(call,id,checkId)
    assert.equal(recalled,id)
    assert.deepEqual(calls,[
      ['memory_recall',{query:'임시보관'}],
      ['memory_read',{ids:[id,checkId]}],
      [tool,{record_ids:[id]}]
    ])
    await verifyForeignEpisode(async (name,args)=>{
      assert.deepEqual([name,args],calls[2])
      throw Error(tool+' INVALID_REFERENCE')
    },recalled)
  }
  const stale = fixture('approved')
  await assert.rejects(verifyDecision(stale.call,'corrected',checkId),/unexpected approved wiki/)
  assert.equal(stale.calls.length,1)
})

test('reject mismatched episode, failed check or source without printing record contents',async ()=>{
  for (const patch of [
    {schema_version:2},{task_id:'other'},{result:'passed'},
    {checks:[]},{checks:[...summary.checks,...summary.checks]},
    {checks:[{id:'other',observed:'failed'}]},{checks:[{id:checkId,observed:'passed'}]},
    {source_ids:undefined},{source_ids:[]},{source_ids:['']},{source_ids:['one','two']}
  ]) {
    const {call} = fixture('approved',{...summary,...patch})
    await assert.rejects(verifyDecision(call,'approved',checkId),/episode/)
  }
})

test('foreign lookup requires INVALID_REFERENCE, local errors propagate',async ()=>{
  await assert.rejects(verifyForeignEpisode(async ()=>summary,'corrected'),assert.AssertionError)
  const denied = async ()=>{ throw Error(tool+' UNBOUND') }
  await assert.rejects(verifyForeignEpisode(denied,'corrected'),assert.AssertionError)
  const {call} = fixture('approved')
  await assert.rejects(verifyDecision((name,args)=>name===tool?denied():call(name,args),
    'approved',checkId),/UNBOUND/)
})
