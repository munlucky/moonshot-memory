import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './fixtures/session-adapters.mjs'
import {setup,item} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {withQuery} from '../dist/store/recall-index.js'

import {handoff,resume,openWork} from '../dist/domain/handoffs.js'

test('handoff branches and task ids',t=>{
 const {binding}=fixture(t)
 const save=(id,prev)=>withProject(binding,p=>handoff(p,{task_id:'one',request_id:id,progress:'open',goal:'My goal '+id,next_action:'Try '+id,evidence_ids:[],...(prev&&{previous_id:prev})}).handoff_id)
 const first=save('parent')
 save('left',first)
 save('right',first)
 withQuery(binding,p=>{
   assert.equal(resume(p,{}).status,'choose_handoff')
   assert.doesNotMatch(openWork(p),/Next: Try/)
   assert.match(openWork(p),/one.*(choose|branch|resume)/is)
 })
})
