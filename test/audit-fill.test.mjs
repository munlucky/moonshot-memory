import test from 'node:test'
import assert from 'node:assert/strict'
import {setup} from './auto-setup.mjs'
import {sessionStatus,showSession} from '../dist/store/sessions.js'
import {fillSession,transaction,restore,rebuildSessions} from '../dist/store/session-index.js'
import {withProject} from '../dist/store/project.js'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
for(const after of [false,true])test('A07 fill recovers interrupted replacement, removed='+after,t=>{
 const {binding,say}=setup(t)
 say('s1',0,'Original message body')
 const id=sessionStatus(binding).sessions[0].session_key
 const {segment_id,seq,collected_at,...rest}=showSession(binding,id).events[0]
 const fresh=new Map([[rest.event_key,{...rest,role:'system',masking:'held',masks:[{type:'private',start:0,end:3}],body:undefined}]])
 const remove=fs.unlinkSync
 let interrupted=false
 fs.unlinkSync=function(path,...args){
   if(String(path).endsWith(segment_id+'.jsonl')){
     if(after) remove(path,...args)
     interrupted=true
     throw new Error('simulated interruption')
   }
   return remove(path,...args)
 }
 syncBuiltinESMExports()
 try{assert.throws(()=>transaction(binding,true,p=>fillSession(p,id,fresh)))}finally{fs.unlinkSync=remove;syncBuiltinESMExports()}
 assert.ok(interrupted)
 transaction(binding,true,p=>restore(p,id))
 withProject(binding,p=>rebuildSessions(p),true)
 assert.equal(showSession(binding,id).events[0].role,'system')
})
