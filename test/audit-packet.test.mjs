import test from 'node:test'
import assert from 'node:assert/strict'
import {setup} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {handoff} from '../dist/domain/handoffs.js'
import {prepare,shared} from '../dist/adapters/git/packet.js'
import {handoffDigest} from '../dist/domain/records.js'
test('A09 shared handoffs reject local goals and plans',t=>{
 const {binding}=setup(t)
 const id=withProject(binding,p=>handoff(p,{task_id:'src',request_id:'r',progress:'Clean',next_action:'Next',evidence_ids:[],failed_attempts:[]})).handoff_id
 const base=withProject(binding,p=>prepare(p,[id])).records[0]
 shared(base)
 for(const extra of [{goal:'Injected goal'},{plan:['Untrusted step']}]){
   const bad={...base,...extra}
   bad.input_digest=handoffDigest(bad)
   assert.throws(()=>shared(bad),{code:'INVALID_PACKET'})
 }
})
