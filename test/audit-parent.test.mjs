import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from '../test/fixtures/session-adapters.mjs'
import {withProject} from '../dist/store/project.js'
import {withQuery} from '../dist/store/recall-index.js'
import {handoff,resume,openWork} from '../dist/domain/handoffs.js'
import {recall,recallCurrent} from '../dist/retrieval/query.js'
import {propose,approve,review} from '../dist/domain/knowledge.js'
import {check} from '../dist/domain/check.js'
import {storeSession} from '../dist/store/sessions.js'
import {loadStoredSessionsForExtraction} from '../dist/store/session-extract-bridge.js'
import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
test('D17 handoff reuses request',t=>{
 const {binding}=fixture(t)
 const save=(task_id,request_id,extra)=>withProject(binding,p=>handoff(p,{task_id,request_id,progress:'ongoing',next_action:'Try again',evidence_ids:[],...extra}).handoff_id)
 const first=save('A','first',{goal:'Make alpha'})
 save('A','second',{previous_id:first})
 withProject(binding,p=>p.deleteRecord(first,p.deleteRecord(first).digest))
 assert.equal(save('B','first',{goal:'Make bravo'}),first)
 withQuery(binding,p=>{
   assert.equal(resume(p,{task_id:'A'}).handoffs[0]?.goal,undefined)
   assert.equal(resume(p,{task_id:'B'}).status,'ready')
 })
})
