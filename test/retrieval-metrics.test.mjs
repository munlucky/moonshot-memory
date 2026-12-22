import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join,resolve} from 'node:path'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {hash} from '../dist/domain/records.js'
import {permissions,summarize,observer} from '../research/retrieval-metrics.mjs'
import {agySession} from '../research/host-discovery.mjs'

test('research server counts exact hits and duplicates without retaining sensitive fields in traces',async t=>{
  const cwd=mkdtempSync(resolve('p1-metrics-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:3}))
  const home=join(cwd,'disposable')
  const env={...process.env,MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_TRACE:'0'}
  delete env.MOONSHOT_MEMORY_BINDING
  const cli=(...args)=>{
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),...args],{cwd,env,encoding:'utf8'})
    assert.equal(r.status,0)
    return JSON.parse(r.stdout)
  }
  const {binding_id}=cli('bind','--root','.')
  const marker='private5185'
  const {evidence_id}=cli('check','--task','T1','--label',marker,'--topic',marker,'--',process.execPath,'-e','process.exit(0)')
  const client=new Client({name:'isolated',version:'1'})
  const start=Date.now()
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,cwd,stderr:'ignore',
      args:[resolve('research/retrieval-server.mjs'),'serve','--qwen',binding_id],
      env:{MOONSHOT_MEMORY_HOME:home,MOONMEM_EXPECTED:hash(evidence_id)}}))
    await client.listTools()
    const call=(name,args)=>client.callTool({name,arguments:args})
    await call('memory_recall',{query:'absent'})
    for(let i=0;i<2;i++){
      const result=await call('memory_recall',{query:marker})
      assert.equal(result.structuredContent.evidence[0].id,evidence_id)
    }
    await call('memory_read',{ids:[evidence_id]})
    assert.equal((await call('memory_read',{ids:[]})).isError,true)
  } finally {await client.close()}
  const log=readFileSync(join(home,'moonmem-timing.jsonl'),'utf8')
  const result=summarize(log,start,Date.now(),permissions(),false)
  for(const value of [marker,binding_id,evidence_id,hash(evidence_id),'p1-metrics-'])
    assert.ok(!log.includes(value) && !JSON.stringify(result).includes(value))
  assert.deepEqual(result.operations,{memory_recall:3,memory_read:2})
  assert.deepEqual(result.server_errors,{service:1})
  assert.equal(result.duplicates,1)
  assert.equal(result.through_hit,2)
  assert.equal(result.after_hit,3)
  assert.equal(result.details,1)
  assert.ok(result.server_ms>0)
  assert.equal(result.first_hit_ms+result.after_hit_ms,result.total_ms)
})

test('host permission cancellation is observable before any server call',async()=>{
  const access=permissions()
  const lines=[{id:1,result:{protocolVersion:1}},{id:2,result:{sessionId:'s'}},
    {method:'session/request_permission',id:4,params:{toolCall:{title:'memory_read private-title'}}}]
  const trial={access,prompt:'test',servers:[]}
  assert.equal(await agySession(()=>{},lines.map(row=>JSON.stringify(row)),'.',trial),'read_denied')
  access.scan('shell permission denied\nmemory_recall permission granted\nfile permission pending')
  const result=summarize('',10,20,access,!trial.answered)
  assert.deepEqual(result.permissions,{read_cancelled:1,shell_denied:1,recall_allowed:1,file_pending:1})
  assert.equal(result.empty,true)
  assert.equal(result.calls,0)
  assert.equal(result.first_hit_ms,null)
  assert.equal(result.trace,'unobserved')
  assert.deepEqual(result.server_errors,{})
  assert.ok(!JSON.stringify(result).includes('private-title'))
})

test('unrelated rows are not hits and arbitrary names cannot become report keys',()=>{
  const record=observer(hash('expected'))
  const missed=record('memory_recall',{query:'private'},{wiki:[{id:'other'}]})
  assert.equal(missed.hit,false)
  const row={source:'moonmem.trace',scope:'mcp',op:'private',failure:'private',outcome:'error',end_ms:1,ms:1}
  const result=summarize(JSON.stringify(row),0,2,permissions(),false)
  assert.deepEqual(result.operations,{unknown:1})
  assert.deepEqual(result.server_errors,{unknown:1})
  assert.ok(!JSON.stringify(result).includes('private'))
})
