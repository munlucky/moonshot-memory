import assert from 'node:assert/strict'
import test from 'node:test'
import {join} from 'node:path'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {spawnSync} from 'node:child_process'
import {fixture} from '../test/fixtures/session-adapters.mjs'
import {item} from '../test/auto-setup.mjs'
import {storeSession} from '../dist/store/sessions.js'
import {learnNew,setAuto,autoNews,undoAuto} from '../dist/store/auto-loop.js'
import {currentRules} from '../dist/retrieval/standing-rules.js'
import {withQuery} from '../dist/store/recall-index.js'
import {fileURLToPath} from 'node:url'
function add(binding,body){
 const {project_id}=binding
 storeSession(binding,{project_id,host:'claude',session_id:body,start:0,cursor:{format:'jsonl',position:1,fingerprint:'c'.repeat(64)},
   events:[{project_id,role:'user',visibility:'public',observed_at:new Date().toISOString(),body}]})
 const data=learnNew(binding,()=>({ok:true,limit:false,cost_usd:0,text:JSON.stringify([item('declared_rule',body,body)])}))
 if(data.hosts[0].applied!==1)throw Error('setup')
}
if(process.argv[2]==='learn'){
 process.env.MOONSHOT_MEMORY_HOME=process.argv[3]
 add(JSON.parse(process.argv[4]),'Always use stable dependencies.')
}else test('D21 overlap between start and learn',t=>{
 const {binding,home}=fixture(t)
 const path=join(home,'projects',binding.project_id,'auto-state.json')
 setAuto(true)
 add(binding,'Always write concise summaries.')
 const read=fs.readFileSync
 const counts=()=>{
   const s=JSON.parse(read(path,'utf8'))
   return {seen:Object.keys(s.seen).length,quick:s.quick.length,applied:s.applied.length}
 }
 assert.equal(counts().quick,1)
 let once=true
 fs.readFileSync=function(file,...args){
   const data=read(file,...args)
   if(file===path&&once){
     once=false
     const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'learn',home,JSON.stringify(binding)],{timeout:30000})
     if(child.status!==0)throw Error('child')
     assert.equal(counts().quick,2)
   }
   return data
 }
 syncBuiltinESMExports()
 try{autoNews(binding,'person')}finally{fs.readFileSync=read;syncBuiltinESMExports()}
 const rules=withQuery(binding,p=>currentRules(p).rules)
 const target=rules.find(x=>x.text.includes('dependencies'))
 let undo
 try{undo=undoAuto(binding,target.id).status}catch(e){undo=e.code}
 assert.equal(undo,'undone')
 assert.deepEqual(counts(),{seen:2,quick:2,applied:1})
})
