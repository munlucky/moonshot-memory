import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './fixtures/session-adapters.mjs'

import {storeSession} from '../dist/store/sessions.js'
import {loadStoredSessionsForExtraction} from '../dist/store/session-extract-bridge.js'

test('time offsets',t=>{
 const {binding}=fixture(t)
 const {project_id}=binding
 for(const [session_id,observed_at] of [['older','2026-12-25T10:00:00+09:00'],['newer','2026-12-25T02:00:00Z']]){
   storeSession(binding,{project_id,host:'claude',session_id,start:0,cursor:{format:'jsonl',position:1,fingerprint:'a'.repeat(64)},
    events:[{project_id,role:'user',visibility:'public',observed_at,body:session_id}]})
 }
 assert.equal(loadStoredSessionsForExtraction(binding,{maxSessions:1})[0].events[0].body,'newer')
})
