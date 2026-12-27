import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './fixtures/session-adapters.mjs'
import {setup,item} from './auto-setup.mjs'

import {withQuery} from '../dist/store/recall-index.js'

import {check} from '../dist/domain/check.js'

import {recall} from '../dist/retrieval/query.js'

import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
test('D16 matching label does not shadow failures',t=>{
 const {binding,root}=fixture(t)
 const watched=join(root,'watched.js')
 writeFileSync(watched,'1')
 const record=(exit,label)=>check(binding,'T',[watched],[process.execPath,'-e','process.exit('+exit+')'],undefined,label).evidence_id
 record(1,'unit')
 for(let i=0;i<12;i++)record(0,'failed')
 withQuery(binding,p=>{
   for(const query of ['failure','unit']) assert.ok(recall(p,{query}).evidence.some(r=>r.observed==='failed'))
 })
})
