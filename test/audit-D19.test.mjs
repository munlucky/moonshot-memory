import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './fixtures/session-adapters.mjs'

import {withQuery} from '../dist/store/recall-index.js'

import {recall} from '../dist/retrieval/query.js'

import {check} from '../dist/domain/check.js'

import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
test('D19 no retry hint on tie',t=>{
 const {binding,root}=fixture(t)
 const f=join(root,'test.js')
 writeFileSync(f,'1')
 const pass=check(binding,'T',[f],[process.execPath,'-e','process.exit(0)'],undefined,'unit').evidence_id
 check(binding,'T',[],[process.execPath,'-e','process.exit(0)'],undefined,'성공')
 withQuery(binding,p=>assert.equal(recall(p,{query:'오렌지'}).retry_hint??null,null))
})
