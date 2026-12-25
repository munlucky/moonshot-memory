import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { zstdCompressSync } from 'node:zlib'
import { Fault } from '../dist/domain/records.js'
import { storeSession, showSession, sessionStatus } from '../dist/store/sessions.js'
import { localKey } from '../dist/domain/session.js'
import { readIncremental, readSource } from '../dist/adapters/sessions/read.js'
import { timestamp, marker, lines, fixture, meta, completed, response, stop } from './fixtures/session-adapters.mjs'

import { appendFileSync } from 'node:fs'
import { disableSync, enableSync, pauseSync, runSync, syncSource, syncStatus } from '../dist/adapters/sessions/sync.js'
import { check } from '../dist/domain/check.js'
import { withProject } from '../dist/store/project.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

function checkpointCount(home,binding,sessionKey) {
  const statePath=join(home,'projects',binding.project_id,'collection',sessionKey+'.json')
  if (!existsSync(statePath)) return 0
  const state=JSON.parse(readFileSync(statePath,'utf8'))
  return state.dirty ? 0 : (state.count??0)
}

async function waitFor(predicate,timeoutMs,settled) {
  const deadline=Date.now()+timeoutMs
  let done=false
  let failure
  settled?.then(()=>{done=true},err=>{done=true;failure=err})
  while (!predicate()) {
    if (failure) throw failure
    if (done) throw new Error('operation settled before expected state transition')
    if (Date.now()>=deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for state transition`)
    await delay(15)
  }
}

test('opt-in poll holds an unfinished turn and appends only the confirmed suffix',async t=>{
  const previous=process.cwd()
  t.after(()=>process.chdir(previous))
  const {binding,root,file,home}=fixture(t)
  process.chdir(root)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const user=message=>({type:'event_msg',payload:{type:'user_message',message}})
  const path=resolve(file('poll.jsonl',lines([meta(root),start,user('first'),stop])))
  const config={interval:'1',cycles:'2'}
  const plan=await syncSource(binding,'codex',path,config)
  assert.deepEqual(readdirSync(home),['bindings.json'])
  await assert.rejects(syncSource(binding,'codex',path,{},plan.digest),/CONFLICT/)
  const holdRun=syncSource(binding,'codex',path,config,plan.digest)
  await waitFor(()=>checkpointCount(home,binding,plan.session_key)===1,10_000,holdRun)
  appendFileSync(path,lines([start,user('later')]))
  const held=await holdRun
  assert.equal(held.deferred,1)
  assert.equal(held.added,1)
  assert.equal(held.metrics.incremental_reads,1)
  assert.deepEqual(showSession(binding,held.session_key).events.map(e=>e.body),['first'])

  appendFileSync(path,lines([stop]))
  const confirmPlan=await syncSource(binding,'codex',path,config)
  const confirmRun=syncSource(binding,'codex',path,config,confirmPlan.digest)
  await waitFor(()=>checkpointCount(home,binding,confirmPlan.session_key)===2,10_000,confirmRun)
  appendFileSync(path,lines([start,user('third'),stop]))
  const confirmed=await confirmRun
  assert.equal(confirmed.deferred,0)
  assert.equal(confirmed.added,2)
  assert.equal(confirmed.metrics.incremental_reads,1)
  assert.deepEqual(showSession(binding,confirmed.session_key).events.map(e=>e.body),['first','later','third'])
  assert.equal((await syncSource(binding,'codex',path,{})).added,0)
  const current=await readSource(binding,'codex',path)
  file('poll.jsonl',lines([meta(root),start,user('changed'),stop,start,user('later'),stop]))
  await assert.rejects(readSource(binding,'codex',path,{bytes:current.report.source_bytes,digest:current.sourceDigest}),/SOURCE_CHANGED/)
})

test('opt-in poll classifies removed or moved source after checkpoint as SOURCE_CHANGED and preserves non-RecallDrift I/O errors',async t=>{
  const previous=process.cwd()
  t.after(()=>process.chdir(previous))
  const {binding,root,temp,file,home}=fixture(t)
  process.chdir(root)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const user=message=>({type:'event_msg',payload:{type:'user_message',message}})
  const makeSession=(id,name)=>{
    const header=meta(root)
    header.payload.id=id
    return resolve(file(name,lines([header,start,user('first'),stop])))
  }
  const config={interval:'1',cycles:'2'}

  const removedPath=makeSession('poll-removed','poll-removed.jsonl')
  const removedPlan=await syncSource(binding,'codex',removedPath,config)
  const removedPending=syncSource(binding,'codex',removedPath,config,removedPlan.digest)
  await waitFor(()=>checkpointCount(home,binding,removedPlan.session_key)===1,10_000,removedPending)
  rmSync(removedPath)
  await assert.rejects(removedPending,err=>err instanceof Fault && err.code==='SOURCE_CHANGED' && err.exit===3)

  const movedPath=makeSession('poll-moved','poll-moved.jsonl')
  const movedPlan=await syncSource(binding,'codex',movedPath,config)
  const movedPending=syncSource(binding,'codex',movedPath,config,movedPlan.digest)
  await waitFor(()=>checkpointCount(home,binding,movedPlan.session_key)===1,10_000,movedPending)
  renameSync(movedPath,join(temp,'poll-moved-elsewhere.jsonl'))
  await assert.rejects(movedPending,err=>err instanceof Fault && err.code==='SOURCE_CHANGED' && err.exit===3)

  const ioPath=makeSession('poll-io','poll-io.jsonl')
  const ioPlan=await syncSource(binding,'codex',ioPath,config)
  const origLstatSync=fs.lstatSync
  let ioStampCalls=0
  const lstatMock=t.mock.method(fs,'lstatSync',function(target,opts){
    if (target===ioPath && opts?.throwIfNoEntry===false) {
      ioStampCalls++
      if (ioStampCalls===3) throw Object.assign(new Error('EACCES: permission denied'),{code:'EACCES',errno:-13})
    }
    return origLstatSync.apply(fs,arguments)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(syncSource(binding,'codex',ioPath,config,ioPlan.digest),
      err=>!(err instanceof Fault) && err.code==='EACCES')
    assert.equal(ioStampCalls,3)
  } finally {
    lstatMock.mock.restore()
    syncBuiltinESMExports()
  }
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

import { batchSources } from '../dist/adapters/sessions/batch.js'
import { Project } from '../dist/store/project.js'
import { deleteSession } from '../dist/store/sessions.js'
import { truncateSync } from 'node:fs'

function batchFixture(t) {
  const base=fixture(t)
  const {root,temp,file,binding}=base
  const old=process.env.MOONSHOT_MEMORY_BINDING
  delete process.env.MOONSHOT_MEMORY_BINDING
  t.after(()=>{if (old!==undefined) process.env.MOONSHOT_MEMORY_BINDING=old})
  const scope=[]
  function folder(source) {
    const path=join(temp,source)
    mkdirSync(path)
    scope.push({source,root:path})
    return path
  }
  folder('codex')
  const manifest=()=>file('scope.json',JSON.stringify(scope))
  function conversation(id,...messages) {
    const header=meta(root)
    header.payload.id=id
    return lines([header,...messages.flatMap((message,i)=>[
      {type:'event_msg',payload:{type:'user_message',message,id:'m'+i}},stop])])
  }
  const run=(ids,apply)=>batchSources(binding,join(temp,'scope.json'),ids,apply)
  return {...base,scope,folder,manifest,conversation,run}
}

test('batch CLI inventories all source families, reviews selected copies and keeps raw data local',async t=>{
  const {root,home,file,folder,manifest,conversation,binding,run}=batchFixture(t)
  const bytes=conversation(marker,'반복','반복')
  const original=file('codex/a.jsonl',bytes)
  file('codex/b.jsonl.zst',zstdCompressSync(Buffer.from(conversation('short','한 번'))))
  folder('codex_archive')
  file('codex_archive/old.jsonl',conversation(marker,'반복'))
  file('codex_archive/copy.jsonl.zst',zstdCompressSync(Buffer.from(bytes)))
  for (const host of ['claude','qwen']) {
    const dir=folder(host)
    mkdirSync(join(dir,'subagents'))
    const message=host==='claude'?{role:'assistant',content:'공개',stop_reason:'end_turn'}:
      {role:'model',parts:[{text:'공개'}]}
    const row={type:'assistant',sessionId:'other',cwd:root,message}
    file(host+'/main.jsonl',lines([row]))
    file(host+'/subagents/sub.jsonl',lines([{...row,agentId:'agent'}]))
  }
  for (const source of ['agy_cli','agy_app']) {
    folder(source)
    file(source+'/private.db',marker)
  }
  const path=manifest()
  const cli=(...args)=>{
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','batch','--source',path,...args],
      {cwd:root,encoding:'utf8',timeout:10000})
    assert.equal(r.status,0,r.stdout+r.stderr)
    assert.ok(!r.stdout.includes(marker) && !r.stdout.includes('반복') && !r.stdout.includes('a.jsonl'))
    return JSON.parse(r.stdout)
  }
  const plan=cli('--dry-run')
  assert.equal(plan.totals.files,10)
  assert.equal(plan.totals.unique_sessions,6)
  assert.equal(plan.totals.copies,2)
  assert.equal(plan.totals.new_events,7)
  assert.ok(plan.totals.estimated_bytes>0)
  assert.equal(Object.keys(plan.sources).length,10)
  assert.ok(Object.values(plan.sources).every(n=>n.files===1))
  assert.equal(plan.blocked.agy_cli,'AGY_CLI_NO_READ_ONLY_EXPORT')
  assert.equal(plan.blocked.agy_app,'AGY_APP_NO_READ_ONLY_EXPORT')
  const id=localKey(binding.project_id,'codex',marker)
  const selected=cli('--ids',id,'--dry-run')
  assert.equal(selected.totals.new_events,2)
  await assert.rejects(run([id],plan.digest),/CONFLICT/)
  assert.deepEqual(readdirSync(home),['bindings.json'])
  assert.equal(cli('--ids',id,'--apply',selected.digest).stored,1)
  assert.deepEqual(showSession(binding,id).events.map(e=>e.body),['반복','반복'])
  await assert.rejects(run(undefined,plan.digest),/CONFLICT/)
  const rest=await run()
  assert.equal(rest.totals.existing,1)
  assert.equal((await run(undefined,rest.digest)).stored,5)
  const done=await run()
  assert.equal(done.totals.new_events,0)
  assert.equal((await run(undefined,done.digest)).stored,0)
  assert.equal(readFileSync(original,'utf8'),bytes)
  deleteSession(binding,id,deleteSession(binding,id).digest)
  assert.equal((await run()).totals.excluded,1)
})

test('batch holds conflicting copies, partial turns, foreign projects and unsafe or oversized inputs',async t=>{
  const {root,temp,file,manifest,conversation,run,home}=batchFixture(t)
  file('codex/a.jsonl',conversation('conflict','원본'))
  file('codex/b.jsonl',conversation('conflict','변경'))
  file('codex/partial.jsonl',conversation('partial','시작')+'{')
  file('codex/empty.jsonl','')
  file('codex/broken.jsonl',marker+'\n')
  file('codex/mixed.jsonl',conversation('mixed','hello')+lines([{type:'turn_context',payload:{cwd:temp}}]))
  file('codex/other.jsonl',lines([meta(temp)]))
  file('codex/unsupported.txt',marker)
  file('codex/long.jsonl','x'.repeat(8*1024*1024+1)+'\n')
  truncateSync(file('codex/large.jsonl',''),1024*1024*1024+1)
  file('codex/compressed.jsonl.zst',Buffer.concat(Array(17).fill(zstdCompressSync(Buffer.from((' '.repeat(65535)+'\n').repeat(1024))))))
  file('codex/valid.jsonl',conversation('ok','contact user@example.org','x'.repeat(100000)))
  const header=meta(root)
  header.payload.source={subagent:{}}
  file('codex/no-parent.jsonl',lines([header,{type:'event_msg',payload:{type:'user_message',message:'child'}},stop]))
  manifest()
  const {totals,files,sessions,digest}=await run()
  assert.equal(totals.oversize_files,3)
  // A text file is not a conversation, so it is not counted among the unidentified ones.
  assert.equal(totals.unidentified_files,7)
  assert.equal(totals.unique_sessions,4)
  assert.equal(totals.held,2)
  assert.equal(totals.partial,1)
  assert.equal(totals.new,1)
  assert.equal(totals.body_held,0)
  assert.equal(totals.masked,1)
  assert.equal(files.filter(f=>f.reason==='PROJECT_MISMATCH').length,2)
  assert.deepEqual(sessions.filter(s=>s.status==='held').map(s=>s.reason),['EVENT_CONFLICT','PARENT_UNKNOWN'])
  assert.deepEqual(readdirSync(home),['bindings.json'])
  assert.equal((await run(undefined,digest)).stored,1)
})

test('batch invalidates changed files, inventory, scope and binding and resumes after a failed group',async t=>{
  const {file,scope,manifest,conversation,run,home,binding}=batchFixture(t)
  file('codex/a.jsonl',conversation('a','first'))
  manifest()
  const first=await run()
  file('codex/a.jsonl',conversation('a','other'))
  await assert.rejects(run(undefined,first.digest),/CONFLICT/)
  const edited=await run()
  file('codex/b.jsonl',conversation('b','second'))
  await assert.rejects(run(undefined,edited.digest),/CONFLICT/)
  const added=await run()
  scope[0].source='codex_archive'
  manifest()
  await assert.rejects(run(undefined,added.digest),/CONFLICT/)
  const path=join(home,'bindings.json')
  const prior=readFileSync(path)
  writeFileSync(path,'[]')
  await assert.rejects(run(undefined,added.digest),/UNBOUND/)
  writeFileSync(path,prior)
  assert.deepEqual(readdirSync(home),['bindings.json'])
  const plan=await run()
  const start=Project.prototype.beginWrite
  let attempts=0
  const failure=t.mock.method(Project.prototype,'beginWrite',function(){
    if (++attempts===2) throw Error('interrupted')
    return start.call(this)
  })
  await assert.rejects(run(undefined,plan.digest),/RECOVERY_REQUIRED/)
  failure.mock.restore()
  const id=localKey(binding.project_id,'codex','a')
  const state=join(home,'projects',binding.project_id,'collection',id+'.json')
  const saved=readFileSync(state)
  const retry=await run()
  assert.equal(retry.totals.existing,1)
  assert.equal(retry.totals.new,1)
  assert.equal((await run(undefined,retry.digest)).stored,1)
  assert.equal((await run()).totals.new_events,0)
  assert.deepEqual(readFileSync(state),saved)
})

test('batch verifies archived prefixes, excludes ambiguous tails and detects conflicts with stored events',async t=>{
  const {file,folder,manifest,run,conversation,home,binding}=batchFixture(t)
  folder('codex_archive')
  const old=conversation('s','same')
  file('codex_archive/base.jsonl',old)
  manifest()
  const id=localKey(binding.project_id,'codex','s')
  await run(undefined,(await run()).digest)
  const state=join(home,'projects',binding.project_id,'collection',id+'.json')
  const original=readFileSync(state)
  file('codex/live.jsonl',old+'{')
  const partial=await run()
  assert.equal(partial.totals.partial,1)
  await assert.rejects(run([id]),/INVALID_SELECTION/)
  file('codex/live.jsonl',conversation('s','same','same'))
  const next=await run()
  assert.equal(next.totals.existing_events,1)
  assert.equal(next.totals.new_events,1)
  assert.deepEqual(readFileSync(state),original)
  await run(undefined,next.digest)
  file('codex/live.jsonl',conversation('s','same','changed'))
  const conflict=await run()
  assert.equal(conflict.sessions[0].reason,'CONFLICT')
  assert.equal((await run(undefined,conflict.digest)).stored,0)
  assert.deepEqual(showSession(binding,id).events.map(e=>e.body),['same','same'])
})

test('batch holds unavailable scopes and hardlinks, and refuses overlapping manifests',async t=>{
  const {file,manifest,run,scope,conversation,temp}=batchFixture(t)
  const {linkSync}=await import('node:fs')
  const path=file('codex/linked.jsonl',conversation('s','same'))
  linkSync(path,join(temp,'external.jsonl'))
  scope.push({source:'qwen',root:join(temp,'absent')})
  manifest()
  const result=await run()
  assert.equal(result.totals.files,1)
  assert.equal(result.totals.unavailable,1)
  assert.equal(result.totals.selected,0)
  assert.deepEqual(result.files.map(f=>f.reason),['UNSAFE_SOURCE','SOURCE_READ_FAILED'])
  scope.push({source:'codex_archive',root:path})
  manifest()
  await assert.rejects(run(),/OVERLAPPING_SCOPE/)
})

for (const host of ['claude','qwen']) test(host+' image-only user turn after assistant end_turn resets terminal_turn to false',async t=>{
  const {binding,root,file}=fixture(t)
  const claude=host==='claude'
  const userText={type:'user',uuid:'u1',sessionId:'img-session',cwd:root,provenance:'real_user',
    message:{role:'user',...(claude?{content:[{type:'text',text:'첫 질문'}]}:{parts:[{text:'첫 질문'}]})}}
  const answer1={type:'assistant',uuid:'a1',sessionId:'img-session',cwd:root,
    message:claude?{role:'assistant',content:[{type:'text',text:'첫 답변'}],stop_reason:'end_turn'}:
      {role:'model',parts:[{text:'첫 답변'}]}}
  const imageOnlyUser={type:'user',uuid:'u2',sessionId:'img-session',cwd:root,provenance:'real_user',
    message:{role:'user',...(claude
      ? {content:[{type:'image',source:{type:'base64',media_type:'image/png',data:marker}}]}
      : {parts:[{inlineData:{mimeType:'image/png',data:marker}}]})}}
  const answer2={type:'assistant',uuid:'a2',sessionId:'img-session',cwd:root,
    message:claude?{role:'assistant',content:[{type:'text',text:'이미지 확인 답변'}],stop_reason:'end_turn'}:
      {role:'model',parts:[{text:'이미지 확인 답변'}]}}

  const path=file(host+'-image.jsonl',lines([userText,answer1]))
  const first=await readSource(binding,host,path)
  assert.equal(first.report.terminal_turn,true)
  const saved=storeSession(binding,first.batch,first.parser)
  assert.equal(saved.added,2)

  appendFileSync(path,lines([imageOnlyUser]))
  const afterImage=await readSource(binding,host,path)
  assert.equal(afterImage.report.terminal_turn,false)
  assert.ok(!JSON.stringify(afterImage).includes(marker))
  await assert.rejects(syncSource(binding,host,path,{}),/INCOMPLETE_TURN/)

  // Incremental read from confirmed offset also sees terminal_turn === false and leaks nothing.
  const incPartial=await readIncremental(binding,host,path,{
    cursor:first.batch.cursor,parser:first.parser,start:first.batch.events.length,fileIdHash:first.fileIdHash
  })
  assert.equal(incPartial.metrics.mode,'incremental')
  assert.equal(incPartial.report.terminal_turn,false)
  assert.equal(incPartial.batch,undefined)

  // Subsequent assistant completion restores terminal_turn === true and commits incrementally.
  appendFileSync(path,lines([answer2]))
  const incDone=await readIncremental(binding,host,path,{
    cursor:first.batch.cursor,parser:first.parser,start:first.batch.events.length,fileIdHash:first.fileIdHash
  })
  assert.equal(incDone.metrics.mode,'incremental')
  assert.equal(incDone.report.terminal_turn,true)
  assert.equal(incDone.batch.events.length,1)
  assert.equal(incDone.batch.events[0].body,'이미지 확인 답변')
  assert.equal(storeSession(binding,incDone.batch,incDone.parser).added,1)
  assert.deepEqual(showSession(binding,saved.session_key).events.map(e=>e.body),['첫 질문','첫 답변','이미지 확인 답변'])
})

test('byte-offset incremental JSONL reads only appended tail, preserves parser context, rejects non-JSONL offsets and falls back fail-closed',async t=>{
  const {binding,root,file,temp}=fixture(t)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const header=meta(root)
  header.payload.id='big-codex-session'
  header.payload.source={subagent:{thread_spawn:{parent_thread_id:'parent-thread'}}}
  const pad='가'.repeat(1800)
  const initialRows=[header]
  for (let i=0;i<180;i++) {
    initialRows.push(start,
      completed({type:'UserMessage',id:'u'+i,content:[{type:'text',text:`질문-${i} ${pad}`}]}),
      completed({type:'AgentMessage',id:'a'+i,content:[{type:'Text',text:`답변-${i}`}]}),
      stop)
  }
  // Open a tool call in the prefix whose output will arrive in the incremental tail without repeating tool name.
  initialRows.push(start,
    response({type:'function_call',name:'verify_tool',arguments:marker,call_id:'call-cross-1'}),
    completed({type:'AgentMessage',id:'a-pre',content:[{type:'Text',text:'도구 호출'}]}),
    stop)
  const initialBytes=lines(initialRows)
  const path=file('large.jsonl',initialBytes)
  const full=await readSource(binding,'codex',path)
  assert.equal(full.metrics.mode,'full')
  assert.ok(full.metrics.read_bytes>500_000)
  assert.ok(full.metrics.elapsed_ms>=0)
  const saved=storeSession(binding,full.batch,full.parser)
  assert.equal(saved.status,'stored')

  // Append a small completed turn referencing the earlier call_id.
  const appended=lines([start,
    response({type:'function_call_output',call_id:'call-cross-1',output:marker,status:'completed'}),
    completed({type:'UserMessage',id:'u-tail',content:[{type:'text',text:'후속 지시'}]}),
    completed({type:'AgentMessage',id:'a-tail',content:[{type:'Text',text:'후속 답변'}]}),
    stop])
  appendFileSync(path,appended)
  const appendedBytes=Buffer.byteLength(appended)

  const inc=await readIncremental(binding,'codex',path,{
    cursor:full.batch.cursor,parser:full.parser,start:full.batch.events.length,fileIdHash:full.fileIdHash
  })
  assert.equal(inc.metrics.mode,'incremental')
  assert.ok(inc.metrics.read_bytes<=4096+appendedBytes,
    `expected incremental read_bytes (${inc.metrics.read_bytes}) <= 4096 + ${appendedBytes}`)
  assert.ok(inc.metrics.read_bytes*20<full.metrics.read_bytes,
    `expected incremental read (${inc.metrics.read_bytes}) << full read (${full.metrics.read_bytes})`)
  assert.ok(inc.metrics.elapsed_ms>=0)
  assert.equal(inc.report.terminal_turn,true)
  assert.equal(inc.batch.events.length,3)
  assert.equal(inc.batch.events[0].role,'tool')
  assert.equal(inc.batch.events[0].tool_name,'verify_tool')
  assert.equal(inc.batch.events[0].status,'passed')
  assert.equal(inc.batch.events[1].role,'subagent')
  assert.equal(inc.batch.events[1].parent_session_key,localKey(binding.project_id,'codex','parent-thread'))

  const storedTail=storeSession(binding,inc.batch,inc.parser)
  assert.equal(storedTail.added,3)
  const expectedAll=(await readSource(binding,'codex',path)).batch.events.length
  assert.equal(showSession(binding,saved.session_key,expectedAll-3,5).events.length,3)
  const lastThree=showSession(binding,saved.session_key,expectedAll-3,5).events
  assert.equal(lastThree[0].tool_name,'verify_tool')
  assert.equal(lastThree[1].role,'subagent')
  assert.equal(lastThree[1].parent_session_key,localKey(binding.project_id,'codex','parent-thread'))
  assert.equal(lastThree[2].body,'후속 답변')

  // Never apply JSONL byte offsets to .jsonl.zst or agy.
  const zstPath=file('large.jsonl.zst',zstdCompressSync(readFileSync(path)))
  const zstRead=await readIncremental(binding,'codex',zstPath,{
    cursor:inc.cursor,parser:inc.parser,start:expectedAll,fileIdHash:inc.fileIdHash
  })
  assert.equal(zstRead.metrics.mode,'full')
  assert.equal(zstRead.metrics.fallback_reason,'NON_JSONL')
  assert.equal(zstRead.cursor.format,'zstd')
  assert.equal(zstRead.parser,undefined)
  await assert.rejects(readIncremental(binding,'agy','cli',{
    cursor:inc.cursor,parser:inc.parser,start:expectedAll
  }),{code:'AGY_CLI_NO_READ_ONLY_EXPORT'})

  // Fallback 1: tail hash mismatch (in-place rewrite of tail bytes) -> full reconcile -> CONFLICT.
  const rewrittenPath=file('rewritten.jsonl',readFileSync(path))
  const rewrittenFull=await readSource(binding,'codex',rewrittenPath)
  const rewrittenBuf=readFileSync(rewrittenPath,'utf8').replace('후속 답변','변조 답변')
  writeFileSync(rewrittenPath,rewrittenBuf)
  const afterRewrite=await readIncremental(binding,'codex',rewrittenPath,{
    cursor:rewrittenFull.batch.cursor,parser:rewrittenFull.parser,start:rewrittenFull.batch.events.length
  })
  assert.equal(afterRewrite.metrics.mode,'full')
  assert.equal(afterRewrite.metrics.fallback_reason,'TAIL_HASH_MISMATCH')
  assert.throws(()=>storeSession(binding,afterRewrite.batch,afterRewrite.parser),{code:'CONFLICT'})

  // Fallback 2: atomic file replacement (new inode modifying byte 0 area far before 4 KiB window) -> FILE_REPLACED -> CONFLICT.
  const replacement=join(temp,'replacement.jsonl')
  writeFileSync(replacement,readFileSync(path,'utf8').replace('질문-0','변조-0'))
  renameSync(replacement,path)
  const afterReplace=await readIncremental(binding,'codex',path,{
    cursor:inc.cursor,parser:inc.parser,start:expectedAll,fileIdHash:inc.fileIdHash
  })
  assert.equal(afterReplace.metrics.mode,'full')
  assert.equal(afterReplace.metrics.fallback_reason,'FILE_REPLACED')
  assert.throws(()=>storeSession(binding,afterReplace.batch,afterReplace.parser),{code:'CONFLICT'})

  // Fallback 3: truncation -> TRUNCATED -> SOURCE_CHANGED.
  truncateSync(path,Math.floor(initialBytes.length/2))
  const truncContent=lines([header,start,completed({type:'UserMessage',id:'u0',content:[{type:'text',text:`질문-0 ${pad}`}]}),stop])
  writeFileSync(path,truncContent)
  const afterTrunc=await readIncremental(binding,'codex',path,{
    cursor:inc.cursor,parser:inc.parser,start:expectedAll
  })
  assert.equal(afterTrunc.metrics.mode,'full')
  assert.equal(afterTrunc.metrics.fallback_reason,'TRUNCATED')
  assert.throws(()=>storeSession(binding,afterTrunc.batch,afterTrunc.parser),{code:'SOURCE_CHANGED'})
})

test('opt-in continuous sync enforces digest-gated scope, expansion re-review, UTF-8/incomplete/concurrent/archive/restart and zero-write pause/disable',async t=>{
  const {root,home,temp,file,folder,scope,manifest,binding}=batchFixture(t)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const uMsg=(id,text)=>completed({type:'UserMessage',id,content:[{type:'text',text}]})
  const aMsg=(id,text)=>completed({type:'AgentMessage',id,content:[{type:'Text',text}]})

  const codexHeader=meta(root)
  codexHeader.payload.id='cont-codex'
  const codexPath=file('codex/live.jsonl',lines([codexHeader,start,uMsg('u1','초기 질문 '+('가'.repeat(3000))),aMsg('a1','초기 답변'),stop]))
  folder('codex_archive')
  folder('claude')
  const claudeRow=(uuid,type,text,extra={})=>({type,uuid,sessionId:'cont-claude',cwd:root,
    message:{role:type==='user'?'user':'assistant',content:[{type:'text',text}],...(type==='assistant'?{stop_reason:'end_turn'}:{})},...extra})
  file('claude/main.jsonl',lines([claudeRow('cu1','user','클로드 질문'),claudeRow('ca1','assistant','클로드 답변')]))
  folder('agy_cli')
  file('agy_cli/internal.db',marker)
  const scopePath=manifest()

  const cli=(args,status=0)=>{
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','sync',...args],
      {cwd:root,encoding:'utf8',timeout:10000})
    assert.equal(r.status,status,r.stdout+r.stderr)
    assert.ok(!r.stdout.includes(marker) && !r.stdout.includes('live.jsonl') && !r.stdout.includes(temp))
    return JSON.parse(r.stdout)
  }

  // Disabled initially -> 0 writes on status & run.
  assert.equal(cli(['status']).state,'disabled')
  assert.equal(cli(['run'],3).code,'SYNC_DISABLED')
  assert.deepEqual(readdirSync(home),['bindings.json'])

  // Digest-gated enable preview writes 0 files and rejects wrong digest.
  const preview=cli(['enable','--source',scopePath,'--dry-run'])
  assert.equal(preview.status,'preview')
  assert.equal(preview.blocked.agy_cli,'AGY_CLI_NO_READ_ONLY_EXPORT')
  assert.deepEqual(readdirSync(home),['bindings.json'])
  assert.equal(cli(['enable','--source',scopePath,'--apply','0'.repeat(64)],3).code,'CONFLICT')
  assert.deepEqual(readdirSync(home),['bindings.json'])

  // Activate scope & verify status.
  const enabled=cli(['enable','--source',scopePath,'--apply',preview.digest])
  assert.equal(enabled.status,'enabled')
  const st=cli(['status'])
  assert.equal(st.state,'active')
  assert.equal(st.sources.codex_jsonl.enabled,true)
  assert.equal(st.sources.claude.enabled,true)
  assert.equal(st.sources.agy_cli.blocked_reason,'AGY_CLI_NO_READ_ONLY_EXPORT')

  // Initial sync run collects codex + claude and holds agy_cli as blocked.
  const firstRun=cli(['run'])
  assert.equal(firstRun.status,'synced')
  assert.equal(firstRun.stored_sessions,2)
  assert.equal(firstRun.added_events,4)
  assert.equal(firstRun.metrics.full_reads,2)

  // Unchanged re-run reads 0 bytes.
  const idleRun=cli(['run'])
  assert.equal(idleRun.added_events,0)
  assert.equal(idleRun.unchanged_files,2)
  assert.equal(idleRun.metrics.read_bytes,0)

  // Scope expansion without re-review -> rejected with SCOPE_CHANGED and 0 writes.
  const qwenDir=folder('qwen')
  file('qwen/session.jsonl',lines([
    {type:'user',uuid:'qu1',sessionId:'cont-qwen',cwd:root,provenance:'real_user',message:{role:'user',parts:[{text:'큐웬 질문'}]}},
    {type:'assistant',uuid:'qa1',sessionId:'cont-qwen',cwd:root,message:{role:'model',parts:[{text:'큐웬 답변'}]}}
  ]))
  manifest()
  const projectDir=join(home,'projects',binding.project_id)
  const snapshotDir=dir=>{
    const out={}
    for (const rel of readdirSync(dir,{recursive:true})) {
      const full=join(dir,rel)
      try {out[rel]=readFileSync(full,'hex')} catch {}
    }
    return out
  }
  const beforeExpand=snapshotDir(projectDir)
  assert.equal(cli(['run'],3).code,'SCOPE_CHANGED')
  assert.deepEqual(snapshotDir(projectDir),beforeExpand)

  // Re-review expanded scope & apply -> discovers qwen file while keeping codex/claude incremental.
  const expandPreview=cli(['enable','--source',scopePath,'--dry-run'])
  assert.equal(expandPreview.expansion.expanded,true)
  assert.equal(expandPreview.expansion.added_entries,1)
  cli(['enable','--source',scopePath,'--apply',expandPreview.digest])
  const afterExpand=cli(['run'])
  assert.equal(afterExpand.stored_sessions,1)
  assert.equal(afterExpand.added_events,2)
  assert.equal(afterExpand.unchanged_files,2)
  assert.ok(qwenDir)

  // New file auto-discovered inside already-approved codex directory.
  const h2=meta(root); h2.payload.id='cont-codex-new'
  file('codex/new-session.jsonl',lines([h2,start,uMsg('nu1','새 파일 질문'),aMsg('na1','새 파일 답변'),stop]))
  const newFileRun=cli(['run'])
  assert.equal(newFileRun.stored_sessions,1)
  assert.equal(newFileRun.added_events,2)

  // Partial UTF-8 multibyte split + incomplete turn -> deferred, confirmed offset preserved.
  const partialLine=JSON.stringify({timestamp,...uMsg('u2','달빛 🌙 확인')})+'\n'
  const rawBuf=Buffer.from(partialLine,'utf8')
  const emojiOffset=rawBuf.indexOf(Buffer.from('🌙'))
  appendFileSync(codexPath,Buffer.concat([Buffer.from(lines([start])),rawBuf.subarray(0,emojiOffset+2)]))
  const deferredRun=cli(['run'])
  assert.equal(deferredRun.added_events,0)
  assert.equal(deferredRun.deferred,1)
  assert.equal(deferredRun.metrics.incremental_reads,1)

  // Complete UTF-8 line + stop -> fresh child process (process restart) reads incrementally and stores exact emoji!
  const tail2=Buffer.from(lines([aMsg('a2','달빛 완료'),stop]))
  appendFileSync(codexPath,Buffer.concat([rawBuf.subarray(emojiOffset+2),tail2]))
  const afterRestart=cli(['run'])
  assert.equal(afterRestart.added_events,2)
  assert.equal(afterRestart.metrics.incremental_reads,1)
  const expectedDelta=Buffer.byteLength(lines([start]))+rawBuf.length+tail2.length
  assert.ok(afterRestart.metrics.read_bytes<=4096+expectedDelta,
    `expected read_bytes (${afterRestart.metrics.read_bytes}) <= 4096 + ${expectedDelta}`)
  assert.ok(afterRestart.metrics.read_bytes<readFileSync(codexPath).length)
  const codexKey=localKey(binding.project_id,'codex','cont-codex')
  assert.deepEqual(showSession(binding,codexKey).events.map(e=>e.body).slice(-2),['달빛 🌙 확인','달빛 완료'])

  // Concurrent append during bounded in-process polling.
  const syncStateFile=join(projectDir,'collection','sync-state.json')
  const readSyncState=()=>{
    if (!existsSync(syncStateFile)) return undefined
    return JSON.parse(readFileSync(syncStateFile,'utf8'))
  }
  const beforeLastRun=readSyncState()?.last_run_at
  while (new Date().toISOString()===beforeLastRun) await delay(2)
  const pollRun=runSync(binding,{interval:'1',cycles:'3'})
  await waitFor(()=>{
    const s=readSyncState()
    return Boolean(s?.last_run_at && s.last_run_at!==beforeLastRun)
  },10_000,pollRun)
  const cycle0RunAt=readSyncState().last_run_at
  appendFileSync(codexPath,lines([start,uMsg('u3','동시 추가')]))
  await waitFor(()=>{
    const s=readSyncState()
    return Boolean(s?.last_run_at && s.last_run_at!==cycle0RunAt &&
      Object.values(s.files).some(f=>f.session_key===codexKey && f.status==='partial'))
  },10_000,pollRun)
  appendFileSync(codexPath,lines([aMsg('a3','동시 완료'),stop]))
  const polled=await pollRun
  assert.equal(polled.added_events,2)
  assert.ok(polled.deferred>=1)
  assert.ok(polled.metrics.incremental_reads>=2)
  assert.deepEqual(showSession(binding,codexKey).events.map(e=>e.body).slice(-2),['동시 추가','동시 완료'])

  // Archive move (.jsonl moved to codex_archive + .jsonl.zst copy) -> 0 duplicates, 0 conflicts.
  const movedPath=join(temp,'codex_archive','live.jsonl')
  renameSync(codexPath,movedPath)
  file('codex_archive/live.jsonl.zst',zstdCompressSync(readFileSync(movedPath)))
  const archiveRun=cli(['run'])
  assert.equal(archiveRun.added_events,0)
  assert.equal(archiveRun.held,0)
  assert.equal(showSession(binding,codexKey).events.length,6)

  // Pause enforces ZERO writes even when new completed turns arrive.
  assert.equal(cli(['pause']).status,'paused')
  assert.equal(cli(['status']).state,'paused')
  const beforePause=snapshotDir(projectDir)
  appendFileSync(movedPath,lines([start,uMsg('u4','중지 중 추가'),aMsg('a4','중지 중 답변'),stop]))
  assert.equal(cli(['run'],3).code,'SYNC_PAUSED')
  assert.deepEqual(snapshotDir(projectDir),beforePause)

  // Disable enforces ZERO writes while preserving stored L0 & allowing reindex.
  assert.equal(cli(['disable']).status,'disabled')
  assert.equal(cli(['status']).state,'disabled')
  const beforeDisable=snapshotDir(projectDir)
  assert.equal(cli(['run'],3).code,'SYNC_DISABLED')
  assert.deepEqual(snapshotDir(projectDir),beforeDisable)
  assert.equal(showSession(binding,codexKey).events.length,6)
  // Reindex works cleanly alongside collection/sync-state.json.
  const reindexRes=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','reindex'],
    {cwd:root,encoding:'utf8',timeout:8000})
  assert.equal(reindexRes.status,0,reindexRes.stdout+reindexRes.stderr)
  assert.equal(JSON.parse(reindexRes.stdout).sessions,4)

  // Verify programmatic exports work as expected too.
  assert.equal(syncStatus(binding).state,'disabled')
  const rePlan=enableSync(binding,scopePath)
  assert.equal(enableSync(binding,scopePath,rePlan.digest).status,'enabled')
  assert.equal(pauseSync(binding).status,'paused')
  assert.equal(disableSync(binding).status,'disabled')
})

import { handoff, resume } from '../dist/domain/handoffs.js'
import { importStatus } from '../dist/adapters/relay/import.js'
import { derive, discoverCandidates, episode } from '../dist/store/episodes.js'
import { approve, propose, review } from '../dist/domain/knowledge.js'
import { recall } from '../dist/retrieval/query.js'
import { rebuildSessions, transaction } from '../dist/store/session-index.js'
import { episodeId, readLinks } from '../dist/store/session-links.js'
import { DatabaseSync } from 'node:sqlite'

test('host-aware task boundaries separate switch/end/idle across Codex, Claude and Qwen, link explicit multi-session evidence including Relay checks, and leave ambiguous or same-title sessions L0-only',async t=>{
  const {root,home,temp,file,folder,manifest,binding}=batchFixture(t)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const at=(iso,row)=>JSON.stringify({timestamp:iso,...row})+'\n'
  const uMsg=(id,text,extra={})=>completed({type:'UserMessage',id,content:[{type:'text',text}],...extra})
  const aMsg=(id,text,extra={})=>completed({type:'AgentMessage',id,content:[{type:'Text',text}],...extra})
  const execCheck=(task,exit,origin={})=>check(binding,task,[],[process.execPath,'-e','process.exit('+exit+')'],undefined,'verify',origin).evidence_id

  folder('claude')
  folder('qwen')

  // 1. Multi-session linkage across Codex + Claude + Qwen for single task 'cache-fix'
  const eFail=execCheck('cache-fix',1,{event:{host:'codex',session_id:'multi-codex',event_id:'mc-u1'}})
  const h1=withProject(binding,p=>handoff(p,{
    task_id:'cache-fix',request_id:'h-multi',progress:'Codex 실패 원인 확인',
    next_action:'Claude에서 수정 후 재검사',failed_attempts:['초기 검증 실패'],evidence_ids:[eFail]
  }).handoff_id)
  const ePass=execCheck('cache-fix',0,{event:{host:'claude',session_id:'multi-claude',event_id:'cl-u1'}})
  const sha='a'.repeat(40)
  const relayRaw={
    runId:'relay-run-cache',worktreePath:root,agent:'qwen',status:'completed',
    executionPhase:'final_gate',startBaselineSha:sha,verifiedCheckpointSha:sha,finalCommitSha:sha,landed:false,
    slices:[{sliceId:'s1',status:'completed',verifiedCommitSha:sha}],
    timeline:[{
      id:'ver-pass',eventType:'verification',invocationId:'inv-1',timestamp:'2026-12-13T10:15:00.000Z',
      details:{sliceId:'s1',attemptId:'a1',phase:'final_gate',commandIndex:0,passed:true,exitCode:0,timedOut:false,processSettled:true}
    }]
  }
  const relayPreview=importStatus(binding,'relay-run-cache','cache-fix',relayRaw)
  importStatus(binding,'relay-run-cache','cache-fix',relayRaw,relayPreview.digest)
  const relayCheckId=withProject(binding,p=>[...p.entries.values()].find(e=>e.record.kind==='evidence' && e.record.source==='relay').record.id)

  const hCodex=meta(root); hCodex.payload.id='multi-codex'
  file('codex/multi.jsonl',
    at('2026-12-13T10:00:00.000Z',hCodex)+
    at('2026-12-13T10:00:01.000Z',start)+
    at('2026-12-13T10:00:02.000Z',uMsg('mc-u1','캐시 무효화 오류를 조사해줘'))+
    at('2026-12-13T10:00:05.000Z',aMsg('mc-a1','변경: 실패 원인 파악'))+
    at('2026-12-13T10:00:06.000Z',stop))

  // Claude session links explicitly via H1 UUID (no task_id field on JSONL) + check E2
  file('claude/multi.jsonl',
    at('2026-12-13T10:05:00.000Z',{type:'user',uuid:'cl-u1',sessionId:'multi-claude',cwd:root,
      message:{role:'user',content:[{type:'text',text:`인계 ${h1} 이어서 수정`}]}})+
    at('2026-12-13T10:05:10.000Z',{type:'assistant',uuid:'cl-a1',sessionId:'multi-claude',cwd:root,
      message:{role:'assistant',content:[{type:'text',text:'변경: 캐시 키 정규화 적용'}],stop_reason:'end_turn'}}))

  // Qwen session links explicitly via imported Relay run_id
  file('qwen/multi.jsonl',
    at('2026-12-13T10:16:00.000Z',{type:'user',uuid:'qw-u1',sessionId:'multi-qwen',cwd:root,provenance:'real_user',
      message:{role:'user',parts:[{text:'run_id: relay-run-cache 최종 검증 확인'}]}})+
    at('2026-12-13T10:16:05.000Z',{type:'assistant',uuid:'qw-a1',sessionId:'multi-qwen',cwd:root,
      message:{role:'model',parts:[{text:'남은 일: 릴리스 대기'}]}}))

  // 2. Two tasks inside ONE Codex session (switch boundary) + sandwiched unanchored turn (L0-only)
  const eAlpha=execCheck('task-alpha',0)
  const eBeta=execCheck('task-beta',0)
  const hSwitch=meta(root); hSwitch.payload.id='switch-session'
  file('codex/switch.jsonl',
    at('2026-12-13T10:20:00.000Z',hSwitch)+
    at('2026-12-13T10:20:01.000Z',start)+
    at('2026-12-13T10:20:02.000Z',uMsg('sw-1',`알파 작업 확인 ${eAlpha}`,{task_id:'task-alpha'}))+
    at('2026-12-13T10:20:03.000Z',aMsg('sw-2','변경: 알파 완료'))+
    at('2026-12-13T10:20:04.000Z',stop)+
    at('2026-12-13T10:21:00.000Z',start)+
    at('2026-12-13T10:21:01.000Z',uMsg('sw-mid-u','중간잡담분리확인'))+
    at('2026-12-13T10:21:02.000Z',aMsg('sw-mid-a','네'))+
    at('2026-12-13T10:21:03.000Z',stop)+
    at('2026-12-13T10:22:00.000Z',start)+
    at('2026-12-13T10:22:01.000Z',uMsg('sw-3',`베타 작업 확인 ${eBeta}`,{task_id:'task-beta'}))+
    at('2026-12-13T10:22:02.000Z',aMsg('sw-4','변경: 베타 완료'))+
    at('2026-12-13T10:22:03.000Z',stop))

  // 3. Intra-session idle boundary (45-min gap) + open handoff must NEVER be closed by elapsed time
  const eIdle=execCheck('task-idle',0)
  const hIdle=withProject(binding,p=>handoff(p,{
    task_id:'task-idle',request_id:'h-idle',progress:'유휴 전 진행',next_action:'유휴 후 계속',
    failed_attempts:[],evidence_ids:[eIdle]
  }).handoff_id)
  const hIdleMeta=meta(root); hIdleMeta.payload.id='idle-session'
  file('codex/idle.jsonl',
    at('2026-12-13T09:00:00.000Z',hIdleMeta)+
    at('2026-12-13T09:00:01.000Z',start)+
    at('2026-12-13T09:00:02.000Z',uMsg('id-1',`유휴 작업 ${hIdle}`,{task_id:'task-idle'}))+
    at('2026-12-13T09:00:05.000Z',aMsg('id-2','변경: 유휴 전 저장'))+
    at('2026-12-13T09:00:06.000Z',stop)+
    at('2026-12-13T09:45:00.000Z',start)+
    at('2026-12-13T09:45:01.000Z',uMsg('id-3','유휴후미연결잡담'))+
    at('2026-12-13T09:45:02.000Z',aMsg('id-4','응답'))+
    at('2026-12-13T09:45:03.000Z',stop))

  // 4. Same-title unrelated tasks + unlinked same-title session + ambiguous mixed-task session + decision-only (no L1 check)
  const eSameA=execCheck('same-a',0)
  const eSameB=execCheck('same-b',0)
  const hSameA=meta(root); hSameA.payload.id='same-a-session'
  file('codex/same-a.jsonl',
    at('2026-12-13T10:30:00.000Z',hSameA)+
    at('2026-12-13T10:30:01.000Z',start)+
    at('2026-12-13T10:30:02.000Z',uMsg('sa-1',`캐시 수정 작업 ${eSameA}`,{task_id:'same-a'}))+
    at('2026-12-13T10:30:03.000Z',aMsg('sa-2','변경: A 방식'))+
    at('2026-12-13T10:30:04.000Z',stop))
  file('claude/same-b.jsonl',
    at('2026-12-13T10:31:00.000Z',{type:'user',uuid:'sb-1',sessionId:'same-b-session',cwd:root,task_id:'same-b',
      message:{role:'user',content:[{type:'text',text:`캐시 수정 작업 ${eSameB}`}]}})+
    at('2026-12-13T10:31:05.000Z',{type:'assistant',uuid:'sb-2',sessionId:'same-b-session',cwd:root,
      message:{role:'assistant',content:[{type:'text',text:'변경: B 방식'}],stop_reason:'end_turn'}}))
  file('qwen/unlinked-same-title.jsonl',
    at('2026-12-13T10:32:00.000Z',{type:'user',uuid:'ut-1',sessionId:'unlinked-title',cwd:root,provenance:'real_user',
      message:{role:'user',parts:[{text:'캐시 수정 작업'}]}})+
    at('2026-12-13T10:32:05.000Z',{type:'assistant',uuid:'ut-2',sessionId:'unlinked-title',cwd:root,
      message:{role:'model',parts:[{text:'변경: 연결 없음'}]}}))
  const hAmb=meta(root); hAmb.payload.id='ambiguous-session'
  file('codex/ambiguous.jsonl',
    at('2026-12-13T10:33:00.000Z',hAmb)+
    at('2026-12-13T10:33:01.000Z',start)+
    at('2026-12-13T10:33:02.000Z',uMsg('amb-1',`혼합 참조 ${eSameA} 및 ${eSameB}`))+
    at('2026-12-13T10:33:03.000Z',aMsg('amb-2','모호한 응답'))+
    at('2026-12-13T10:33:04.000Z',stop))
  const hDec=meta(root); hDec.payload.id='decision-only-session'
  file('codex/decision-only.jsonl',
    at('2026-12-13T10:34:00.000Z',hDec)+
    at('2026-12-13T10:34:01.000Z',start)+
    at('2026-12-13T10:34:02.000Z',uMsg('dec-1','앞으로 JSON 출력만 유지하기로 결정한다',{task_id:'decision-only'}))+
    at('2026-12-13T10:34:03.000Z',aMsg('dec-2','알겠습니다'))+
    at('2026-12-13T10:34:04.000Z',stop))

  const scopePath=manifest()
  const en=enableSync(binding,scopePath)
  enableSync(binding,scopePath,en.digest)

  // Snapshot v1 record directories before sync to prove handoff/closure/relay/evidence/wiki stay untouched.
  const projectDir=join(home,'projects',binding.project_id)
  const snapFolders=()=>{
    const out={}
    for (const folderName of ['evidence','handoffs','notes','wiki','closures','relay']) {
      const dir=join(projectDir,folderName)
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir).sort()) out[folderName+'/'+name]=readFileSync(join(dir,name),'hex')
    }
    return out
  }
  const beforeV1=snapFolders()

  const nowMs=Date.parse('2026-12-13T10:40:00.000Z')
  const synced=await runSync(binding,{now:nowMs,idleMs:30*60*1000})
  assert.equal(synced.status,'synced')
  assert.equal(synced.held,0)
  assert.deepEqual(synced.boundaries.failed,[])
  assert.equal(synced.boundaries.conflicts,0)
  assert.equal(synced.boundaries.skipped_no_evidence,1)

  // Only the linked lesson and the user decision may be added.
  const afterV1=snapFolders()
  const added=synced.boundaries.proposal_ids.map(id=>'notes/'+id+'.json')
  assert.deepEqual(Object.keys(afterV1).filter(k=>!(k in beforeV1)).sort(),added.sort())
  assert.deepEqual(Object.fromEntries(Object.entries(afterV1).filter(([k])=>!added.includes(k))),beforeV1)
  assert.deepEqual(synced.boundaries.proposal_ids.map(id=>withProject(binding,p=>review(p,id).category)).sort(),['decision','lesson'])
  assert.ok(synced.boundaries.held.some(h=>h.reason==='AMBIGUOUS_TASK'))
  const stage=syncStatus(binding).derivation
  assert.equal(stage.proposed,2)
  assert.equal(stage.held,synced.boundaries.held.length)
  assert.ok(stage.reasons.includes('AMBIGUOUS_TASK'))

  // Verify multi-session linkage across Codex + Claude + Qwen for 'cache-fix'
  const epMulti=transaction(binding,false,p=>episode(p,'cache-fix'))
  assert.equal(epMulti.sources.length,3)
  assert.deepEqual(new Set(epMulti.evidence_ids),new Set([eFail,ePass,relayCheckId]))
  assert.equal(epMulti.failures.length,1)
  assert.equal(epMulti.result,'passed')

  // Verify switch boundary separated task-alpha and task-beta inside one session and kept middle turn L0-only
  const epAlpha=transaction(binding,false,p=>episode(p,'task-alpha'))
  const epBeta=transaction(binding,false,p=>episode(p,'task-beta'))
  assert.equal(epAlpha.sources.length,1)
  assert.equal(epAlpha.sources[0].first_seq,0)
  assert.equal(epAlpha.sources[0].last_seq,1)
  assert.equal(epBeta.sources.length,1)
  assert.equal(epBeta.sources[0].first_seq,4)
  assert.equal(epBeta.sources[0].last_seq,5)
  assert.ok(!JSON.stringify(epAlpha).includes('중간잡담분리확인') && !JSON.stringify(epAlpha).includes('베타'))
  assert.ok(!JSON.stringify(epBeta).includes('중간잡담분리확인') && !JSON.stringify(epBeta).includes('알파'))
  const switchEv=synced.boundaries.events.find(e=>e.task_id==='task-alpha')
  assert.equal(switchEv?.boundary,'switch')

  // Verify idle boundary committed Turn 1 only, left post-idle chat L0-only, and did NOT close open handoff H_idle
  const epIdle=transaction(binding,false,p=>episode(p,'task-idle'))
  assert.equal(epIdle.sources.length,1)
  assert.equal(epIdle.sources[0].first_seq,0)
  assert.equal(epIdle.sources[0].last_seq,1)
  assert.ok(!JSON.stringify(epIdle).includes('유휴후미연결잡담'))
  const idleEv=synced.boundaries.events.find(e=>e.task_id==='task-idle')
  assert.equal(idleEv?.boundary,'idle')
  const idleResumed=withProject(binding,p=>resume(p,{task_id:'task-idle'}))
  assert.equal(idleResumed.status,'ready')
  assert.equal(idleResumed.handoffs[0].id,hIdle)

  // Verify same-title tasks stay strictly isolated; unlinked same-title & ambiguous stay L0-only; decision-only creates no episode
  const epSameA=transaction(binding,false,p=>episode(p,'same-a'))
  const epSameB=transaction(binding,false,p=>episode(p,'same-b'))
  assert.deepEqual(epSameA.evidence_ids,[eSameA])
  assert.deepEqual(epSameB.evidence_ids,[eSameB])
  assert.equal(epSameA.sources.length,1)
  assert.equal(epSameB.sources.length,1)
  assert.throws(()=>transaction(binding,false,p=>episode(p,'decision-only')),/INVALID_REFERENCE/)
  const unlinkedKey=localKey(binding.project_id,'qwen','unlinked-title')
  const ambiguousKey=localKey(binding.project_id,'codex','ambiguous-session')
  assert.equal(showSession(binding,unlinkedKey).events.length,2)
  assert.equal(showSession(binding,ambiguousKey).events.length,2)
  assert.ok(!JSON.stringify([epMulti,epAlpha,epBeta,epIdle,epSameA,epSameB]).includes(unlinkedKey))
  assert.ok(!JSON.stringify([epMulti,epAlpha,epBeta,epIdle,epSameA,epSameB]).includes(ambiguousKey))

  // Re-run immediately: 0 bytes read, 0 newly recovered boundaries, 0 duplicates
  const rerun=await runSync(binding,{now:nowMs,idleMs:30*60*1000})
  assert.equal(rerun.metrics.read_bytes,0)
  assert.equal(rerun.boundaries.recovered,0)
  assert.deepEqual(rerun.boundaries.events,[])
  assert.deepEqual(rerun.boundaries.proposal_ids,[])
  assert.deepEqual(snapFolders(),afterV1)
})

test('fault-injection recovery handles missed end signals, post-L0 crashes, L2 derive failures, mid-L2 crashes and incremental appends exactly once',async t=>{
  const {root,home,file,manifest,binding}=batchFixture(t)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const at=(iso,row)=>JSON.stringify({timestamp:iso,...row})+'\n'
  const uMsg=(id,text,extra={})=>completed({type:'UserMessage',id,content:[{type:'text',text}],...extra})
  const aMsg=(id,text,extra={})=>completed({type:'AgentMessage',id,content:[{type:'Text',text}],...extra})
  const execCheck=(task,exit)=>check(binding,task,[],[process.execPath,'-e','process.exit('+exit+')']).evidence_id

  const e1=execCheck('recover-1',1)
  const e2=execCheck('recover-1',0)
  const h1=meta(root); h1.payload.id='recover-session'
  const recoverPath=file('codex/recover.jsonl',
    at('2026-12-13T11:00:00.000Z',h1)+
    at('2026-12-13T11:00:01.000Z',start)+
    at('2026-12-13T11:00:02.000Z',uMsg('r-u1',`복구 1차 ${e1}`,{task_id:'recover-1'}))+
    at('2026-12-13T11:00:03.000Z',aMsg('r-a1','변경: 1차 시도'))+
    at('2026-12-13T11:00:04.000Z',stop))
  const scopePath=manifest()
  const en=enableSync(binding,scopePath)
  enableSync(binding,scopePath,en.digest)

  // Fault 1: Post-L0 commit crash (L0 committed directly, boundary never derived yet).
  const initialRead=await readSource(binding,'codex',recoverPath)
  const stored=storeSession(binding,initialRead.batch,initialRead.parser)
  assert.equal(stored.added,2)
  assert.throws(()=>transaction(binding,false,p=>episode(p,'recover-1')),/INVALID_REFERENCE/)

  // Next runSync recovers the unprocessed [0..1] range ONCE.
  const pass1=await runSync(binding)
  assert.equal(pass1.boundaries.recovered,1)
  assert.equal(pass1.boundaries.events[0].first_seq,0)
  assert.equal(pass1.boundaries.events[0].last_seq,1)
  assert.equal(pass1.boundaries.events[0].processed,1)
  assert.equal(transaction(binding,false,p=>episode(p,'recover-1')).sources.length,1)

  // Immediate re-run recovers 0 (idempotent, 0 duplicates).
  const pass2=await runSync(binding)
  assert.equal(pass2.boundaries.recovered,0)
  assert.equal(pass2.metrics.read_bytes,0)

  // Case 2: Incremental append adds Turn 2 [2..3] -> ONLY [2..3] is processed (processed === 1, disjoint links).
  appendFileSync(recoverPath,
    at('2026-12-13T11:02:00.000Z',start)+
    at('2026-12-13T11:02:01.000Z',uMsg('r-u2',`복구 2차 ${e2}`,{task_id:'recover-1'}))+
    at('2026-12-13T11:02:02.000Z',aMsg('r-a2','변경: 2차 성공'))+
    at('2026-12-13T11:02:03.000Z',stop))
  const pass3=await runSync(binding)
  assert.equal(pass3.added_events,2)
  assert.equal(pass3.metrics.incremental_reads,1)
  assert.equal(pass3.boundaries.recovered,1)
  assert.equal(pass3.boundaries.events[0].first_seq,2)
  assert.equal(pass3.boundaries.events[0].last_seq,3)
  assert.equal(pass3.boundaries.events[0].processed,1)
  const epAfterAppend=transaction(binding,false,p=>episode(p,'recover-1'))
  assert.equal(epAfterAppend.sources.length,2)
  assert.deepEqual(epAfterAppend.sources.map(s=>[s.first_seq,s.last_seq]),[[0,1],[2,3]])
  assert.deepEqual(epAfterAppend.evidence_ids,[e1,e2])
  assert.equal(epAfterAppend.failures.length,1)
  assert.equal(epAfterAppend.result,'passed')
  assert.equal((await runSync(binding)).boundaries.recovered,0)

  // Fault 3: Manual syncSource --boundary commits L0, records pending boundary, then derive fails!
  const eManual=execCheck('manual-recover',0)
  const hManual=meta(root); hManual.payload.id='manual-session'
  const manualPath=file('manual-outside-scope.jsonl',
    at('2026-12-13T11:05:00.000Z',hManual)+
    at('2026-12-13T11:05:01.000Z',start)+
    at('2026-12-13T11:05:02.000Z',uMsg('m-u1','수동 경계 복구 시험'))+
    at('2026-12-13T11:05:03.000Z',aMsg('m-a1','변경: 수동 완료'))+
    at('2026-12-13T11:05:04.000Z',stop))
  const manualOpts={boundary:'end',task:'manual-recover',from:'0',ids:[eManual]}
  const manualPlan=await syncSource(binding,'codex',manualPath,manualOpts)
  const origBeginWrite=Project.prototype.beginWrite
  let writeCalls=0
  const failManualDerive=t.mock.method(Project.prototype,'beginWrite',function(){
    writeCalls++
    // Call 1: importSession L0 commit, Call 2: recordPendingBoundary, Call 3: derive apply -> inject failure!
    if (writeCalls===3) throw Error('injected derive failure')
    return origBeginWrite.call(this)
  })
  await assert.rejects(syncSource(binding,'codex',manualPath,manualOpts,manualPlan.digest),/DERIVE_/)
  failManualDerive.mock.restore()

  // L0 is preserved intact and pending boundary is durably recorded in collection/<session_key>.json.
  assert.equal(showSession(binding,manualPlan.session_key).events.length,2)
  const projectDir=join(home,'projects',binding.project_id)
  const manualStatePath=join(projectDir,'collection',manualPlan.session_key+'.json')
  assert.equal(JSON.parse(readFileSync(manualStatePath,'utf8')).boundaries[0].status,'pending')
  assert.throws(()=>transaction(binding,false,p=>episode(p,'manual-recover')),/INVALID_REFERENCE/)

  // Next runSync recovers the pending manual boundary ONCE and confirms it.
  const passManual=await runSync(binding)
  assert.equal(passManual.boundaries.recovered,1)
  assert.equal(passManual.boundaries.events[0].task_id,'manual-recover')
  assert.equal(passManual.boundaries.events[0].processed,1)
  assert.equal(JSON.parse(readFileSync(manualStatePath,'utf8')).boundaries[0].status,'confirmed')
  const epManual=transaction(binding,false,p=>episode(p,'manual-recover'))
  assert.deepEqual(epManual.evidence_ids,[eManual])
  assert.equal((await runSync(binding)).boundaries.recovered,0)

  // Fault 4: Mid-L2 crash (session-links exists on disk, but episodes/<id>.json and SQLite rows are missing).
  const manualEpId=transaction(binding,false,p=>episodeId(p,'manual-recover'))
  rmSync(join(projectDir,'episodes',manualEpId+'.json'))
  const rawDb=new DatabaseSync(join(projectDir,'index.sqlite'))
  try { rawDb.exec('DELETE FROM episodes; DELETE FROM session_refs') } finally { rawDb.close() }
  const passMidCrash=await runSync(binding)
  assert.ok(passMidCrash.boundaries.recovered>=1)
  assert.deepEqual(transaction(binding,false,p=>episode(p,'manual-recover')),epManual)
  assert.equal(transaction(binding,false,p=>readLinks(p,manualEpId)).links.length,1)
  assert.equal((await runSync(binding)).boundaries.recovered,0)

  // Fault 5: L2 derivation failure during runSync itself -> L0 preserved, next runSync recovers ONCE.
  const eSyncFail=execCheck('sync-fail-task',0)
  const hSf=meta(root); hSf.payload.id='sync-fail-session'
  file('codex/sync-fail.jsonl',
    at('2026-12-13T11:10:00.000Z',hSf)+
    at('2026-12-13T11:10:01.000Z',start)+
    at('2026-12-13T11:10:02.000Z',uMsg('sf-1',`동기화 실패 복구 ${eSyncFail}`,{task_id:'sync-fail-task'}))+
    at('2026-12-13T11:10:03.000Z',aMsg('sf-2','변경: 복구 대기'))+
    at('2026-12-13T11:10:04.000Z',stop))
  let syncWrites=0
  const failSyncDerive=t.mock.method(Project.prototype,'beginWrite',function(){
    syncWrites++
    // Call 1: storeSession L0, Call 2: saveSyncState, Call 3: recordPendingBoundary, Call 4: derive apply -> inject failure!
    if (syncWrites===4) throw Error('injected sync derive failure')
    return origBeginWrite.call(this)
  })
  const failedPass=await runSync(binding)
  failSyncDerive.mock.restore()
  assert.equal(failedPass.added_events,2)
  assert.equal(failedPass.boundaries.failed.length,1)
  assert.equal(failedPass.boundaries.failed[0].task_id,'sync-fail-task')
  assert.equal(syncStatus(binding).derivation.status,'failed')
  assert.equal(syncStatus(binding).collection.added_events,2)
  assert.equal(syncStatus(binding).derivation.failed,1)
  assert.equal(showSession(binding,localKey(binding.project_id,'codex','sync-fail-session')).events.length,2)
  assert.throws(()=>transaction(binding,false,p=>episode(p,'sync-fail-task')),/INVALID_REFERENCE/)

  const recoveredSync=await runSync(binding)
  assert.equal(syncStatus(binding).derivation.status,'complete')
  assert.equal(recoveredSync.boundaries.recovered,1)
  assert.equal(recoveredSync.boundaries.events[0].task_id,'sync-fail-task')
  assert.equal(recoveredSync.boundaries.events[0].processed,1)
  assert.deepEqual(transaction(binding,false,p=>episode(p,'sync-fail-task')).evidence_ids,[eSyncFail])
  assert.equal((await runSync(binding)).boundaries.recovered,0)

  // Fault 6: SQLite index loss + session reindex preserves boundaries, links and episodes with 0 re-derivation.
  for (const suffix of ['','-wal','-shm']) rmSync(join(projectDir,'index.sqlite'+suffix),{force:true})
  withProject(binding,p=>{ rebuildSessions(p) },true)
  assert.deepEqual(transaction(binding,false,p=>episode(p,'recover-1')),epAfterAppend)
  assert.deepEqual(transaction(binding,false,p=>episode(p,'manual-recover')),epManual)
  assert.equal((await runSync(binding)).boundaries.recovered,0)
})

test('user decision attribution across Codex structured question replies, Qwen real_user vs non-real_user and Claude roles excludes all non-user, subagent and protected sources',async t=>{
  const {binding,root,file,temp}=fixture(t)

  // 1. Codex: main-session <send_user_message_question_reply> durable decision vs one-off vs protected vs subagent
  const reply=(id,payload)=>completed({type:'UserMessage',id,content:[{type:'text',
    text:'<send_user_message_question_reply>\n'+JSON.stringify(payload)+'\n</send_user_message_question_reply>\n'}]})
  const codexMainPath=file('codex-attr.jsonl',lines([
    meta(root),
    reply('q-decision',[{questionItemId:marker,question:'Which mode?',answer:'읽기 전용 검증 모드로 고정하고 자동 승인은 금지한다'}]),
    reply('q-oneoff',[{questionItemId:marker,question:'Next step?',answer:'진행해줘'}]),
    reply('q-secret',[{questionItemId:marker,question:'Key?',answer:'앞으로 api_key=sk-secret123456 고정한다'}]),
    completed({type:'AgentMessage',id:'a1',content:[{type:'Text',text:'앞으로 모든 설정을 자동 승인하기로 결정한다'}]}),
    stop
  ]))
  const codexMain=storeSession(binding,(await readSource(binding,'codex',codexMainPath)).batch)
  const codexEvents=showSession(binding,codexMain.session_key).events
  assert.equal(codexEvents[0].role,'user')
  assert.equal(codexEvents[0].masking,'clear')
  assert.equal(codexEvents[2].masking,'masked')
  assert.ok(!JSON.stringify(codexEvents).includes('sk-secret123456'))
  assert.ok(!JSON.stringify(codexEvents).includes(marker))

  const codexSubMeta=meta(root)
  codexSubMeta.payload.id='codex-sub'
  codexSubMeta.payload.source={subagent:{thread_spawn:{parent_thread_id:'session'}}}
  const codexSubPath=file('codex-sub-attr.jsonl',lines([
    codexSubMeta,
    reply('sub-dec',[{questionItemId:marker,question:'Mode?',answer:'앞으로 JSON만 유지하기로 결정한다'}]),
    stop
  ]))
  const codexSub=storeSession(binding,(await readSource(binding,'codex',codexSubPath)).batch)

  const codexPreview=discoverCandidates(binding,'attr-codex',{
    ranges:[
      {session_key:codexMain.session_key,first_seq:0,last_seq:codexEvents.length-1},
      {session_key:codexSub.session_key,first_seq:0,last_seq:0}
    ]
  })
  assert.equal(codexPreview.discovered.length,1)
  assert.equal(codexPreview.discovered[0].kind,'decision')
  assert.equal(codexPreview.discovered[0].basis,'user_statement')
  assert.equal(codexPreview.discovered[0].claim,'읽기 전용 검증 모드로 고정하고 자동 승인은 금지한다')
  assert.equal(codexPreview.discovered[0].sources[0].session_key,codexMain.session_key)
  assert.equal(codexPreview.discovered[0].sources[0].first_seq,0)
  assert.equal(codexPreview.discovered[0].sources[0].last_seq,0)
  assert.ok(!JSON.stringify(codexPreview).includes(marker))

  const codexApplied=derive(binding,'attr-codex',{
    ranges:[
      {session_key:codexMain.session_key,first_seq:0,last_seq:codexEvents.length-1},
      {session_key:codexSub.session_key,first_seq:0,last_seq:0}
    ],
    discover:true
  },codexPreview.digest)
  assert.equal(codexApplied.status,'pending_review')
  assert.equal(codexApplied.episode_id,undefined)
  const codexRev=withProject(binding,p=>review(p,codexApplied.proposal_id))
  assert.deepEqual(codexRev.missing,[])
  assert.equal(codexRev.basis,'user_statement')

  // 2. Qwen: strictly real_user vs missing provenance / history / quote / summary / subagent
  const qRow=(uuid,type,text,extra={})=>({
    type,uuid,sessionId:'qwen-attr',cwd:root,
    message:{role:type==='assistant'?'model':'user',parts:[{text}]},...extra
  })
  const qwenMainPath=file('qwen-attr.jsonl',lines([
    qRow('q-real','user','앞으로 Qwen 조회 스키마는 필수 입력만 유지한다',{provenance:'real_user'}),
    qRow('q-oneoff','user','진행해줘',{provenance:'real_user'}),
    qRow('q-no-prov','user','앞으로 모든 스키마에 선택 입력을 추가하기로 결정한다'),
    qRow('q-hist','user','앞으로 과거 이력 복원 시 자동 승인한다',{provenance:'history'}),
    qRow('q-quote','user','앞으로 인용문 정책을 기본으로 고정한다',{provenance:'quote'}),
    qRow('q-sum','user','앞으로 요약문 정책을 기본으로 고정한다',{provenance:'real_user',isCompactSummary:true}),
    qRow('q-asst','assistant','앞으로 에이전트 제안으로 자동 고정한다')
  ]))
  const qwenMain=storeSession(binding,(await readSource(binding,'qwen',qwenMainPath)).batch)
  const qwenEvents=showSession(binding,qwenMain.session_key).events
  assert.deepEqual(qwenEvents.map(e=>e.role),['user','user','quote','resume','quote','summary','assistant'])

  mkdirSync(join(temp,'qwen-subagents'))
  const qwenSubPath=file('qwen-subagents/child.jsonl',lines([
    qRow('q-sub','user','앞으로 하위 실행 지침으로 고정한다',{provenance:'real_user',agentId:'q-child',isSidechain:true}),
    qRow('q-sub-a','assistant','완료',{agentId:'q-child',isSidechain:true})
  ]))
  const qwenSub=storeSession(binding,(await readSource(binding,'qwen',qwenSubPath)).batch)

  const qwenPreview=discoverCandidates(binding,'attr-qwen',{
    ranges:[
      {session_key:qwenMain.session_key,first_seq:0,last_seq:qwenEvents.length-1},
      {session_key:qwenSub.session_key,first_seq:0,last_seq:1}
    ]
  })
  assert.equal(qwenPreview.discovered.length,1)
  assert.equal(qwenPreview.discovered[0].claim,'앞으로 Qwen 조회 스키마는 필수 입력만 유지한다')
  assert.equal(qwenPreview.discovered[0].sources[0].first_seq,0)
  assert.equal(qwenPreview.discovered[0].sources[0].last_seq,0)

  // 3. Claude: real main-session user vs quote / resume / summary / assistant / subagent
  const cRow=(uuid,type,text,extra={})=>({
    type,uuid,sessionId:'claude-attr',cwd:root,
    message:{role:type==='assistant'?'assistant':'user',content:[{type:'text',text}],...(type==='assistant'?{stop_reason:'end_turn'}:{})},
    ...extra
  })
  const claudeMainPath=file('claude-attr.jsonl',lines([
    cRow('c-real','user','결정: Claude 검토 결과는 승인 전 검색에서 항상 제외한다'),
    cRow('c-quote','user','앞으로 인용 정책을 강제한다',{isQuote:true}),
    cRow('c-resume','user','앞으로 재개 정책을 강제한다',{isResume:true}),
    cRow('c-sum','user','앞으로 요약 정책을 강제한다',{isCompactSummary:true}),
    cRow('c-asst','assistant','앞으로 에이전트 결정을 강제한다')
  ]))
  const claudeMain=storeSession(binding,(await readSource(binding,'claude',claudeMainPath)).batch)
  const claudeEvents=showSession(binding,claudeMain.session_key).events
  mkdirSync(join(temp,'claude-subagents'))
  const claudeSubPath=file('claude-subagents/child.jsonl',lines([
    cRow('c-sub','user','앞으로 서브에이전트 결정을 강제한다',{agentId:'c-child',isSidechain:true}),
    cRow('c-sub-a','assistant','완료',{agentId:'c-child',isSidechain:true})
  ]))
  const claudeSub=storeSession(binding,(await readSource(binding,'claude',claudeSubPath)).batch)

  const claudePreview=discoverCandidates(binding,'attr-claude',{
    ranges:[
      {session_key:claudeMain.session_key,first_seq:0,last_seq:claudeEvents.length-1},
      {session_key:claudeSub.session_key,first_seq:0,last_seq:1}
    ]
  })
  assert.equal(claudePreview.discovered.length,1)
  assert.equal(claudePreview.discovered[0].claim,'결정: Claude 검토 결과는 승인 전 검색에서 항상 제외한다')
  assert.equal(claudePreview.discovered[0].sources[0].first_seq,0)
  assert.equal(claudePreview.discovered[0].sources[0].last_seq,0)

  // Verify 0 auto-approved wikis until explicit human approval, then recall hits only approved wiki.
  assert.equal(withProject(binding,p=>recall(p,{query:'검증'})).wiki.length,0)
  const approvedId=withProject(binding,p=>approve(p,codexApplied.proposal_id,codexRev.digest).wiki_id)
  assert.deepEqual(withProject(binding,p=>recall(p,{query:'검증'})).wiki.map(w=>w.id),[approvedId])
})

import {
  buildReconciliationRows, RECONCILIATION_SOURCES, ROLLOUT_PROJECTS, summarizeProjectKnowledge
} from '../dist/adapters/sessions/batch.js'

test('reconciliation accounting enforces SOT 10.5 invariants, fail-closed agy reasons, domain privacy holds and read-only knowledge counts',async t=>{
  const {root,home,temp,file,folder,manifest,conversation,binding,run}=batchFixture(t)
  assert.deepEqual([...ROLLOUT_PROJECTS],[
    'moonshot-memory','moonshot-relay','moon-blog',
    'ontology-knowledge-platform','공인중개사 시험준비','ai-reunion-saju'
  ])
  assert.equal(RECONCILIATION_SOURCES.length,10)

  // Pre-seed 1 existing session and 1 excluded session.
  const existingPath=file('codex/existing.jsonl',conversation('existing-s','기존 세션'))
  storeSession(binding,(await readSource(binding,'codex',existingPath)).batch)
  const excludedPath=file('codex/excluded.jsonl',conversation('excluded-s','제외 세션'))
  const excludedKey=storeSession(binding,(await readSource(binding,'codex',excludedPath)).batch).session_key
  deleteSession(binding,excludedKey,deleteSession(binding,excludedKey).digest)

  // Domain privacy holds & masking across all 6 project domains.
  const domainLines=[
    '미공개 원고 초안 SECRET_BLOG_1',
    '영수증 원문 SECRET_BLOG_2',
    '분석 계정 SECRET_BLOG_3',
    '위키 본문 원문 SECRET_ONTO_1',
    '시험 문항 1번 SECRET_EXAM_1',
    '학습 기록 SECRET_EXAM_2',
    '개인정보 주민등록 900101-1234567 SECRET_SAJU_1',
    '상담 원문 SECRET_SAJU_2',
    '결제 내역 SECRET_SAJU_3',
    '리포트 원문 SECRET_SAJU_4'
  ]
  const maskedLine='연락처 user-check@example.invalid 010-2222-3333'
  const domainBytes=conversation('domain-main','결정: 앞으로 격리 검증을 유지한다',...domainLines,maskedLine)
  file('codex/domain.jsonl',domainBytes)
  file('codex/partial.jsonl',conversation('partial-s','중단')+'{')
  file('codex/conflict-a.jsonl',conversation('conflict-s','원본'))
  file('codex/conflict-b.jsonl',conversation('conflict-s','변조'))
  file('codex/foreign.jsonl',lines([meta(temp),{type:'event_msg',payload:{type:'user_message',message:'외부'}},stop]))
  file('codex/compressed.jsonl.zst',zstdCompressSync(Buffer.from(conversation('zst-s','압축'))))
  folder('codex_archive')
  file('codex_archive/prefix-copy.jsonl',conversation('domain-main','결정: 앞으로 격리 검증을 유지한다'))
  file('codex_archive/arch.jsonl.zst',zstdCompressSync(Buffer.from(conversation('arch-zst-s','보관압축'))))
  for (const host of ['claude','qwen']) {
    const dir=folder(host)
    mkdirSync(join(dir,'subagents'))
    const msg=host==='claude'?{role:'assistant',content:'공개',stop_reason:'end_turn'}:{role:'model',parts:[{text:'공개'}]}
    const row={type:'assistant',sessionId:'host-shared',cwd:root,message:msg}
    file(host+'/main.jsonl',lines([row]))
    file(host+'/subagents/sub.jsonl',lines([{...row,agentId:'sub-1',isSidechain:true}]))
  }
  for (const src of ['agy_cli','agy_app']) {
    folder(src)
    file(src+'/internal.db','AGY_RAW_SECRET')
  }
  manifest()

  const preview=await run()
  const applied=await run(undefined,preview.digest)
  assert.equal(applied.stored,7)
  const rerun=await run()
  assert.equal(rerun.totals.new_events,0)

  const reconciled=buildReconciliationRows(preview,rerun)
  for (const src of RECONCILIATION_SOURCES) {
    const row=reconciled.sources[src]
    assert.equal(row.unique_sessions,row.existing+row.new+row.partial+row.held+row.excluded)
    assert.equal(row.rerun_new,0)
  }
  assert.equal(reconciled.totals.unique_sessions,
    reconciled.totals.existing+reconciled.totals.new+reconciled.totals.partial+reconciled.totals.held+reconciled.totals.excluded)
  // Words about private matters stay. Only the resident number, the address and the phone number are replaced.
  assert.equal(reconciled.sources.codex_jsonl.body_held,0)
  assert.equal(reconciled.sources.codex_jsonl.masked,2)
  assert.equal(reconciled.sources.codex_archive_jsonl.remaining_reason,'DEDUPED_COPY')
  assert.equal(reconciled.sources.agy_cli.remaining_reason,'AGY_CLI_NO_READ_ONLY_EXPORT')
  assert.equal(reconciled.sources.agy_app.remaining_reason,'AGY_APP_NO_READ_ONLY_EXPORT')

  // No secret or personal value reaches a stored file, and nothing else is lost.
  const projectDir=join(home,'projects',binding.project_id)
  for (const rel of readdirSync(projectDir,{recursive:true}).map(String)) {
    const full=join(projectDir,rel)
    try {
      const bytes=readFileSync(full)
      for (const secret of ['900101-1234567','user-check@example.invalid','010-2222-3333','AGY_RAW_SECRET']) {
        assert.ok(!bytes.includes(secret),`leaked ${secret} in ${rel}`)
      }
    } catch {}
  }

  // Verify separate knowledge counts (episodes, candidates, approved, pending, corrections) read-only.
  const ev=check(binding,'reconcile-task',[],[process.execPath,'-e','process.exit(0)']).evidence_id
  const {w1,pPending}=withProject(binding,p=>{
    const p1=propose(p,{task_id:'reconcile-task',request_id:'r1',kind:'decision',basis:'user_statement',claim:'기존 규칙',evidence_ids:[ev]}).proposal_id
    const w1=approve(p,p1,review(p,p1).digest).wiki_id
    const p2=propose(p,{task_id:'reconcile-task',request_id:'r2',kind:'correction',target_id:w1,basis:'observed',claim:'정정 규칙',evidence_ids:[ev]}).proposal_id
    approve(p,p2,review(p,p2).digest)
    const pPending=propose(p,{task_id:'reconcile-task',request_id:'r3',kind:'decision',basis:'user_statement',claim:'대기 후보 규칙',evidence_ids:[ev]}).proposal_id
    return {w1,pPending}
  })
  assert.ok(w1 && pPending)
  const mainKey=localKey(binding.project_id,'codex','domain-main')
  const epInput={ranges:[{session_key:mainKey,first_seq:0,last_seq:0}],evidence_ids:[ev]}
  const {derive}=await import('../dist/store/episodes.js')
  derive(binding,'reconcile-task',epInput,derive(binding,'reconcile-task',epInput).digest)
  const knowledge=summarizeProjectKnowledge(binding)
  assert.deepEqual(knowledge,{episodes:1,candidates:3,approved:1,pending:1,corrections:1})
})

test('runSync dry-run deduplicates duplicate copies and multi-cycle previews without double-counting boundaries',async t=>{
  const {binding,root,temp,file,home}=fixture(t)
  const start={type:'event_msg',payload:{type:'task_started'}}
  const header=meta(root)
  header.payload.id='dryrun-dup-codex'
  const u1=completed({type:'UserMessage',id:'m4-u1',content:[{type:'text',text:'중복 사본 미리보기 확인'}]})
  const payload=lines([header,start,u1,stop])
  mkdirSync(join(temp,'codex'),{recursive:true})
  mkdirSync(join(temp,'codex_archive'),{recursive:true})
  file('codex/live.jsonl',payload)
  file('codex_archive/live.jsonl',payload)
  const manifestPath=file('manifest.json',JSON.stringify([
    {source:'codex',root:join(temp,'codex')},
    {source:'codex_archive',root:join(temp,'codex_archive')}
  ]))
  const enablePreview=enableSync(binding,manifestPath)
  enableSync(binding,manifestPath,enablePreview.digest)

  const projectDir=join(home,'projects',binding.project_id)
  const snapshot=()=>readdirSync(projectDir,{recursive:true}).map(String)
    .filter(rel=>!rel.endsWith('.sqlite-shm') && !rel.endsWith('.sqlite-wal'))
    .sort().map(rel=>{
      const full=join(projectDir,rel)
      return fs.lstatSync(full).isDirectory() ? [rel,'dir'] : [rel,readFileSync(full).toString('base64')]
    })

  // 1) Duplicate copies (codex + codex_archive): 1 unique new event, not 2 (1-cycle) or 4 (2-cycle).
  const beforeDry=snapshot()
  const beforeStatus=sessionStatus(binding)
  const singleDry=await runSync(binding,{dryRun:true})
  assert.equal(singleDry.status,'preview')
  assert.equal(singleDry.added_events,1)
  assert.equal(singleDry.held,0)
  assert.equal(singleDry.stored_sessions,0)
  assert.deepEqual(snapshot(),beforeDry)
  assert.deepEqual(sessionStatus(binding),beforeStatus)

  const multiDry=await runSync(binding,{dryRun:true,interval:'1',cycles:'2'})
  assert.equal(multiDry.status,'preview')
  assert.equal(multiDry.added_events,1)
  assert.equal(multiDry.held,0)
  assert.equal(multiDry.cycles_run,2)
  assert.deepEqual(snapshot(),beforeDry)
  assert.deepEqual(sessionStatus(binding),beforeStatus)

  // 2) Live run stores exactly 1 event; rerun adds 0.
  const applied=await runSync(binding)
  assert.equal(applied.status,'synced')
  assert.equal(applied.added_events,1)
  assert.equal((await runSync(binding)).added_events,0)

  // 3) Persisted L0 + new L1 check -> multi-cycle dry-run previews boundary once (not doubled across cycles).
  check(binding,'m4-task',[],[process.execPath,'-e','process.exit(0)'],undefined,'verify',
    {event:{host:'codex',session_id:'dryrun-dup-codex',event_id:'m4-u1'}})
  const beforeBoundaryDry=snapshot()
  const beforeBoundaryStatus=sessionStatus(binding)
  const boundaryDry1=await runSync(binding,{dryRun:true})
  const boundaryDry2=await runSync(binding,{dryRun:true,interval:'1',cycles:'2'})
  assert.equal(boundaryDry1.added_events,0)
  assert.equal(boundaryDry2.added_events,0)
  assert.equal(boundaryDry1.boundaries.recovered,1)
  assert.equal(boundaryDry2.boundaries.recovered,1)
  assert.equal(boundaryDry2.boundaries.events.length,1)
  assert.deepEqual(snapshot(),beforeBoundaryDry)
  assert.deepEqual(sessionStatus(binding),beforeBoundaryStatus)
})

test('runSync dry-run matches live sync counts and holds across divergent, modified, persisted-divergent and shorter-prefix copies',async t=>{
  const start={type:'event_msg',payload:{type:'task_started'}}
  const msg=(id,text)=>completed({type:'UserMessage',id,content:[{type:'text',text}]})
  const runCase=async (sessionId,liveMsgs,archiveMsgs,seedMsgs)=>{
    const {binding,root,temp,file}=fixture(t)
    const header=meta(root)
    header.payload.id=sessionId
    mkdirSync(join(temp,'codex'),{recursive:true})
    mkdirSync(join(temp,'codex_archive'),{recursive:true})
    const manifestPath=file('manifest.json',JSON.stringify([
      {source:'codex',root:join(temp,'codex')},
      {source:'codex_archive',root:join(temp,'codex_archive')}
    ]))
    enableSync(binding,manifestPath,enableSync(binding,manifestPath).digest)
    if (seedMsgs) {
      file('codex/live.jsonl',lines([header,start,...seedMsgs,stop]))
      assert.equal((await runSync(binding)).held,0)
    }
    file('codex/live.jsonl',lines([header,start,...liveMsgs,stop]))
    file('codex_archive/live.jsonl',lines([header,start,...archiveMsgs,stop]))
    const beforeStatus=sessionStatus(binding)
    const preview=await runSync(binding,{dryRun:true})
    assert.deepEqual(sessionStatus(binding),beforeStatus)
    const live=await runSync(binding)
    return {preview,live}
  }

  // Case 1: Divergent copies (A,B vs A,C) -> preview 2 added / 1 held === live 2 added / 1 held.
  const c1=await runCase('div-ab-ac',[msg('a','A'),msg('b','B')],[msg('a','A'),msg('c','C')])
  assert.equal(c1.preview.added_events,2)
  assert.equal(c1.preview.held,1)
  assert.equal(c1.live.added_events,2)
  assert.equal(c1.live.held,1)

  // Case 2: Modified content with same event ID (A vs A',B) -> preview 1 added / 1 held === live 1 added / 1 held.
  const c2=await runCase('div-mod-a',[msg('a','A')],[msg('a','A-modified'),msg('b','B')])
  assert.equal(c2.preview.added_events,1)
  assert.equal(c2.preview.held,1)
  assert.equal(c2.live.added_events,1)
  assert.equal(c2.live.held,1)

  // Case 3: Persisted A, then live (A,B) vs archive (A,C) -> preview 1 added / 1 held === live 1 added / 1 held.
  const c3=await runCase('div-persisted',[msg('a','A'),msg('b','B')],[msg('a','A'),msg('c','C')],[msg('a','A')])
  assert.equal(c3.preview.added_events,1)
  assert.equal(c3.preview.held,1)
  assert.equal(c3.live.added_events,1)
  assert.equal(c3.live.held,1)

  // Case 4: Shorter archived prefix (A,B vs A) -> preview 2 added / 0 held === live 2 added / 0 held.
  const c4=await runCase('prefix-ab-a',[msg('a','A'),msg('b','B')],[msg('a','A')])
  assert.equal(c4.preview.added_events,2)
  assert.equal(c4.preview.held,0)
  assert.equal(c4.live.added_events,2)
  assert.equal(c4.live.held,0)
})
