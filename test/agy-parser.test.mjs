import assert from 'node:assert/strict'
import test from 'node:test'
import { Agy, agyTurnKey } from '../dist/adapters/sessions/agy.js'
import { Fault } from '../dist/domain/records.js'
import { agySource, localKey, selectEvents } from '../dist/domain/session.js'
import { agyCases, agyFixture, conversationId } from './fixtures/agy.mjs'

const project_id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const binding={project_id}
const key=localKey(project_id,'agy',conversationId)
const rows=input=>input.trimEnd().split('\n').map(line=>JSON.parse(line))
// Synthetic external verification only. No host row can provide this set.
const evidence=(...pairs)=>new Set(pairs.map(([u,r])=>agyTurnKey(key,u,r)))
function parse(input,verified,pending=0,id=conversationId) {
  const parser=new Agy(binding,id,verified)
  for (const row of input) parser.accept(row)
  return parser.result(pending)
}

for (const source of agySource.options) {
  const cases=agyCases(source,project_id)
  const [user,reply,next,last]=rows(cases.repeated)
  const {expected}=agyFixture(source,project_id)
  const first=evidence([user,reply])

  test(source+' verifies each repeated pair without emitting private fields or parser offsets',()=>{
    const parsed=parse(rows(cases.repeated),evidence([user,reply],[next,last]))
    assert.deepEqual(parsed.events,expected.events)
    assert.equal(parsed.session_key,key)
    assert.equal(parsed.terminal_turn,true)
    assert.equal(parsed.parser,undefined)
    assert.equal(parsed.duplicates,0)
    assert.equal(parsed.ignored,0)
    assert.doesNotMatch(JSON.stringify(parsed),/EXCLUDED|thinking|tokens|tool_calls|METADATA/)
    const selected=selectEvents(project_id,{...expected,events:parsed.events,
      cursor:{format:'jsonl',position:0,fingerprint:'0'.repeat(64)}})
    assert.equal(new Set(selected.events.map(e=>e.event_key)).size,4)
    assert.ok(selected.events.every(e=>!e.parent_session_key && !e.parent_event_key))
  })

  test(source+' ignores intermediate text, tools, system, checkpoints and generic output',()=>{
    const [system]=rows(cases.invalid.systemOnly)
    const hidden=['toolCall','checkpoint','generic'].map(name=>rows(cases.invalid[name])[1])
    const input=[system,user,{...reply,content:'INTERMEDIATE_EXCLUDED'},...hidden,reply]
      .map((row,i)=>({...row,step_index:i,created_at:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()}))
    const verified=evidence([input[1],input.at(-1)])
    const parsed=parse(input,verified)
    assert.equal(parsed.ignored,5)
    assert.deepEqual(parsed.events.map(e=>e.body),expected.events.slice(0,2).map(e=>e.body))
    assert.doesNotMatch(JSON.stringify(parsed),/EXCLUDED/)
    assert.throws(()=>parse(input,evidence([input[1],input[2]])),{code:'AGY_FINAL_UNVERIFIED'})
  })

  test(source+' no result for unverified finals, changed evidence, partial bytes or later unfinished turns',()=>{
    for (const input of Object.values(cases.ambiguous))
      assert.throws(()=>parse(rows(input)),{code:'AGY_FINAL_UNVERIFIED'})
    for (const input of [
      [user,{...reply,content:'different'}],[{...user,content:user.content+'x'},reply],
      [user,{...reply,step_index:3}],[user,reply,next,last],rows(cases.ambiguous.intermediate)
    ]) assert.throws(()=>parse(input,first),{code:'AGY_FINAL_UNVERIFIED'})
    assert.throws(()=>parse([user,reply],first,0,'another-session'),{code:'AGY_FINAL_UNVERIFIED'})
    assert.throws(()=>parse([user,reply],first,1),{code:'AGY_INCOMPLETE_TURN'})
    assert.throws(()=>parse([user,reply,next],first),{code:'AGY_INCOMPLETE_TURN'})
    assert.throws(()=>parse([user,reply,{...rows(cases.invalid.checkpoint)[1],
      step_index:2}],first),{code:'AGY_INCOMPLETE_TURN'})
  })

  test(source+' rejects unobserved rows and malformed requests even with synthetic evidence',()=>{
    for (const [name,input] of Object.entries(cases.invalid)) {
      const pair=rows(input)
      const proof=pair.length===2 && pair[0].content && pair[1].content ? evidence(pair) : first
      assert.throws(()=>parse(pair,proof),Fault,name)
    }
    for (const content of [
      '<USER_REQUEST> </USER_REQUEST><ADDITIONAL_METADATA></ADDITIONAL_METADATA>',
      user.content+'<USER_REQUEST>',user.content+'</USER_REQUEST>',
      user.content.replace('</ADDITIONAL_METADATA>',''),
      user.content.replace('<USER_REQUEST>','<USER_REQUEST><ADDITIONAL_METADATA>'),
      user.content.replace('<USER_REQUEST>','<USER_REQUEST><environment_context>')
    ]) {
      const pair=[{...user,content},reply]
      assert.throws(()=>parse(pair,evidence(pair)),Fault)
    }
    for (const row of [{type:'UNKNOWN'},{step_index:1.5},{created_at:'2026-02-30T00:00:01Z'},
      {created_at:'2026-01-01T00:00:01+00:00'},{truncated_fields:'content'},
      {tool_calls:[]},{source:'SYSTEM'},{status:'RUNNING'},{rootConversationId:conversationId}])
      assert.throws(()=>parse([user,{...reply,...row}],first),{code:'INVALID_ROW'})
  })

  test(source+' checks order and truncation even on excluded rows',()=>{
    const generic=rows(cases.invalid.generic)[1]
    for (const name of ['toolCut','genericCut','error','running'])
      assert.throws(()=>parse([...rows(cases.invalid[name]),last],evidence([user,last])),{code:'INVALID_ROW'})
    assert.throws(()=>parse([user,generic,reply],first),{code:'AGY_STEP_ORDER'})
    assert.throws(()=>parse([user,{...generic,created_at:'2026-01-01T00:00:03.000001Z'},last],
      evidence([user,last])),{code:'AGY_TIME_ORDER'})
    assert.throws(()=>parse([]),{code:'AGY_MISSING_USER'})
  })
}
