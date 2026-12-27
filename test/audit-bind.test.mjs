import assert from 'node:assert/strict'
import test from 'node:test'
import {join} from 'node:path'
import {mkdirSync} from 'node:fs'
import {Worker,workerData,parentPort} from 'node:worker_threads'
import {fixture} from '../test/fixtures/session-adapters.mjs'
import {bind,registeredBindings} from '../dist/store/bindings.js'
if(workerData) {
 const {path,gate,home}=workerData
 process.env.MOONSHOT_MEMORY_HOME=home
 const signal=new Int32Array(gate)
 parentPort.postMessage('ready')
 Atomics.wait(signal,0,0,15000)
 parentPort.postMessage(bind(path).binding_id)
} else test('D07 simultaneous registrations are all retained',async t=>{
 const {temp}=fixture(t)
 const gate=new SharedArrayBuffer(4)
 const launch=i=>{
   const path=join(temp,'folder'+i)
   mkdirSync(path)
   const w=new Worker(new URL(import.meta.url),{workerData:{path,gate,home:process.env.MOONSHOT_MEMORY_HOME}})
   const ready=new Promise((r,e)=>{w.once('message',r);w.on('error',e)})
   const done=new Promise((r,e)=>{w.on('message',id=>{if(id!=='ready')r(id)});w.on('error',e)})
   return {ready,done}
 }
 const jobs=Array.from({length:4},(_,i)=>launch(i))
 await Promise.all(jobs.map(j=>j.ready))
 const signal=new Int32Array(gate)
 Atomics.store(signal,0,1)
 Atomics.notify(signal,0)
 const ids=await Promise.all(jobs.map(j=>j.done))
 const after=registeredBindings()
 assert.equal(after.filter(b=>ids.includes(b.binding_id)).length,ids.length)
})
