import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { migrateSource } from '../dist/adapters/sessions/read.js'
import { check } from '../dist/domain/check.js'
import { bind } from '../dist/store/bindings.js'
import { derive, episode } from '../dist/store/episodes.js'
import { withProject } from '../dist/store/project.js'
import { rebuildSessions, transaction } from '../dist/store/session-index.js'
import { showSession } from '../dist/store/sessions.js'
import { agyScope } from './fixtures/agy-scope.mjs'
import { agyFixture, conversationId } from './fixtures/agy.mjs'

async function lookup(binding,home,id,qwen,foreign=false) {
  const client=new Client({name:'agy-recovery',version:'1'})
  const transport=new StdioClientTransport({
    command:process.execPath,cwd:binding.root,stderr:'ignore',
    args:[resolve('dist/cli/main.js'),'serve',...(qwen?['--qwen']:[])],
    env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:binding.binding_id}
  })
  try {
    await client.connect(transport)
    const result=await client.callTool({name:'memory_episode_v1',arguments:{record_ids:[id]}})
    const body=JSON.parse(result.content[0].text)
    assert.equal(Boolean(result.isError),foreign)
    if (foreign) assert.equal(body.code,'INVALID_REFERENCE')
    else assert.deepEqual(body,result.structuredContent)
    return body
  } finally {
    await client.close()
  }
}

for (const source of ['agy_cli','agy_app']) {
  test(source+' restores public events and evidence without the source and isolates MCP episodes',async t=>{
    const {copy,save,manifest,binding,key,home,temp}=agyScope(t)
    const {entry,path,cases,review}=copy(source)
    review(cases.repeated)
    save([entry])
    const apply=async()=>{
      const plan=await migrateSource(binding,'agy',path,undefined,manifest)
      return migrateSource(binding,'agy',path,plan.digest,manifest)
    }
    assert.equal((await apply()).added,4)
    const before=showSession(binding,key)
    const {expected}=agyFixture(source,binding.project_id)
    assert.deepEqual(before.events.map(({role,body,seq,host})=>[role,body,seq,host]),
      expected.events.map(({role,body},i)=>[role,body,i,'agy']))
    assert.equal(new Set(before.events.map(e=>e.event_key)).size,4)
    assert.doesNotMatch(JSON.stringify(before),/EXCLUDED|USER_REQUEST|ADDITIONAL_METADATA/)

    const task='agy-recovery'
    const id=check(binding,task,[],[process.execPath,'-e','process.exit(0)'],undefined,'verify',
      {topics:['recovery']}).evidence_id
    const input={ranges:[{session_key:key,first_seq:0,last_seq:3}],evidence_ids:[id]}
    derive(binding,task,input,derive(binding,task,input).digest)
    const read=b=>transaction(b,false,p=>episode(p,task))
    const linked=read(binding)
    assert.deepEqual(linked.evidence_ids,[id])
    assert.equal(linked.sources[0].segment_id,before.events[0].segment_id)

    const detached=join(temp,'detached')
    renameSync(entry.root,detached)
    const db=join(home,'projects',binding.project_id,'index.sqlite')
    for (const suffix of ['','-wal','-shm'])
      if (!suffix || existsSync(db+suffix)) renameSync(db+suffix,join(temp,'old.sqlite'+suffix))
    assert.ok(!existsSync(path) && !existsSync(db))
    assert.deepEqual(withProject(binding,rebuildSessions,true),{sessions:1,events:4})
    assert.deepEqual(showSession(binding,key),before)
    assert.deepEqual(read(binding),linked)

    const other=join(temp,'other')
    mkdirSync(other)
    const foreign=bind(other)
    withProject(foreign,rebuildSessions,true)
    assert.throws(()=>showSession(foreign,key),{code:'INVALID_REFERENCE'})
    assert.throws(()=>read(foreign),{code:'INVALID_REFERENCE'})
    const summary=await lookup(binding,home,id,false)
    assert.equal(summary.task_id,task)
    assert.deepEqual(summary.checks,[{id,observed:'passed'}])
    assert.equal(summary.source_ids.length,1)
    assert.deepEqual(await lookup(binding,home,id,true),summary)
    for (const value of [key,conversationId,...expected.events.map(e=>e.body),'EXCLUDED'])
      assert.ok(!JSON.stringify(summary).includes(value))
    await lookup(foreign,home,id,true,true)
    renameSync(detached,entry.root)
    assert.equal((await apply()).added,0)
    assert.equal(readFileSync(path,'utf8'),cases.repeated)
    assert.deepEqual(showSession(binding,key),before)
  })
}
