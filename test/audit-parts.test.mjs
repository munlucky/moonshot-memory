import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture,lines,meta,stop,response} from '../test/fixtures/session-adapters.mjs'
import {migrateSource} from '../dist/adapters/sessions/read.js'
import {showSession} from '../dist/store/sessions.js'
import {screenParts} from '../dist/domain/screen.js'
import {loadStoredSessionsForExtraction} from '../dist/store/session-extract-bridge.js'
test('D04 D05 long turn is masked before splitting and keeps tool order',async t=>{
 const {binding,root,file}=fixture(t)
 const fake='SAMPLE'+'VALUE123'
 const label='password='
 const body='a'.repeat(30000-label.length-1)+' '+label+fake+' '+'b'.repeat(31000)
 const source=file('test.jsonl',lines([meta(root),
   {type:'event_msg',payload:{type:'user_message',message:body}},
   response({type:'function_call',name:'inspect',call_id:'c'}),
   {type:'event_msg',payload:{type:'agent_message',message:'Answer.'}},stop]))
 const run=d=>migrateSource(binding,'codex',source,d)
 const plan=await run()
 const res=await run(plan.digest)
 const rows=showSession(binding,res.session_key).events
 assert.deepEqual(rows.map(e=>e.role),['user','user','tool','assistant'])
 assert.ok(res.masked>0)
 assert.ok(!rows.some(e=>e.body?.includes(fake)))
 assert.ok(!loadStoredSessionsForExtraction(binding)[0].events.some(e=>e.body.includes(fake)))
 assert.equal((await run()).added,0)
})

test('D04 masks every slice of a value even across a newline',()=>{
 const value='SAMPLE'+'VALUE123'
 for (const name of ['password=', 'password=\n']) {
   const body=name+value+' end'
   for(let i=1;i<name.length+value.length;i++){
     const parts=screenParts([body.slice(0,i),body.slice(i)])
     assert.doesNotMatch(parts.map(p=>p.body).join(''),/SAMPLE|VALUE123/)
     assert.ok(parts.flatMap(p=>p.masks).length)
   }
 }
})

import {readSource} from '../dist/adapters/sessions/read.js'
import {storeSession,previewSession} from '../dist/store/sessions.js'
test('D04 D05 earlier split copies still match without exposing the second fragment',async t=>{
 const {binding,root,file}=fixture(t)
 const secret='SAMPLE'+'VALUE123'
 const body='a'.repeat(29990)+' password='+secret+' '+'b'.repeat(31000)
 const source=file('old.jsonl',lines([meta(root),
   {type:'event_msg',payload:{type:'user_message',message:body}},
   response({type:'function_call',name:'inspect',call_id:'c'}),
   {type:'event_msg',payload:{type:'agent_message',message:'Answer.'}},stop]))
 const {batch}=await readSource(binding,'codex',source)
 const legacy=batch.events.map(({continuation,legacy_index,...event})=>event)
 const old=storeSession(binding,{...batch,events:[legacy[0],legacy[2],legacy[1],legacy[3]]})
 assert.equal(previewSession(binding,batch).added,0)
 assert.doesNotMatch(JSON.stringify(showSession(binding,old.session_key,2,1)),new RegExp(secret))
})
