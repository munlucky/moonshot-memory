import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {agySession} from '../research/host-discovery.mjs'
import {paths,qwenGate,outcome} from '../research/retrieval-paths.mjs'

test('isolated paths keep ACP registration controls separate from ordinary CLI',()=>{
  const cli=[['direct','global'],['launch','global']]
  assert.deepEqual(paths('qwen'),cli)
  assert.deepEqual(paths('codex'),cli)
  assert.deepEqual(paths('agy'),[...cli,['acp','global'],['acp','session'],['acp','duplicate']])
  const {retrieval}=JSON.parse(readFileSync('docs/sot/cases.json','utf8'))
  assert.equal(retrieval.foreign,retrieval.choice)
  assert.equal(retrieval.open,retrieval.closed)
  for (const prompt of Object.values(retrieval)) assert.doesNotMatch(prompt,/memory_|청솔|재색인|[0-9a-f]{8}-/)
})

test('Qwen rejects invalid order before approval and distinguishes denial from server errors',()=>{
  const gate=(args,text,binding)=>qwenGate({command:process.execPath,args},'entry',text,binding)
  const args=['entry','serve','--qwen']
  assert.equal(gate([...args,'id'],'moonmem connected','id'),'connected')
  assert.equal(gate(['entry','serve','id','--qwen'],'moonmem connected','id'),'invalid_args')
  assert.equal(gate(args,'moonmem pending approval'),'approval_pending')
  assert.equal(gate(args,'moonmem disabled'),'approval_denied')
  assert.equal(gate(args,'moonmem not connected'),'unavailable')
  assert.equal(gate(args,'other connected'),'approval_unknown')
  assert.equal(gate(args,'moonmem connected\nmoonmem pending'),'approval_unknown')
  const failed=stderr=>outcome({status:1,stdout:'',stderr})
  assert.equal(failed('memory_read rejected'),'read_denied')
  assert.equal(failed('permission denied'),'permission_denied')
  assert.equal(failed('UNBOUND'),'unbound')
})

test('ACP forwards only selected servers and cancels a denied read without retry',async()=>{
  for (const servers of [[],[{name:'moonmem',command:'node',args:['serve'],env:[]}]]) {
    const sent=[]
    const lines=[
      {id:1,result:{protocolVersion:1}},
      {id:2,result:{sessionId:'new'}},
      {method:'session/request_permission',id:9,params:{toolCall:{title:'moonmem.memory_read'}}},
      {id:3,result:{stopReason:'end_turn'}}
    ].map(msg=>JSON.stringify(msg))
    const result=await agySession(msg=>sent.push(msg),lines,'root',{servers,prompt:'질문'})
    assert.equal(result,'read_denied')
    assert.deepEqual(sent[1].params.mcpServers,servers)
    assert.deepEqual(sent[2].params.prompt,[{type:'text',text:'질문'}])
    assert.equal(sent.length,4)
    assert.deepEqual(sent[3],{jsonrpc:'2.0',id:9,result:{outcome:{outcome:'cancelled'}}})
  }
})
