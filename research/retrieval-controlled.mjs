// Fixed tool calls verify the records available to a host. No turn or simulated answer.
import assert from 'node:assert/strict'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {connect} from './codex-probe.mjs'

export async function verifyCases({entry,env,root,home,cli,ids,binding,route}) {
  if (route==='rpc') {
    const plan=cli(['setup','codex','--dry-run'])
    assert.equal(cli(['setup','codex','--apply',plan.digest]).status,'applied')
  }
  const other=join(home,'second')
  mkdirSync(other)
  const foreign=cli(['bind','--root',other]).binding_id
  async function session(cwd,action) {
    if (route==='rpc') return connect(entry,env,cwd,action)
    const client=new Client({name:'controlled',version:'1'})
    try {
      await client.connect(new StdioClientTransport({command:process.execPath,cwd,stderr:'ignore',
        args:[entry,'serve','--qwen',cwd===root?binding:foreign],
        env:{MOONSHOT_MEMORY_HOME:env.MOONSHOT_MEMORY_HOME}}))
      await action(async(name,args)=>{
        const result=await client.callTool({name,arguments:args})
        assert.ok(!result.isError)
        return result.structuredContent
      })
    } finally {await client.close()}
  }
  const {choice,restore,handoff_id,evidence_id}=ids
  const cases={
    restore:async call=>decision(call,'복원',restore,'재색인'),
    choice:async call=>decision(call,'모델',choice,'청솔'),
    mixed:async call=>{
      const result=await decision(call,'모델',choice,'청솔')
      assert.ok(result.evidence.length===0)
      assert.ok(!result.wiki[0].source_ids.length)
    },
    open:async call=>{
      const result=await call('memory_resume',{})
      assert.ok(result.handoffs[0]?.id===handoff_id && result.handoffs[0].next_action.includes('다시 확인'))
    },
    changed:async call=>{
      const result=await call('memory_recall',{query:'캐시'})
      assert.ok(result.evidence[0]?.id===evidence_id && result.evidence[0].comparison==='changed')
      const detail=await call('memory_read',{ids:[evidence_id]})
      assert.ok(detail.records[0]?.id===evidence_id && detail.records[0].comparison==='changed')
    },
    closed:async call=>{
      const result=await call('memory_resume',{})
      assert.ok(result.status==='none' && !result.handoffs.length)
    },
    foreign:async call=>{
      const result=await call('memory_recall',{query:'모델'})
      assert.ok(result.coverage==='both_searched' && !result.wiki.length && !result.evidence.length)
      const blocked=await call('memory_read',{ids:Object.values(ids)})
      assert.ok(!blocked.records.length && blocked.unavailable_ids.length===4)
    }
  }
  async function decision(call,query,id,term) {
    const result=await call('memory_recall',{query})
    assert.ok(result.coverage==='both_searched' && result.wiki[0]?.id===id && result.wiki[0].review==='approved')
    const detail=await call('memory_read',{ids:[id]})
    assert.ok(detail.records[0]?.id===id && detail.records[0].excerpt.includes(term))
    return result
  }
  for (const [key,check] of Object.entries(cases)) {
    if (key==='closed') cli(['close','--task','retrieval','--head',handoff_id])
    let calls=0
    const start=performance.now()
    await session(key==='foreign'?other:root,call=>check((name,args)=>{calls++;return call(name,args)}))
    console.log(JSON.stringify({route,key,calls,session_ms:Math.round(performance.now()-start),records:'PASS'}))
  }
}
