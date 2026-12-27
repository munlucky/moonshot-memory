import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdirSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {fixture} from '../test/fixtures/session-adapters.mjs'
import {bind} from '../dist/store/bindings.js'
import {withProject} from '../dist/store/project.js'
import {propose,approve,review} from '../dist/domain/knowledge.js'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {ListRootsRequestSchema} from '@modelcontextprotocol/sdk/types.js'
test('D02 conflicting cwd and client roots disclose neither project',async t=>{
 const {binding:a,root,temp,home}=fixture(t)
 const other=join(temp,'second')
 mkdirSync(other)
 const b=bind(other)
 for(const [binding,claim] of [[a,'Marker projectAlpha'],[b,'Marker projectBravo']]) withProject(binding,p=>{
   const {proposal_id:id}=propose(p,{request_id:'rule',task_id:'rules',kind:'decision',basis:'user_statement',claim,evidence_ids:[]})
   approve(p,id,review(p,id).digest)
 })
 for(const pin of [undefined,a.binding_id]){
   const c=new Client({name:'audit',version:'1'},{capabilities:{roots:{}}})
   c.setRequestHandler(ListRootsRequestSchema,()=>({roots:[{uri:pathToFileURL(other).href}]}))
   const transport=new StdioClientTransport({command:process.execPath,args:[resolve('dist/cli/main.js'),'serve',...(pin?[pin]:[])],cwd:root,
     env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:'',MOONSHOT_MEMORY_AUTO_CHILD:'1'},stderr:'ignore'})
   try{
     await c.connect(transport)
     const aSeen=c.getInstructions()?.includes('projectAlpha')
     const listing=await c.listTools()
     const response=await c.callTool({name:'memory_recall',arguments:{query:'Marker'}})
     const body=JSON.parse(response.content[0].text)
     assert.ok(!aSeen)
     assert.doesNotMatch(JSON.stringify(listing),/projectAlpha|projectBravo/)
     assert.equal(body.code,'UNBOUND')
   }finally{await c.close()}
 }
})
