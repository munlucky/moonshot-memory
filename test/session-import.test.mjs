import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { zstdCompressSync } from 'node:zlib'
import { storeSession, showSession } from '../dist/store/sessions.js'
import { localKey } from '../dist/domain/session.js'
import { migrateSource, readSource, scanSource } from '../dist/adapters/sessions/read.js'
import { syncSource } from '../dist/adapters/sessions/sync.js'
import { marker, lines, fixture, meta, completed, response, stop } from './fixtures/session-adapters.mjs'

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
  const {root,binding,home,temp,file}=fixture(t)
  const held=async (host,path,reason)=>assert.deepEqual(await scanSource(binding,host,path),{status:'held',host,reason})
  await held('codex',file('unknown.jsonl',lines([meta(undefined)])),'PROJECT_UNKNOWN')
  await held('codex',file('mixed.jsonl',lines([meta(root),{type:'event_msg',payload:{type:'user_message',message:marker}},
    {type:'turn_context',payload:{cwd:temp}}])),'PROJECT_MISMATCH')
  await held('codex',file('broken.jsonl',lines([meta(root)])+marker+'\n'),'INVALID_JSONL')
  await held('codex',file('broken.jsonl.zst',marker),'ZSTD_READ_FAILED')
  await held('qwen',file('unmatched.jsonl',lines([{type:'user',sessionId:'s',cwd:temp,message:{role:'user'}}])),'PROJECT_MISMATCH')
  await held('claude',file('other.db',marker),'UNSUPPORTED_FORMAT')
  assert.deepEqual(readdirSync(home),['bindings.json'])
})

for (const [source,reason] of [
  ['cli','AGY_CLI_NO_READ_ONLY_EXPORT'],['app','AGY_APP_NO_READ_ONLY_EXPORT']
]) test('agy '+source+' stays held across scan, import and sync without writes',async t=>{
  const {binding,home,cli,file}=fixture(t)
  const before=readFileSync(join(home,'bindings.json'))
  const held={status:'held',host:'agy',reason}
  assert.deepEqual(cli('agy',source),held)
  assert.deepEqual(await migrateSource(binding,'agy',source),{...held,project_id:binding.project_id})
  await assert.rejects(migrateSource(binding,'agy',source,'unreviewed'),{code:reason})
  await assert.rejects(syncSource(binding,'agy',source,{}),{code:reason})
  await assert.rejects(syncSource(binding,'agy',source,{},'unreviewed'),{code:reason})
  // A hook path alone supplies neither verified attribution nor an event schema.
  const path=file('transcript.jsonl',marker)
  assert.deepEqual(await scanSource(binding,'agy',path),
    {status:'held',host:'agy',reason:'UNSUPPORTED_SOURCE'})
  assert.equal(readFileSync(path,'utf8'),marker)
  assert.deepEqual(readdirSync(home),['bindings.json'])
  assert.deepEqual(readFileSync(join(home,'bindings.json')),before)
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
