import assert from 'node:assert/strict'
import test from 'node:test'
import { Agy } from '../dist/adapters/sessions/agy.js'
import { Fault } from '../dist/domain/records.js'
import { agySource, localKey, selectEvents } from '../dist/domain/session.js'
import { agyCases, agyFixture, conversationId } from './fixtures/agy.mjs'

const project_id='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const binding={project_id}
const key=localKey(project_id,'agy',conversationId)
const rows=input=>input.trimEnd().split('\n').map(line=>JSON.parse(line))
function parse(input,pending=0) {
  const parser=new Agy(binding,conversationId)
  for (const row of input) parser.accept(row)
  return parser.result(pending)
}

for (const source of agySource.options) {
  const cases=agyCases(source,project_id)
  const [user,reply,next,last]=rows(cases.repeated)
  const {expected}=agyFixture(source,project_id)

  test(source+' preserves repeated utterances without private fields or parser offsets',()=>{
    const parsed=parse(rows(cases.repeated))
    assert.deepEqual(parsed.events,expected.events)
    assert.equal(parsed.session_key,key)
    assert.equal(parsed.terminal_turn,false)
    assert.equal(parsed.parser,undefined)
    assert.equal(parsed.duplicates,0)
    assert.equal(parsed.ignored,0)
    assert.doesNotMatch(JSON.stringify(parsed),/EXCLUDED|thinking|tokens|tool_calls|METADATA/)
    const selected=selectEvents(project_id,{...expected,events:parsed.events,
      cursor:{format:'jsonl',position:0,fingerprint:'0'.repeat(64)}})
    assert.equal(new Set(selected.events.map(e=>e.event_key)).size,4)
    assert.ok(selected.events.every(e=>!e.parent_session_key && !e.parent_event_key))
  })

  test(source+' keeps intermediate text and skips tools, system, checkpoints and generic output',()=>{
    const {system,tool,checkpoint,generic}=cases.privateRows
    const input=[system,user,{...reply,content:'progress'},tool,checkpoint,generic,reply]
      .map((row,i)=>({...row,step_index:i,created_at:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()}))
    const parsed=parse(input)
    assert.equal(parsed.ignored,4)
    assert.deepEqual(parsed.events.map(e=>e.body),[expected.events[0].body,'progress',reply.content])
    assert.doesNotMatch(JSON.stringify(parsed),/EXCLUDED/)
  })

  test(source+' saves unpaired public utterances without claiming finality',()=>{
    for (const input of [[user],[user,next],[user,reply,next],[user,reply,last]]) {
      const parsed=parse(input)
      assert.equal(parsed.events.length,input.length)
      assert.equal(parsed.terminal_turn,false)
    }
    assert.throws(()=>parse([user,reply],1),{code:'AGY_INCOMPLETE_TURN'})
  })

  test(source+' rejects unobserved rows and malformed requests',()=>{
    for (const [name,input] of Object.entries(cases.invalid)) {
      assert.throws(()=>parse(rows(input)),Fault,name)
    }
    for (const content of [
      '<USER_REQUEST> </USER_REQUEST><ADDITIONAL_METADATA></ADDITIONAL_METADATA>',
      user.content+'<USER_REQUEST>',user.content+'</USER_REQUEST>',
      user.content.replace('</ADDITIONAL_METADATA>',''),
      user.content.replace('<USER_REQUEST>','<USER_REQUEST><ADDITIONAL_METADATA>'),
      user.content.replace('<USER_REQUEST>','<USER_REQUEST><environment_context>')
    ]) {
      const pair=[{...user,content},reply]
      assert.throws(()=>parse(pair),Fault)
    }
    for (const row of [{type:'UNKNOWN'},{step_index:1.5},{created_at:'2026-02-30T00:00:01Z'},
      {created_at:'2026-01-01T00:00:01+00:00'},{truncated_fields:'content'},
      {content:'ok<ADDITIONAL_METADATA>PRIVATE_SENTINEL</ADDITIONAL_METADATA>'},
      {tool_calls:[]},{source:'SYSTEM'},{status:'RUNNING'},{rootConversationId:conversationId}])
      assert.throws(()=>parse([user,{...reply,...row}]),{code:'INVALID_ROW'})
  })

  test(source+' accepts private DONE ERROR RUNNING while keeping public rows strict',()=>{
    for (const row of Object.values(cases.privateRows)) {
      for (const status of ['DONE','ERROR','RUNNING']) {
        const hidden={...row,status,step_index:1,created_at:reply.created_at,
          content:'PRIVATE_EXCLUDED',truncated_fields:['content'],error:'ERROR_EXCLUDED'}
        const parsed=parse([user,hidden,last])
        assert.deepEqual(parsed.events,[expected.events[0],expected.events[3]])
        assert.equal(parsed.ignored,1)
        assert.throws(()=>parse([user,reply,hidden]),{code:'AGY_STEP_ORDER'})
      }
      assert.throws(()=>parse([user,{...row,step_index:1,status:'UNKNOWN'}]),{code:'INVALID_ROW'})
    }
    for (const status of ['ERROR','RUNNING']) {
      assert.throws(()=>parse([{...user,status},reply]),{code:'INVALID_ROW'})
      assert.throws(()=>parse([user,{...reply,status}]),{code:'INVALID_ROW'})
    }
  })

  test(source+' checks order before excluding truncated, mixed and error rows',()=>{
    const {generic}=cases.privateRows
    for (const row of cases.excluded) {
      const hidden={...row,step_index:1,created_at:reply.created_at}
      const parsed=parse([user,hidden,last])
      assert.deepEqual(parsed.events,[expected.events[0],expected.events[3]])
      assert.equal(parsed.ignored,1)
      assert.throws(()=>parse([user,reply,hidden,last]),{code:'AGY_STEP_ORDER'})
    }
    assert.throws(()=>parse([user,generic,reply]),{code:'AGY_STEP_ORDER'})
    assert.throws(()=>parse([user,{...generic,created_at:'2026-01-01T00:00:03.000001Z'},last]),{code:'AGY_TIME_ORDER'})
    assert.throws(()=>parse([]),{code:'AGY_MISSING_USER'})
  })
}
