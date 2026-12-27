import assert from 'node:assert/strict'
import test from 'node:test'
import {fixture,lines} from '../test/fixtures/session-adapters.mjs'
import {join,dirname} from 'node:path'
import {mkdirSync,readFileSync} from 'node:fs'
import {approveAgyConversations} from '../dist/adapters/sessions/agy-onboarding.js'
import {batchSources} from '../dist/adapters/sessions/batch.js'
test('D20 batch approval preserves existing parent',async t=>{
 const {binding,temp,file}=fixture(t)
 const {project_id,binding_id}=binding
 const [one,two,parent]=[1,2,3].map(x=>'a0000000-0000-4000-8000-00000000000'+x)
 const root=join(temp,'antigravity-cli','brain')
 for(const id of [one,two]){
   const name=join('antigravity-cli','brain',id,'.system_generated','logs','transcript.jsonl')
   mkdirSync(dirname(join(temp,name)),{recursive:true})
   file(name,JSON.stringify({step_index:0,created_at:'2026-01-01T00:00:00Z',status:'DONE',type:'USER_INPUT',
    source:'USER_EXPLICIT',content:'<USER_REQUEST>Text</USER_REQUEST><ADDITIONAL_METADATA></ADDITIONAL_METADATA>'})+'\n')
 }
 const manifest=file('manifest.json',JSON.stringify([{source:'agy_cli',root,conversations:[{project_id,binding_id,conversation_id:one,root_conversation_id:parent}]}]))
 const show=async()=>{
   const report=await batchSources(binding,manifest)
   assert.equal(JSON.parse(readFileSync(manifest,'utf8'))[0].conversations[0].root_conversation_id,parent)
   assert.ok(report.totals.new<=1)
 }
 await show()
 const apply=ids=>approveAgyConversations(binding,manifest,ids,{apply:approveAgyConversations(binding,manifest,ids).digest})
 apply([one])
 await show()
 const r=apply([one,two])
 assert.deepEqual([r.added.length,r.already_approved.length],[1,1])
 await show()
})
