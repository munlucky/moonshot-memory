import assert from 'node:assert/strict'
import test from 'node:test'
import {join} from 'node:path'
import {syncBuiltinESMExports} from 'node:module'
import fs,{mkdirSync,utimesSync} from 'node:fs'
import {fixture,lines} from '../test/fixtures/session-adapters.mjs'
import {makeCard} from '../dist/adapters/sessions/make-card.js'
import {enableSync} from '../dist/adapters/sessions/sync-state.js'
import {setAuto} from '../dist/store/auto-loop.js'
import {loadCards} from '../dist/store/work-card.js'
import {readUsage} from '../dist/store/usage-log.js'
async function runCards(t,fail){
 const {temp,root,binding,file}=fixture(t)
 const logs=join(temp,'logs')
 mkdirSync(logs)
 const scope=file('scope.json',JSON.stringify([{source:'claude',root:logs}]))
 enableSync(binding,scope,enableSync(binding,scope).digest)
 setAuto(true)
 const calls=[]
 for(let i=0;i<11;i++){
   const id='card'+i, when=new Date(Date.now()-(10+i)*60000)
   const path=file('logs/'+id+'.jsonl',lines(['user','assistant'].map(type=>({
     type,uuid:id+type,cwd:root,sessionId:id,timestamp:when.toISOString(),
     message:{role:type,content:type==='user'?'Document '+id:'Finished.',stop_reason:'end_turn'}
   }))))
   utimesSync(path,when,when)
 }
 const invoke=async ok=>makeCard(binding,{execHost:(_host,_sys,body)=>{
   const goal=body.match(/Document card\d+/)[0]
   calls.push(goal)
   return {ok,limit:false,cost_usd:0,text:JSON.stringify({goal,goal_quote:goal,next:['Continue notes.']})}
 }})
 if(fail) await invoke(false)
 // Advance the injected clock by 61 minutes, within the 24 h window.
 const real=Date.now
 Date.now=()=>real()+61*60000
 try{for(let i=0;i<13;i++) await invoke(true)}finally{Date.now=real}
 const s=loadCards(binding)
 return {s,calls,binding,root,invoke}
}
test('D08 failed calls consume card budget',async t=>{
 const {s,calls,binding}=await runCards(t,true)
 assert.equal(s.made.length,calls.length)
 assert.ok(calls.length<=12)
 assert.equal(readUsage(binding.project_id).length,calls.length)
})
test('D09 retained positions outlive the ten visible cards',async t=>{
 const {s,calls}=await runCards(t,false)
 assert.equal(s.cards.length,10)
 assert.equal(calls.length,11)
 assert.equal(new Set(calls).size,11)
})
test('A11 skip files already checkpointed and read before opening transcripts',async t=>{
 const {invoke}=await runCards(t,false)
 const open=fs.openSync
 let opened=0
 fs.openSync=function(path,...args){
   if(String(path).endsWith('.jsonl')) opened++
   return open(path,...args)
 }
 syncBuiltinESMExports()
 try{await invoke(true)}finally{fs.openSync=open;syncBuiltinESMExports()}
 assert.equal(opened,0)
})
