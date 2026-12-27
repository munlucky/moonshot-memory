import test from 'node:test'
import assert from 'node:assert/strict'
import {setup} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {propose,review} from '../dist/domain/knowledge.js'
import {check} from '../dist/domain/check.js'
test('D14 later failure invalidates earlier success until retested',t=>{
 const {binding}=setup(t)
 const record=code=>check(binding,'T',[],[process.execPath,'-e','process.exit('+code+')'],undefined,'unit').evidence_id
 const pass=record(0),fail=record(1),retest=record(0)
 const gaps=(evidence_ids)=>withProject(binding,p=>{
  const r=propose(p,{task_id:'T',request_id:'test-'+evidence_ids.length,kind:'lesson',basis:'observed',claim:'The fix was tested.',evidence_ids})
  return review(p,r.proposal_id).missing
 })
 assert.ok(gaps([pass,fail]).length)
 assert.deepEqual(gaps([retest,fail,pass]),[])
})
