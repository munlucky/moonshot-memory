import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { zstdCompressSync } from 'node:zlib'
import { bind } from '../dist/store/bindings.js'
import { storeSession, showSession } from '../dist/store/sessions.js'
import { localKey } from '../dist/domain/session.js'
import { readSource, scanSource } from '../dist/adapters/sessions/read.js'

const timestamp='2026-12-13T00:00:00.000Z'
const marker='SYNTHETIC_SECRET_MARKER'
const lines=rows=>rows.map(row=>JSON.stringify({timestamp,...row})+'\n').join('')
function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'moonmem-adapters-'))
  const prior=process.env.MOONSHOT_MEMORY_HOME
  const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,'home')
  t.after(()=>{
    if (prior===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=prior
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const root=join(temp,'작업')
  mkdirSync(root)
  const binding=bind(root)
  function file(name,bytes) {
    const path=join(temp,name)
    writeFileSync(path,bytes)
    return path
  }
  function cli(host,source) {
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','scan','--host',host,
      '--source',source,'--dry-run'],{cwd:root,encoding:'utf8',timeout:8000})
    assert.equal(r.status,0)
    assert.ok(!r.stdout.includes(marker) && !r.stderr.includes(marker))
    return JSON.parse(r.stdout)
  }
  return {temp,home,root,binding,file,cli}
}
const meta=cwd=>({type:'session_meta',payload:{id:'session',cwd,runtime_workspace_roots:[cwd],base_instructions:marker}})
const completed=item=>({type:'event_msg',payload:{type:'item_completed',item}})
const response=payload=>({type:'response_item',payload})
const stop={type:'event_msg',payload:{type:'task_complete',last_agent_message:marker}}

test('Codex question replies retain answers only and hold incomplete envelopes',async t=>{
  const {binding,root,file}=fixture(t)
  const reply=(id,json)=>completed({type:'UserMessage',id,content:[{type:'text',
    text:'<send_user_message_question_reply>\n'+json+'\n</send_user_message_question_reply>\n'}]})
  const row={questionItemId:marker,question:'host question',answer:'선택한 답변'}
  const path=file('reply.jsonl',lines([meta(root),reply('one',JSON.stringify([row])),
    reply('two',JSON.stringify([{...row,answer:null}])),reply('three','['),stop]))
  const {batch}=await readSource(binding,'codex',path)
  assert.ok(!JSON.stringify(batch.events).includes(marker))
  const saved=storeSession(binding,batch)
  const {events}=showSession(binding,saved.session_key)
  assert.deepEqual(events.map(e=>e.masking),['clear','held','held'])
  assert.equal(events[0].body,row.answer)
  assert.equal(events[0].role,'user')
})

test('Codex scan is read only, keeps public order and deduplicates archived Zstd with no plaintext expansion',async t=>{
  const {binding,root,file,home,cli,temp}=fixture(t)
  const bytes=lines([
    meta(root),{type:'turn_context',payload:{cwd:root}},
    response({type:'message',role:'user',content:[{type:'input_text',text:marker}]}),
    completed({type:'UserMessage',id:'u',content:[{type:'text',text:'질문'}]}),
    completed({type:'Reasoning',raw_content:marker}),
    response({type:'function_call',name:'check',arguments:marker,call_id:'a'}),
    response({type:'function_call_output',call_id:'a',output:marker}),
    completed({type:'AgentMessage',id:'m',content:[{type:'Text',text:'공개 답변'}]}),
    response({type:'message',role:'assistant',content:[{type:'output_text',text:'공개 답변'}]}),
    response({type:'message',role:'developer',content:[{type:'input_text',text:marker}]}),stop
  ])
  const path=file('session.jsonl',bytes)
  const raw=await readSource(binding,'codex',path)
  assert.deepEqual(cli('codex',path),raw.report)
  assert.deepEqual(readdirSync(home),['bindings.json'])
  assert.equal(readFileSync(path,'utf8'),bytes)
  assert.ok(!JSON.stringify(raw).includes(marker))
  assert.deepEqual(raw.batch.events.map(e=>e.role),['user','tool','tool','assistant'])
  assert.equal(raw.batch.events[2].tool_name,'check')
  assert.equal(raw.batch.events[2].status,'unknown')
  assert.ok(raw.report.terminal_turn)
  const saved=storeSession(binding,raw.batch)
  const backup=join(temp,'archived_sessions')
  mkdirSync(backup)
  const copy=join(backup,'moved.jsonl')
  renameSync(path,copy)
  assert.equal(storeSession(binding,(await readSource(binding,'codex',copy)).batch).added,0)
  const compressed=file('archived_sessions/copy.jsonl.zst',zstdCompressSync(Buffer.from(bytes)))
  const zipped=await readSource(binding,'codex',compressed)
  assert.equal(zipped.batch.cursor.format,'zstd')
  assert.equal(zipped.batch.cursor.position,11)
  assert.equal(zipped.sourceDigest,raw.sourceDigest)
  assert.equal(storeSession(binding,zipped.batch).duplicates,4)
  assert.equal(showSession(binding,saved.session_key).events[3].body,'공개 답변')
  assert.deepEqual(readdirSync(backup).sort(),['copy.jsonl.zst','moved.jsonl'])
})

test('Codex legacy public stream ignores copies and pending lines, including split UTF-8',async t=>{
  const {binding,root,file}=fixture(t)
  const legacy=lines([meta(root),{type:'event_msg',payload:{type:'user_message',message:'일반 질문'}},
    response({type:'message',role:'user',content:[{type:'input_text',text:marker}]}),
    {type:'event_msg',payload:{type:'agent_message',message:'가'.repeat(25000)}},stop])
  const source=file('split.jsonl',Buffer.concat([Buffer.from(legacy),Buffer.from('🌙').subarray(0,2)]))
  const {batch,report}=await readSource(binding,'codex',source)
  assert.equal(report.pending_bytes,2)
  assert.equal(report.terminal_turn,false)
  assert.equal(batch.cursor.position,Buffer.byteLength(legacy))
  assert.equal(batch.events.length,2)
  assert.equal(batch.events[1].body.length,25000)
})

test('Codex keeps separate turns and does not treat hidden content or child instructions as user decisions',async t=>{
  const {binding,root,file}=fixture(t)
  const header=meta(root)
  header.payload.source={subagent:{thread_spawn:{parent_thread_id:'parent'}}}
  const start={type:'event_msg',payload:{type:'task_started'}}
  const path=file('turns.jsonl',lines([header,start,
    {type:'event_msg',payload:{type:'user_message',message:'전달'}},stop,start,
    completed({type:'Reasoning',role:'assistant',content:[{type:'Text',text:marker}]}),
    completed({type:'UserMessage',id:'two',content:[{type:'text',text:'전달'}]}),
    completed({type:'AgentMessage',id:'out',content:[{type:'Text',text:'결과'}]}),stop]))
  const {batch}=await readSource(binding,'codex',path)
  assert.deepEqual(batch.events.map(e=>e.role),['subagent','subagent','assistant'])
  assert.ok(batch.events.every(e=>e.parent_session_id==='parent'))
  assert.ok(!JSON.stringify(batch).includes(marker))
})

for (const host of ['claude','qwen']) test(host+' separates real users, tool results, replay, child prompts and summaries',async t=>{
  const {binding,root,file,temp}=fixture(t)
  const claude=host==='claude'
  const row=(uuid,type,parts,extra={})=>({type,uuid,sessionId:'main',cwd:root,
    provenance:type==='user'?'real_user':'assistant_output',
    message:{role:type==='assistant'?(claude?'assistant':'model'):'user',...(claude?{content:parts}:{parts})},...extra})
  const say=body=>[claude?{type:'text',text:body}:{text:body}]
  const user=row('u','user',say('질문'))
  const call=row('a','assistant',[claude?{type:'tool_use',name:'search',id:'c',input:marker}:
    {functionCall:{id:'c',name:'search',args:marker}}],{parentUuid:'u'})
  const result=row('b',claude?'user':'tool_result',[claude?{type:'tool_result',tool_use_id:'c',content:marker}:
    {functionResponse:{id:'c',response:{output:marker}}}],{parentUuid:'a'})
  const summary=row('s','user',say('요약'),{isCompactSummary:true})
  const resumed=row('r','user',say('이어가기'),{provenance:'resume'})
  const answer=row('end','assistant',[claude?{type:'thinking',thinking:marker}:{thought:true,text:marker},...say('답변')])
  const path=file(host+'.jsonl',lines([user,user,call,result,summary,resumed,{type:'api-request-blob',message:{content:marker}},answer]))
  const source=await readSource(binding,host,path)
  assert.equal(source.report.duplicates,1)
  assert.ok(!JSON.stringify(source).includes(marker))
  assert.deepEqual(source.batch.events.map(e=>e.role),['user','tool','tool','summary','resume','assistant'])
  const main=storeSession(binding,source.batch)
  const events=showSession(binding,main.session_key).events
  assert.equal(events[1].parent_event_key,events[0].event_key)
  assert.equal(events[2].tool_name,'search')
  mkdirSync(join(temp,'subagents'))
  const child=file('subagents/agent.jsonl',lines([{...user,agentId:'child',isSidechain:true}]))
  const sub=storeSession(binding,(await readSource(binding,host,child)).batch)
  assert.notEqual(main.session_key,sub.session_key)
  const first=showSession(binding,sub.session_key).events[0]
  assert.equal(first.role,'subagent')
  assert.equal(first.parent_session_key,localKey(binding.project_id,host,'main'))
  const unknown=file('subagents/unknown.jsonl',lines([user]))
  assert.equal((await scanSource(binding,host,unknown)).reason,'PARENT_UNKNOWN')
  const conflict=file('conflict.jsonl',lines([user,row('u','user',say('변경'))]))
  assert.equal((await scanSource(binding,host,conflict)).reason,'EVENT_CONFLICT')
})

test('unattributed, mixed, broken and unsupported sources return reasons only',async t=>{
  const {root,binding,home,temp,file,cli}=fixture(t)
  const held=async (host,path,reason)=>assert.deepEqual(await scanSource(binding,host,path),{status:'held',host,reason})
  await held('codex',file('unknown.jsonl',lines([meta(undefined)])),'PROJECT_UNKNOWN')
  await held('codex',file('mixed.jsonl',lines([meta(root),{type:'event_msg',payload:{type:'user_message',message:marker}},
    {type:'turn_context',payload:{cwd:temp}}])),'PROJECT_MISMATCH')
  await held('codex',file('broken.jsonl',lines([meta(root)])+marker+'\n'),'INVALID_JSONL')
  await held('codex',file('broken.jsonl.zst',marker),'ZSTD_READ_FAILED')
  await held('qwen',file('unmatched.jsonl',lines([{type:'user',sessionId:'s',cwd:temp,message:{role:'user'}}])),'PROJECT_MISMATCH')
  await held('claude',file('other.db',marker),'UNSUPPORTED_FORMAT')
  assert.equal(cli('agy','cli').reason,'AGY_CLI_NO_READ_ONLY_EXPORT')
  assert.equal(cli('agy','app').reason,'AGY_APP_NO_READ_ONLY_EXPORT')
  assert.deepEqual(readdirSync(home),['bindings.json'])
})

test('reviewed import binds input and destination and restores without host or index',async t=>{
  const {binding,root,file,home,temp}=fixture(t)
  const bytes=lines([meta(root),
    completed({type:'UserMessage',id:'u',content:[{type:'text',text:'질문'}]}),
    response({type:'function_call',name:'check',arguments:marker,call_id:'a'}),
    completed({type:'AgentMessage',id:'m',content:[{type:'Text',text:'답변'}]}),stop])
  const path=file('closed.jsonl',bytes)
  const run=(args,status=0)=>{
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session',...args],
      {cwd:root,encoding:'utf8',timeout:8000})
    assert.equal(r.status,status,r.stdout)
    assert.ok(!r.stdout.includes(marker))
    return JSON.parse(r.stdout)
  }
  const args=['import','--host','codex','--source',path]
  const preview=()=>run([...args,'--dry-run'])
  const apply=(digest,status)=>run([...args,'--apply',digest],status)
  const plan=preview()
  assert.equal(plan.added,3)
  assert.equal(plan.project_id,binding.project_id)
  assert.ok(plan.estimated_bytes>0)
  file('closed.jsonl',bytes+'{')
  assert.equal(preview().reason,'INCOMPLETE_TURN')
  file('closed.jsonl',bytes.replace(marker,'ignored'))
  assert.equal(apply(plan.digest,3).code,'CONFLICT')
  file('closed.jsonl',bytes)
  assert.deepEqual(readdirSync(home),['bindings.json'])
  const other=join(temp,'other')
  const {cpSync}=await import('node:fs')
  cpSync(home,other,{recursive:true})
  const current=preview()
  process.env.MOONSHOT_MEMORY_HOME=other
  assert.equal(apply(current.digest,3).code,'CONFLICT')
  process.env.MOONSHOT_MEMORY_HOME=home
  const saved=apply(preview().digest)
  assert.equal(saved.added,3)
  assert.equal(apply(saved.digest,3).code,'CONFLICT')
  const again=preview()
  assert.equal(again.estimated_bytes,0)
  assert.equal(apply(again.digest).added,0)
  assert.equal(run(['status']).sessions[0].events,3)
  const before=run(['show',saved.session_key])
  assert.deepEqual(before.events.map(e=>e.body),['질문',undefined,'답변'])
  const rel=join('projects',binding.project_id)
  const backup=join(temp,'backup')
  for (const dir of ['sessions','collection']) {
    cpSync(join(home,rel,dir),join(backup,dir),{recursive:true})
  }
  renameSync(path,join(temp,'offline'))
  cpSync(backup,join(other,rel),{recursive:true})
  process.env.MOONSHOT_MEMORY_HOME=other
  assert.deepEqual(run(['reindex']),{sessions:1,events:3})
  assert.deepEqual(run(['show',saved.session_key]),before)
})

import { appendFileSync } from 'node:fs'
import { syncSource } from '../dist/adapters/sessions/sync.js'
import { check } from '../dist/domain/check.js'
import { withProject } from '../dist/store/project.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('opt-in poll holds an unfinished turn and appends only the confirmed suffix',async t=>{
  const previous=process.cwd()
  t.after(()=>process.chdir(previous))
  const {binding,root,file,home}=fixture(t)
  process.chdir(root)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const user=message=>({type:'event_msg',payload:{type:'user_message',message}})
  const path=file('poll.jsonl',lines([meta(root),start,user('first'),stop]))
  const config={interval:'1',cycles:'3'}
  const plan=await syncSource(binding,'codex',path,config)
  assert.deepEqual(readdirSync(home),['bindings.json'])
  await assert.rejects(syncSource(binding,'codex',path,{},plan.digest),/CONFLICT/)
  const timer=setTimeout(()=>appendFileSync(path,lines([start,user('later')])),250)
  const end=setTimeout(()=>appendFileSync(path,lines([stop])),1450)
  t.after(()=>{clearTimeout(timer);clearTimeout(end)})
  const result=await syncSource(binding,'codex',path,config,plan.digest)
  assert.equal(result.deferred,1)
  assert.equal(result.added,2)
  assert.deepEqual(showSession(binding,result.session_key).events.map(e=>e.body),['first','later'])
  assert.equal((await syncSource(binding,'codex',path,{})).added,0)
  const current=await readSource(binding,'codex',path)
  file('poll.jsonl',lines([meta(root),start,user('changed'),stop,start,user('later'),stop]))
  await assert.rejects(readSource(binding,'codex',path,{bytes:current.report.source_bytes,digest:current.sourceDigest}),/SOURCE_CHANGED/)
})

for(const host of ['claude','qwen']) test(host+' sync requires host completion and exact reviewed file',async t=>{
  const {binding,root,file}=fixture(t)
  const user={type:'user',sessionId:'single',cwd:root,provenance:'real_user',message:{role:'user',content:'hello'}}
  const answer={type:'assistant',sessionId:'single',cwd:root,message:host==='claude'?
    {role:'assistant',content:'answer',stop_reason:'end_turn'}:{role:'model',parts:[{text:'answer'}]}}
  const path=file('sync.jsonl',lines([user]))
  await assert.rejects(syncSource(binding,host,path,{}),/INCOMPLETE_TURN/)
  appendFileSync(path,lines([answer]))
  const plan=await syncSource(binding,host,path,{})
  assert.equal((await syncSource(binding,host,path,{},plan.digest)).added,2)
  await assert.rejects(syncSource(binding,'agy','cli',{}),/AGY_CLI_NO_READ_ONLY_EXPORT/)
})

test('boundary commits L0 then L2 without closing work and opt-in MCP only returns bounded verified IDs',async t=>{
  const client=new Client({name:'episodes',version:'1'})
  t.after(()=>client.close())
  const {binding,root,file,home}=fixture(t)
  const path=file('boundary.jsonl',lines([meta(root),completed({type:'UserMessage',id:'u',
    content:[{type:'text',text:'private-local-phrase'}]}),stop]))
  const ids=Array.from({length:4},()=>check(binding,'one',[],[process.execPath,'-e','process.exit(0)']).evidence_id)
  const args=['session','sync','--host','codex','--source',path,'--boundary','switch','--task','one','--from','0','--ids',ids.join(',')]
  const run=(...tail)=>{
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),...args,...tail],{cwd:root,encoding:'utf8',timeout:8000})
    assert.equal(r.status,0,r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }
  const preview=run('--dry-run')
  const result=run('--apply',preview.digest)
  assert.equal(result.derivation.processed,1)
  assert.equal(run('--apply',run('--dry-run').digest).derivation.processed,0)
  withProject(binding,p=>assert.ok([...p.entries.values()].every(e=>e.record.kind==='evidence')))
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:[resolve('dist/cli/main.js'),'serve','--episodes-v1',binding.binding_id],cwd:root,
    env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:''}}))
  assert.equal((await client.listTools()).tools.length,6)
  const call=args=>client.callTool({name:'memory_episode_v1',arguments:args})
  const out=await call({task_id:'one'})
  assert.ok(!out.isError)
  assert.equal(out.structuredContent.checks.length,3)
  assert.equal(out.structuredContent.truncated,true)
  assert.equal(out.structuredContent.source_ids.length,1)
  assert.ok(!JSON.stringify(out).includes('private-local-phrase'))
  assert.ok(!JSON.stringify(out).includes(result.session_key))
  assert.ok((await call({task_id:'other'})).isError)
  assert.ok((await call({task_id:'one',body:true})).isError)
  writeFileSync(join(home,'projects',binding.project_id,'evidence',ids[3]+'.json'),'{}')
  assert.ok((await call({task_id:'one'})).isError)
})
