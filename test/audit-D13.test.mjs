import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './fixtures/session-adapters.mjs'
import {setup,item} from './auto-setup.mjs'

import {check} from '../dist/domain/check.js'

import {queryEpisode} from '../dist/adapters/mcp/episode.js'

test('D13 task id containing spaces',t=>{
 const {binding}=fixture(t)
 const task_id='캐시 작업'
 const {evidence_id}=check(binding,task_id,[],[process.execPath,'-e','process.exit(0)'],undefined,'search')
 for(const input of [{task_id},{record_ids:[evidence_id]}]){
   assert.equal(queryEpisode(binding,input).result,'passed')
 }
})
