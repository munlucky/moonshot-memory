import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture} from './fixtures/session-adapters.mjs'
import {withProject} from '../dist/store/project.js'
import {withQuery} from '../dist/store/recall-index.js'

import {recallCurrent} from '../dist/retrieval/query.js'
import {propose,approve,review} from '../dist/domain/knowledge.js'
import {check} from '../dist/domain/check.js'

import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
test('D15 current state with CRLF and LF',t=>{
 const {binding,root}=fixture(t)
 const f=join(root,'test.js')
 writeFileSync(f,'1')
 const pass=check(binding,'T',[f],[process.execPath,'-e','process.exit(0)'],undefined,'unit').evidence_id
 for(const [id,sep] of [['AlphaCase','\r\n'],['BravoCase','\n']]) withProject(binding,p=>{
   const {proposal_id:n}=propose(p,{task_id:'T',request_id:id,kind:'decision',basis:'observed',claim:id+sep+'Second',evidence_ids:[pass]})
   approve(p,n,review(p,n).digest)
 })
 withProject(binding,p=>{
   const save=(request_id,claim,target_id)=>{
     const {proposal_id:n}=propose(p,{task_id:'T',request_id,kind:target_id?'correction':'decision',target_id,basis:'observed',claim,evidence_ids:[pass]})
     return approve(p,n,review(p,n).digest,!!target_id).wiki_id
   }
   save('separate','SeparateCase on Linux',save('original','Other setting on Windows'))
 })
 writeFileSync(f,'2')
 withQuery(binding,p=>{
   for(const query of ['SeparateCase','AlphaCase','BravoCase']){
     const res=recallCurrent(p,{query})
     assert.equal(res.selection,'applied')
     assert.ok(res.withheld.length)
   }
 })
})
