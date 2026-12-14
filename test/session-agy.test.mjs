import assert from 'node:assert/strict'
import test from 'node:test'
import { agyPublicTurn, agyReadPolicy, agySource, completeJsonl, parserContext, selectEvents } from '../dist/domain/session.js'
import { agyCases, agyFixture } from './fixtures/agy.mjs'

const project='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

for (const source of agySource.options) {
  const cases=agyCases(source,project)
  const {expected}=agyFixture(source,project)
  const rows=jsonl=>jsonl.trimEnd().split('\n').map(line=>JSON.parse(line))
  test(source+' JSONL separates observed row keys from normalized session events',()=>{
    const wire=rows(cases.repeated)
    assert.deepEqual(wire.map(row=>row.step_index),[0,1,2,3])
    assert.deepEqual(wire.map(row=>row.created_at),expected.events.map(e=>e.observed_at))
    assert.deepEqual(wire.map(row=>row.source),['USER_EXPLICIT','MODEL','USER_EXPLICIT','MODEL'])
    for (const row of wire) {
      for (const key of ['origin','order','hasTools','project_id','visibility','verifiedPublicFinal']) {
        assert.equal(Object.hasOwn(row,key),false)
      }
    }
    const [user,reply]=wire
    const content=user.content.trimStart().replace('\n<ADDITIONAL_METADATA>', '<ADDITIONAL_METADATA>')
    const bodies=agyPublicTurn({...user,content:content+'TAIL_EXCLUDED'},reply,true)
    assert.deepEqual(bodies,{user:expected.events[0].body,assistant:expected.events[1].body})
  })
  test(source+' requires verified finality and exposes only request and response bodies',()=>{
    const [user,reply]=rows(cases.pair)
    assert.deepEqual(agyPublicTurn(user,reply,true),{
      user:expected.events[0].body,assistant:expected.events[1].body
    })
    for (const [name,input] of Object.entries(cases.ambiguous)) {
      const [question,candidate]=rows(input)
      assert.equal(agyPublicTurn(question,candidate,false),undefined,name)
    }
    for (const [name,input] of Object.entries(cases.invalid)) {
      const pair=rows(input)
      assert.equal(agyPublicTurn(pair.at(-2),pair.at(-1),true),undefined,name)
    }
  })

  test(source+' truncated reply stays pending and mixed project events fail selection',()=>{
    const {complete,pending}=completeJsonl(Buffer.from(cases.truncated))
    assert.ok(pending>0)
    assert.deepEqual(rows(complete.toString()),rows(cases.pair).slice(0,1))
    const events=[expected.events[0],{...expected.events[1],project_id:cases.conflictingProject}]
    const cursor={format:'jsonl',position:0,fingerprint:'a'.repeat(64)}
    assert.throws(()=>selectEvents(project,{...expected,events,cursor}),{code:'UNBOUND'})
  })
}

test('AGY sources share public event keys across copies and preserve repeated turns',()=>{
  assert.deepEqual(agySource.options,['agy_cli','agy_app'])
  const [cli,app]=agySource.options.map(source=>{
    const {expected}=agyFixture(source,project)
    const cursor={format:'jsonl',position:0,fingerprint:'a'.repeat(64)}
    return selectEvents(project,{...expected,cursor})
  })
  assert.equal(cli.host,'agy')
  assert.deepEqual(cli.events,app.events)
  assert.equal(new Set(cli.events.map(e=>e.event_key)).size,4)
  assert.deepEqual(cli.events.map(e=>e.role),['user','assistant','user','assistant'])
  assert.ok(cli.events.every(e=>e.masking==='clear' && !e.parent_session_key))
})

test('AGY full reconciliation cannot reuse the incremental parser context',()=>{
  assert.deepEqual(agyReadPolicy,{
    append_only:'NOT_VERIFIED',full_reconcile:'ENABLED',incremental_offset:'DISABLED'
  })
  const context={version:1,session_key:'a'.repeat(64),child:false,unknown_parent:false,
    finished:true,calls:{},seen_complete:true}
  assert.ok(parserContext.safeParse({...context,host:'codex'}).success)
  assert.equal(parserContext.safeParse({...context,host:'agy'}).success,false)
})
