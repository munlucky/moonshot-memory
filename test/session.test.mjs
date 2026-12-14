import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { recall, read } from '../dist/retrieval/query.js'
import { handoff, resume } from '../dist/domain/handoffs.js'
import { enableSync, reconcileBoundaries, runSync } from '../dist/adapters/sessions/sync.js'
import { importStatus } from '../dist/adapters/relay/import.js'
import { close } from '../dist/domain/handoffs.js'
import { readSource } from '../dist/adapters/sessions/read.js'
import { hash } from '../dist/domain/records.js'
import { completeJsonl } from '../dist/domain/session.js'
import { storeSession, showSession, checkpoint, deleteSession } from '../dist/store/sessions.js'
import { rebuildSessions, transaction } from '../dist/store/session-index.js'

import { derive, discoverCandidates, episode, episodeSummaryByRecords, resolveEpisodeTask } from '../dist/store/episodes.js'
import { check } from '../dist/domain/check.js'
import { prepare } from '../dist/adapters/git/packet.js'

function fixture(t) {
  const temp=fs.mkdtempSync(join(tmpdir(),'moonmem-session-'))
  const old=process.env.MOONSHOT_MEMORY_HOME
  const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,'home')
  t.after(()=>{
    if (old===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=old
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const b=bind(temp)
  const project_id=b.project_id
  const root=join(home,'projects',project_id)
  const db=join(root,'index.sqlite')
  const event=(body,extra={})=>({project_id,role:'user',observed_at:'2026-12-13T01:00:00Z',
    visibility:'public',body,...extra})
  const batch=(events,extra={})=>({project_id,session_id:'private/source',host:'codex',start:0,
    cursor:{format:'jsonl',position:500,fingerprint:hash('first')},events,...extra})
  const cli=(args,status=0)=>{
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),...args],{cwd:temp,encoding:'utf8',timeout:8000})
    assert.equal(r.status,status)
    return JSON.parse(r.stdout)
  }
  const sql=fn=>{
    const index=new DatabaseSync(db)
    try {return fn(index)} finally {index.close()}
  }
  return {b,root,db,event,batch,cli,sql,repair:()=>transaction(b,true,rebuildSessions)}
}

test('JSONL checkpoints retain incomplete UTF-8 and reject changed or compressed input',()=>{
  const first=Buffer.from('{"body":"한글"}\r\n')
  const next=Buffer.from('{"body":"🌙"}\n')
  const partial=completeJsonl(Buffer.concat([first,next.subarray(0,11)]))
  assert.deepEqual(partial.complete,first)
  assert.equal(partial.pending,11)
  const bytes=Buffer.concat([first,next])
  assert.deepEqual(completeJsonl(bytes,partial.cursor).complete,next)
  assert.throws(()=>completeJsonl(next,partial.cursor),{code:'SOURCE_CHANGED'})
  assert.throws(()=>completeJsonl(bytes,{...partial.cursor,format:'zstd'}),{code:'SOURCE_CHANGED'})
  bytes[0]=32
  assert.throws(()=>completeJsonl(bytes,partial.cursor),{code:'SOURCE_CHANGED'})
})

test('local session selects public fields, preserves branches and restores without host or SQLite',t=>{
  const {b,root,db,event,batch,cli,sql}=fixture(t)
  const wiki=withProject(b,p=>{
    const {proposal_id}=propose(p,{task_id:'T',request_id:'decision',kind:'decision',basis:'user_statement',
      claim:'기존 정책',evidence_ids:[]})
    return approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
  })
  const path=join(root,'wiki',wiki+'.md')
  const before=fs.readFileSync(path)
  const hidden='SYNTHETIC_SECRET_MARKER'
  const source=join(b.root,'host.json')
  const input=batch([
    event('로컬전용 문장 🌙',{event_id:'A'}),
    event('같은 말',{role:'assistant',parent_event_id:'A',event_id:'B'}),
    event('같은 말',{role:'assistant',parent_event_id:'A',event_id:'C'}),
    event('같은 말'),event('같은 말'),
    event('메일 test@example.invalid 와 010-0000-0000'),
    event('~~~\napi_key='+hidden+'\n~~~'),
    event(hidden,{role:'tool',tool_name:'check',status:'passed',stdout:hidden,args:[hidden]}),
    event(hidden,{role:'reasoning'}),event(hidden,{visibility:'protected'}),
    event(hidden,{visibility:undefined}),
    event('전달된 지시',{role:'subagent',parent_session_id:'parent',task_id:'T'}),
    event('요약',{role:'summary'}),event('인용',{role:'quote'}),event('재개',{role:'resume'})
  ])
  fs.writeFileSync(source,JSON.stringify(input))
  const result=storeSession(b,JSON.parse(fs.readFileSync(source)))
  fs.unlinkSync(source)
  const id=result.session_key
  assert.equal(result.held,4)
  assert.equal(result.masked,1)
  const out=showSession(b,id)
  const rows=out.events
  assert.deepEqual(rows.map(e=>e.seq),input.events.map((_,i)=>i))
  assert.equal(rows[0].task_id,undefined)
  assert.equal(rows[1].parent_event_key,rows[0].event_key)
  assert.equal(rows[2].parent_event_key,rows[0].event_key)
  assert.notEqual(rows[3].event_key,rows[4].event_key)
  assert.equal(rows[5].masks.length,2)
  assert.equal(rows[7].tool_name,'check')
  assert.equal(rows[7].body,undefined)
  assert.equal(rows[11].role,'subagent')
  assert.ok(rows[11].parent_session_key)
  assert.deepEqual(rows.slice(-3).map(e=>e.role),['summary','quote','resume'])
  for (const file of fs.readdirSync(root,{recursive:true})) {
    const absolute=join(root,file)
    if (fs.statSync(absolute).isFile()) {
      const bytes=fs.readFileSync(absolute)
      for (const term of [hidden,'example.invalid','010-0000-0000','private/source']) assert.ok(!bytes.includes(term))
    }
  }
  assert.equal(sql(d=>d.prepare("SELECT count(*) n FROM search WHERE search MATCH '로컬전용'").get().n),0)
  for (const suffix of ['','-wal','-shm']) fs.rmSync(db+suffix,{force:true})
  assert.throws(()=>showSession(b,id),{code:'RECOVERY_REQUIRED'})
  assert.equal(cli(['reindex']).diagnostics.length,0)
  assert.deepEqual(showSession(b,id),out)
  assert.deepEqual(cli(['session','status']).sessions,[{host:'codex',session_key:id,events:15,segments:1}])
  assert.deepEqual(cli(['session','show',id,'--from','1','--limit','2']).events,rows.slice(1,3))
  assert.deepEqual(fs.readFileSync(path),before)
  assert.equal(withQuery(b,p=>recall(p,{query:'기존'})).wiki[0].id,wiki)
})

test('interrupted incremental publication resumes from the confirmed cursor, rejects rewrites and stays scoped',t=>{
  const {b,event,batch,sql,repair}=fixture(t)
  const initial=batch([event('첫 발화',{event_id:'first'})])
  const id=storeSession(b,initial).session_key
  const delta=batch(Array.from({length:70},(_,i)=>event('응답 '+i,{event_id:'e'+i})),
    {start:1,previous:initial.cursor.fingerprint,cursor:{format:'jsonl',position:1000,fingerprint:hash('next')}})
  assert.throws(()=>storeSession(b,{...delta,previous:hash('wrong')}),{code:'SOURCE_CHANGED'})
  sql(d=>d.exec("CREATE TRIGGER stop BEFORE INSERT ON session_events BEGIN SELECT RAISE(ABORT,'stop'); END"))
  assert.throws(()=>storeSession(b,delta),{code:'INDEX_PENDING'})
  assert.throws(()=>showSession(b,id),{code:'RECOVERY_REQUIRED'})
  sql(d=>d.exec('DROP TRIGGER stop'))
  assert.equal(storeSession(b,delta).added,6)
  assert.equal(checkpoint(b,id).cursor.position,1000)
  assert.equal(storeSession(b,delta).added,0)
  const full=batch([...initial.events,...delta.events],{cursor:{...delta.cursor,format:'zstd',position:71}})
  assert.equal(storeSession(b,full).duplicates,71)
  assert.equal(storeSession(b,{...full,events:[...full.events,full.events[0]]}).added,0)
  assert.throws(()=>storeSession(b,batch([event('변경',{event_id:'first'})])),{code:'CONFLICT'})
  assert.throws(()=>storeSession(b,initial),{code:'SOURCE_CHANGED'})
  const other=bind(fs.mkdtempSync(join(b.root,'other-')))
  assert.throws(()=>storeSession(other,initial),{code:'UNBOUND'})
  assert.throws(()=>storeSession(b,batch([event('타 프로젝트',{project_id:other.project_id})])),{code:'UNBOUND'})
  const second=storeSession(b,{...initial,host:'claude'})
  assert.notEqual(second.session_key,id)
  assert.deepEqual(repair(),{sessions:2,events:72})
  assert.equal(showSession(b,id,70).events[0].body,'응답 69')
})

test('tool claims cannot supply evidence and credential masks survive a moved source',t=>{
  const {b,event,batch,sql}=fixture(t)
  const tool=event('do not keep',{role:'tool',tool_name:'check',status:'passed'})
  assert.throws(()=>storeSession(b,batch([{...tool,evidence_id:b.project_id}])),{code:'INVALID_REFERENCE'})
  const input=batch([tool,event('코드\n~~~\nBearer example-fake-value\n~~~'),
    event('보류',{role:'system'}),event('보류',{role:'tool',tool_name:'secret_key'})])
  const {session_key:id}=storeSession(b,input)
  const saved=showSession(b,id).events
  assert.equal(saved[1].body,'코드\n~~~\n[redacted]\n~~~')
  assert.equal(saved[1].masks[0].type,'credential')
  assert.equal(saved[2].body,undefined)
  assert.equal(saved[3].tool_name,undefined)
  assert.equal(sql(d=>d.prepare('SELECT count(*) n FROM docs').get().n),0)
  assert.equal(storeSession(b,{...input,cursor:{...input.cursor,format:'zstd',position:4}}).added,0)
  assert.deepEqual(showSession(b,id).events,saved)
})

test('range reads only selected segments and corruption never returns stale data',t=>{
  const {b,root,event,batch,repair}=fixture(t)
  const original=fs.readFileSync, list=fs.readdirSync
  let reads=0
  fs.readFileSync=(path,...args)=>{
    if (String(path).endsWith('.jsonl')) reads++
    return original(path,...args)
  }
  fs.readdirSync=()=>{throw new Error('unexpected enumeration')}
  syncBuiltinESMExports()
  let id,segment
  try {
    id=storeSession(b,batch(Array.from({length:130},(_,i)=>event('문장 '+i)))).session_key
    reads=0
    const out=showSession(b,id,64,2)
    segment=out.events[0].segment_id
    assert.equal(out.events[0].body,'문장 64')
    assert.equal(reads,1)
    assert.ok(out.more)
    assert.equal(showSession(b,id,63,2).events.length,2)
    assert.equal(reads,3)
    assert.deepEqual(showSession(b,segment,undefined,100).events.map(e=>e.seq),
      Array.from({length:64},(_,i)=>i+64))
    assert.equal(reads,4)
  } finally {
    fs.readFileSync=original
    fs.readdirSync=list
    syncBuiltinESMExports()
  }
  const path=join(root,'sessions',id,segment+'.jsonl')
  fs.writeFileSync(path,original(path,'utf8').replace('문장 64','조작 64'))
  assert.throws(()=>showSession(b,id,64,1),{code:'RECOVERY_REQUIRED'})
  assert.throws(repair,{code:'RECOVERY_REQUIRED'})
  assert.equal(showSession(b,id,0,1).events[0].body,'문장 0')
})

test('deletion binds affected references and preserves exclusion after index loss',t=>{
  const {b,root,event,batch,sql,cli,repair,db}=fixture(t)
  const input=batch([event('삭제 대상')])
  const id=storeSession(b,input).session_key
  const preview=deleteSession(b,id)
  assert.equal(preview.status,'confirmation_required')
  const {segment_id,digest}=preview.segments[0]
  sql(d=>d.prepare("INSERT INTO session_refs VALUES('episode','ep',?,0,0,?)").run(segment_id,digest))
  assert.throws(()=>deleteSession(b,id,preview.digest),{code:'CONFLICT'})
  const plan=cli(['session','delete',id])
  assert.equal(plan.incoming[0].owner_id,'ep')
  assert.equal(cli(['session','delete',id,'--digest',plan.digest]).status,'deleted')
  assert.deepEqual(fs.readdirSync(join(root,'sessions',id)),[])
  assert.equal(sql(d=>d.prepare('SELECT count(*) n FROM session_events').get().n),0)
  assert.equal(sql(d=>d.prepare('SELECT count(*) n FROM session_refs').get().n),1)
  fs.rmSync(db)
  assert.deepEqual(repair(),{sessions:0,events:0})
  assert.equal(storeSession(b,input).status,'excluded')
  assert.throws(()=>showSession(b,id),{code:'INVALID_REFERENCE'})
  assert.throws(()=>showSession(b,'../'),{code:'INVALID_INPUT'})
})

test('explicit ranges join real checks across sessions, reprocess deltas and preserve review history',t=>{
  const {b,root,batch,event,sql,repair,cli}=fixture(t)
  const task='migration'
  const first=storeSession(b,batch([event('목표 자료 정리'),event('변경: 검사 순서',{role:'assistant'}),
    event('타작업본문',{task_id:'second'}),event('secret synthetic_marker')])).session_key
  const second=storeSession(b,batch([event('남은 일: 검토',{role:'assistant'})],
    {host:'claude',session_id:'second'})).session_key
  const execute=(task,exit)=>check(b,task,[],[process.execPath,'-e','process.exit('+exit+')']).evidence_id
  const fail=execute(task,1),pass=execute(task,0),foreign=execute('second',0)
  const range=(session_key,first_seq,last_seq=first_seq)=>({session_key,first_seq,last_seq})
  const apply=input=>derive(b,task,input,derive(b,task,input).digest)
  const input={ranges:[range(first,0,1)],evidence_ids:[fail,pass,fail],
    candidate:{kind:'lesson',claim:'재검사절차를 유지한다'}}
  const before=withProject(b,p=>p.entries.get(fail).digest)
  assert.throws(()=>derive(b,task,{...input,ranges:[range(first,0,2)]}),/TASK_MISMATCH/)
  assert.throws(()=>derive(b,task,{...input,evidence_ids:[fail,foreign]}),/INVALID_REFERENCE/)
  assert.throws(()=>derive(b,task,{...input,evidence_ids:[pass]}),/INVALID_REFERENCE/)
  assert.throws(()=>derive(b,task,{...input,candidate:{kind:'lesson',claim:'secret synthetic_marker'}}))
  const preview=derive(b,task,input)
  assert.ok(!fs.existsSync(join(root,'episodes')))
  assert.throws(()=>derive(b,task,{...input,candidate:undefined},preview.digest),/CONFLICT/)
  const saved=apply(input)
  assert.equal(saved.status,'pending_review')
  assert.equal(saved.processed,1)
  assert.throws(()=>derive(b,'second',{ranges:input.ranges,evidence_ids:[foreign]}),/TASK_MISMATCH/)
  assert.equal(apply(input).duplicate,saved.proposal_id)
  assert.equal(apply(input).processed,0)
  const extra={ranges:[range(second,0)],evidence_ids:[pass]}
  assert.equal(apply(extra).processed,1)
  const data=cli(['session','episode','--task',task])
  assert.equal(data.sources.length,2)
  assert.deepEqual(data.sources[0].changes,['변경: 검사 순서'])
  assert.deepEqual(data.sources[1].remaining,['남은 일: 검토'])
  assert.deepEqual(data.evidence_ids,[fail,pass])
  assert.equal(data.failures.length,1)
  assert.equal(data.result,'passed')
  assert.ok(!JSON.stringify(data).includes('타작업본문'))
  const search=()=>withQuery(b,p=>recall(p,{query:'재검사절차'})).wiki.map(w=>w.id)
  assert.deepEqual(search(),[])
  const accept=id=>withProject(b,p=>{
    const r=review(p,id)
    assert.equal(r.sources.length,1)
    assert.deepEqual(r.missing,[])
    return approve(p,id,r.digest).wiki_id
  })
  const wiki=accept(saved.proposal_id)
  assert.deepEqual(search(),[wiki])
  assert.throws(()=>withProject(b,p=>prepare(p,[wiki])),/UNSAFE_CONTENT/)
  assert.throws(()=>withProject(b,p=>prepare(p,[saved.proposal_id])),/INVALID_REFERENCE/)
  const packet=withProject(b,p=>JSON.stringify(prepare(p,[fail,pass])))
  for (const text of [first,second,'목표','synthetic_marker',data.episode_id]) assert.ok(!packet.includes(text))
  const correction=apply({...input,candidate:{kind:'correction',target_id:wiki,claim:'재검사절차를 두 번 수행한다'}})
  assert.deepEqual(search(),[wiki])
  const latest=accept(correction.proposal_id)
  assert.deepEqual(search(),[latest])
  assert.equal(apply(input).duplicate,wiki)
  assert.equal(withProject(b,p=>p.entries.get(fail).digest),before)
  const path=join(root,'episodes',data.episode_id+'.json')
  fs.renameSync(path,path+'.offline')
  sql(db=>db.exec('DELETE FROM session_refs; DELETE FROM episodes'))
  repair()
  assert.equal(apply({}).processed,2)
  assert.deepEqual(transaction(b,false,p=>episode(p,task)),data)
  assert.deepEqual(fs.readFileSync(path),fs.readFileSync(path+'.offline'))
  assert.deepEqual(search(),[latest])
  fs.writeFileSync(path,JSON.stringify({...data,result:'incorrect'}))
  repair()
  assert.throws(()=>transaction(b,false,p=>episode(p,task)),/INVALID_REFERENCE/)
  assert.equal(apply({}).processed,2)
  assert.deepEqual(transaction(b,false,p=>episode(p,task)),data)
  const impact=deleteSession(b,first)
  assert.ok(impact.affected.some(r=>r.id===latest))
  assert.ok(impact.incoming.some(r=>r.owner_id===fail))
})

test('local decision CLI needs a clear user source and cannot approve after source deletion',t=>{
  const {b,batch,event}=fixture(t)
  const session_key=storeSession(b,batch([event('옵션을 유지해 주세요'),event('주장',{role:'assistant'}),
    event('token synthetic_marker')])).session_key
  const input={ranges:[{session_key,first_seq:0,last_seq:0}],candidate:{kind:'decision',claim:'선택 기능으로 유지'}}
  for (const seq of [1,2]) assert.throws(()=>derive(b,'choice',{...input,
    ranges:[{session_key,first_seq:seq,last_seq:seq}]}),/INVALID_REFERENCE/)
  function run(...flags) {
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','derive','--task','choice',...flags],
      {cwd:b.root,encoding:'utf8',input:JSON.stringify(input),timeout:8000})
    assert.equal(r.status,0,r.stdout)
    assert.ok(!r.stdout.includes('synthetic_marker'))
    return JSON.parse(r.stdout)
  }
  const plan=run('--dry-run')
  const {proposal_id:id,episode_id}=run('--apply',plan.digest)
  assert.equal(episode_id,undefined)
  const reviewed=withProject(b,p=>review(p,id))
  assert.equal(reviewed.basis,'user_statement')
  assert.deepEqual(reviewed.missing,[])
  const impact=deleteSession(b,session_key)
  deleteSession(b,session_key,impact.digest)
  assert.throws(()=>withProject(b,p=>approve(p,id,reviewed.digest)),/CONFLICT/)
})

test('normal recall, read and resume trigger zero syncs, zero host reads and zero L0 reads when continuous sync is active',async t=>{
  const {b,root,repair}=fixture(t)
  const wiki=withProject(b,p=>{
    const {proposal_id}=propose(p,{task_id:'T1',request_id:'dec1',kind:'decision',basis:'user_statement',
      claim:'증분 동기화 격리 유지',evidence_ids:[]})
    const w=approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
    handoff(p,{task_id:'T1',request_id:'h1',progress:'초기 설정 완료',next_action:'다음 단계 진행',
      failed_attempts:[],evidence_ids:[]})
    return w
  })
  // Set up active opt-in continuous sync with a real Codex JSONL file + unsynced appended turn.
  const hostDir=join(b.root,'host-logs')
  fs.mkdirSync(hostDir)
  const ts='2026-12-13T02:00:00.000Z'
  const line=row=>JSON.stringify({timestamp:ts,...row})+'\n'
  const logPath=join(hostDir,'codex.jsonl')
  const secretId='private-ext-session-id'
  const callId='private-ext-call-id'
  const evtId='private-ext-event-id'
  fs.writeFileSync(logPath,
    line({type:'session_meta',payload:{id:secretId,cwd:b.root,runtime_workspace_roots:[b.root]}})+
    line({type:'event_msg',payload:{type:'task_started'}})+
    line({type:'response_item',payload:{type:'function_call',name:'verify',call_id:callId}})+
    line({type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:evtId,content:[{type:'text',text:'초기 대화'}]}}})+
    line({type:'event_msg',payload:{type:'task_complete'}}))
  const scopePath=join(b.root,'sync-scope.json')
  fs.writeFileSync(scopePath,JSON.stringify([{source:'codex',root:hostDir}]))
  const plan=enableSync(b,scopePath)
  enableSync(b,scopePath,plan.digest)
  const first=await runSync(b)
  assert.equal(first.added_events,2)

  // Verify persisted parser context in collection/<session_key>.json never stores raw external IDs.
  const collectionDir=join(root,'collection')
  for (const name of fs.readdirSync(collectionDir)) {
    if (name==='sync-state.json') continue
    const raw=fs.readFileSync(join(collectionDir,name),'utf8')
    assert.ok(!raw.includes(secretId) && !raw.includes(callId) && !raw.includes(evtId))
  }

  // Append a new completed turn in hostDir that is NOT yet synced.
  fs.appendFileSync(logPath,
    line({type:'event_msg',payload:{type:'task_started'}})+
    line({type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'later-evt',content:[{type:'text',text:'미수집 새 턴'}]}}})+
    line({type:'event_msg',payload:{type:'task_complete'}}))

  // Instrument fs access to verify recall/read/resume never touch hostDir, sync-state.json, or sessions/.
  const origOpenSync=fs.openSync
  const origReadFileSync=fs.readFileSync
  const origReaddirSync=fs.readdirSync
  const origPromiseOpen=fs.promises.open
  const touched=[]
  const watch=p=>{
    const s=String(p)
    if (s.includes('host-logs') || s.includes('sync-state.json') || s.includes('sync-scope.json') || s.includes(join(root,'sessions'))) {
      touched.push(s)
    }
  }
  fs.openSync=(p,...a)=>{watch(p);return origOpenSync(p,...a)}
  fs.readFileSync=(p,...a)=>{watch(p);return origReadFileSync(p,...a)}
  fs.readdirSync=(p,...a)=>{watch(p);return origReaddirSync(p,...a)}
  fs.promises.open=(p,...a)=>{watch(p);return origPromiseOpen(p,...a)}
  syncBuiltinESMExports()
  try {
    const recalled=withQuery(b,p=>recall(p,{query:'증분'}))
    assert.deepEqual(recalled.wiki.map(w=>w.id),[wiki])
    const detailed=withQuery(b,p=>read(p,{ids:[wiki]}))
    assert.equal(detailed.records.length,1)
    const resumed=withQuery(b,p=>resume(p,{}))
    assert.equal(resumed.status,'ready')
    assert.equal(resumed.handoffs.length,1)
  } finally {
    fs.openSync=origOpenSync
    fs.readFileSync=origReadFileSync
    fs.readdirSync=origReaddirSync
    fs.promises.open=origPromiseOpen
    syncBuiltinESMExports()
  }
  assert.deepEqual(touched,[])

  // Confirm the unsynced turn was NOT collected by recall/read/resume, and reindex works cleanly.
  const full=await readSource(b,'codex',logPath)
  assert.equal(showSession(b,full.session_key).events.length,2)
  assert.deepEqual(repair(),{sessions:1,events:2})
})

test('imported Relay checks link to L1 episodes and lesson candidates while keeping handoff, closure and Relay records untouched',t=>{
  const {b,root,batch,event}=fixture(t)
  const sha='b'.repeat(40)
  const raw={
    runId:'run-relay-l1',worktreePath:b.root,agent:'codex',status:'completed',
    executionPhase:'final_gate',startBaselineSha:sha,verifiedCheckpointSha:sha,finalCommitSha:sha,landed:false,
    slices:[{sliceId:'s1',status:'completed',verifiedCommitSha:sha}],
    timeline:[
      {
        id:'v-timeout',eventType:'verification',invocationId:'inv-1',timestamp:'2026-12-13T05:00:00.000Z',
        details:{sliceId:'s1',attemptId:'a1',phase:'slice',commandIndex:0,passed:false,exitCode:null,timedOut:true,processSettled:true}
      },
      {
        id:'v-pass',eventType:'verification',invocationId:'inv-2',timestamp:'2026-12-13T05:05:00.000Z',
        details:{sliceId:'s1',attemptId:'a2',phase:'final_gate',commandIndex:0,passed:true,exitCode:0,timedOut:false,processSettled:true}
      }
    ]
  }
  const preview=importStatus(b,'run-relay-l1','relay-task',raw)
  const imported=importStatus(b,'run-relay-l1','relay-task',raw,preview.digest)
  assert.equal(imported.new_checks,2)
  const relayChecks=withProject(b,p=>[...p.entries.values()]
    .filter(e=>e.record.kind==='evidence' && e.record.source==='relay')
    .sort((a,b)=>a.record.observed_at.localeCompare(b.record.observed_at)))
  assert.equal(relayChecks.length,2)
  const [timeoutCheck,passCheck]=relayChecks
  assert.equal(timeoutCheck.record.observed,'timed_out')
  assert.equal(passCheck.record.observed,'passed')

  // Create an open handoff + a closed handoff on a separate task to verify neither is mutated.
  const hOpen=withProject(b,p=>handoff(p,{
    task_id:'relay-task',request_id:'hr1',progress:'Relay 결과 반영 중',next_action:'최종 검토',
    failed_attempts:[],evidence_ids:[timeoutCheck.record.id]
  }).handoff_id)
  withProject(b,p=>{
    const hClosed=handoff(p,{task_id:'closed-task',request_id:'hc1',progress:'종료됨',next_action:'없음',
      failed_attempts:[],evidence_ids:[]}).handoff_id
    close(p,'closed-task',hClosed)
  })

  // Store a session explicitly referencing both imported Relay checks.
  const sk=storeSession(b,batch([
    event('Relay 시간 초과 원인 분석',{task_id:'relay-task',observed_at:'2026-12-13T05:01:00.000Z'}),
    event('tool',{role:'tool',tool_name:'relay_verify',status:'failed',evidence_id:timeoutCheck.record.id,observed_at:'2026-12-13T05:01:05.000Z'}),
    event('변경: 타임아웃 재시도 보강',{role:'assistant',observed_at:'2026-12-13T05:04:00.000Z'}),
    event('tool',{role:'tool',tool_name:'relay_verify',status:'passed',evidence_id:passCheck.record.id,observed_at:'2026-12-13T05:05:05.000Z'})
  ])).session_key

  const snapshotV1=()=>{
    const out={}
    for (const dirName of ['evidence','handoffs','closures','relay','notes','wiki']) {
      const dir=join(root,dirName)
      if (!fs.existsSync(dir)) continue
      for (const f of fs.readdirSync(dir).sort()) out[dirName+'/'+f]=fs.readFileSync(join(dir,f),'hex')
    }
    return out
  }
  const before=snapshotV1()

  // Reconcile boundaries once -> derives L2 with both imported Relay checks; timed_out counts in failures.
  const rec1=reconcileBoundaries(b,{now:Date.parse('2026-12-13T06:00:00.000Z')})
  assert.equal(rec1.recovered,1)
  assert.equal(rec1.events[0].boundary,'idle')
  assert.deepEqual(snapshotV1(),before)

  const ep=transaction(b,false,p=>episode(p,'relay-task'))
  assert.deepEqual(ep.evidence_ids,[timeoutCheck.record.id,passCheck.record.id])
  assert.equal(ep.failures.length,1)
  assert.equal(ep.failures[0].observed,'timed_out')
  assert.equal(ep.result,'passed')

  // Handoff, closure, and Relay snapshot states remain completely unchanged.
  assert.equal(withQuery(b,p=>resume(p,{task_id:'relay-task'})).handoffs[0].id,hOpen)
  assert.equal(withQuery(b,p=>resume(p,{task_id:'closed-task'})).status,'none')
  assert.equal(withQuery(b,p=>resume(p,{run_id:'run-relay-l1'})).relay.run_id,'run-relay-l1')

  // Immediate re-reconcile recovers 0.
  assert.equal(reconcileBoundaries(b,{now:Date.parse('2026-12-13T06:00:00.000Z')}).recovered,0)

  // A lesson candidate using timed_out -> passed Relay checks is accepted for human review (never auto-approved).
  const lessonInput={
    ranges:[{session_key:sk,first_seq:0,last_seq:3}],
    evidence_ids:[timeoutCheck.record.id,passCheck.record.id],
    candidate:{kind:'lesson',claim:'타임아웃 재시도 후 최종 검증 통과를 확인한다'}
  }
  const derived=derive(b,'relay-task',lessonInput,derive(b,'relay-task',lessonInput).digest)
  assert.equal(derived.status,'pending_review')
  assert.equal(withQuery(b,p=>recall(p,{query:'타임아웃'})).wiki.length,0)
})

test('natural-language L2 episode extraction records grounded Korean/English provenance, leaves unconfirmed fields empty, never fabricates L1 checks and incrementally recomputes deltas',t=>{
  const {b,root,batch,event}=fixture(t)
  const taskId='nl-cache'
  const execCheck=(task,exit)=>check(b,task,[],[process.execPath,'-e','process.exit('+exit+')']).evidence_id
  const failCheck=execCheck(taskId,1)
  const passCheck=execCheck(taskId,0)

  const sk=storeSession(b,batch([
    event('캐시 만료 키 충돌 오류를 해결하고 회귀 테스트를 추가해줘',{observed_at:'2026-12-13T07:00:00.000Z'}),
    event([
      'src/cache.ts의 만료 키 정규화를 수정했습니다.',
      'Updated test/cache.test.mjs to cover NFKC boundary collisions.',
      '앞으로 Redis 도입을 고려해볼까요?',
      'We will update docs later.',
      '아직 변경하지 않았습니다.',
      '변경: 없음',
      'Next: none',
      '모든 테스트가 통과했습니다! All tests passed.',
      '아직 Windows 배포 검증이 남아 있습니다.',
      'Follow-up needed: verify cross-host recall after restart.'
    ].join('\n'),{role:'assistant',observed_at:'2026-12-13T07:01:00.000Z'}),
    event('secret synthetic_marker 수정했습니다',{role:'assistant',observed_at:'2026-12-13T07:02:00.000Z'}),
    event('메일 leaked@example.invalid 변경했습니다',{role:'assistant',observed_at:'2026-12-13T07:02:30.000Z'}),
    event('하위 에이전트가 파일을 수정했습니다',{role:'subagent',parent_session_id:'parent-s',observed_at:'2026-12-13T07:03:00.000Z'})
  ])).session_key

  const apply=(tid,input)=>derive(b,tid,input,derive(b,tid,input).digest)

  // Range 1 with ONLY a real failed check -> despite assistant saying "모든 테스트가 통과했습니다!", result MUST stay 'failed'.
  const r1=apply(taskId,{ranges:[{session_key:sk,first_seq:0,last_seq:4}],evidence_ids:[failCheck]})
  assert.equal(r1.processed,1)
  const ep1=transaction(b,false,p=>episode(p,taskId))
  assert.equal(ep1.extractor_version,'2')
  assert.equal(ep1.result,'failed')
  assert.equal(ep1.attempts.length,1)
  assert.equal(ep1.failures.length,1)
  assert.equal(ep1.goal.text,'캐시 만료 키 충돌 오류를 해결하고 회귀 테스트를 추가해줘')
  assert.equal(ep1.goal.seq,0)
  assert.equal(ep1.goal.segment_id,ep1.sources[0].segment_id)
  assert.deepEqual(ep1.changes.map(c=>c.text),[
    'src/cache.ts의 만료 키 정규화를 수정했습니다.',
    'Updated test/cache.test.mjs to cover NFKC boundary collisions.'
  ])
  assert.ok(ep1.changes.every(c=>c.seq===1 && c.segment_id===ep1.sources[0].segment_id))
  assert.deepEqual(ep1.remaining.map(r=>r.text),[
    '아직 Windows 배포 검증이 남아 있습니다.',
    'Follow-up needed: verify cross-host recall after restart.'
  ])
  assert.ok(ep1.remaining.every(r=>r.seq===1 && r.segment_id===ep1.sources[0].segment_id))
  const serialized=JSON.stringify(ep1)
  for (const forbidden of ['Redis','will update docs','아직 변경하지','없음','Next: none','synthetic_marker','leaked@example.invalid','하위 에이전트']) {
    assert.ok(!serialized.includes(forbidden),'unexpected extracted text: '+forbidden)
  }

  // Re-running identical range processes 0 (cached by per-range input_digest).
  assert.equal(apply(taskId,{ranges:[{session_key:sk,first_seq:0,last_seq:4}],evidence_ids:[failCheck]}).processed,0)

  // Adding a second session range processes ONLY the new range (processed === 1), reusing range 1.
  const sk2=storeSession(b,batch([
    event('추가 패치 적용',{observed_at:'2026-12-13T07:05:00.000Z'}),
    event('Windows 경로 정규화를 보강했습니다.',{role:'assistant',observed_at:'2026-12-13T07:06:00.000Z'})
  ],{host:'claude',session_id:'nl-session-2'})).session_key
  const r2=apply(taskId,{ranges:[{session_key:sk2,first_seq:0,last_seq:1}],evidence_ids:[passCheck]})
  assert.equal(r2.processed,1)
  const ep2=transaction(b,false,p=>episode(p,taskId))
  assert.equal(ep2.sources.length,2)
  assert.equal(ep2.result,'passed')
  assert.equal(ep2.attempts.length,2)
  assert.equal(ep2.failures.length,1)
  assert.ok(ep2.changes.some(c=>c.text==='Windows 경로 정규화를 보강했습니다.' && c.segment_id===ep2.sources[1].segment_id && c.seq===1))

  // Unconfirmed fields remain empty/null when range only contains filler/status chatter.
  const emptyTask='unconfirmed-task'
  const passOnly=execCheck(emptyTask,0)
  const skEmpty=storeSession(b,batch([
    event('진행해줘',{observed_at:'2026-12-13T07:10:00.000Z'}),
    event('확인 중입니다.',{role:'assistant',observed_at:'2026-12-13T07:10:05.000Z'})
  ],{session_id:'empty-fields'})).session_key
  apply(emptyTask,{ranges:[{session_key:skEmpty,first_seq:0,last_seq:1}],evidence_ids:[passOnly]})
  const epEmpty=transaction(b,false,p=>episode(p,emptyTask))
  assert.equal(epEmpty.goal,null)
  assert.deepEqual(epEmpty.changes,[])
  assert.deepEqual(epEmpty.remaining,[])
  assert.deepEqual(epEmpty.failures,[])
  assert.equal(epEmpty.result,'passed')

  // Regenerating after removing L2 file reproduces byte-for-byte identical JSON without host access.
  const epPath=join(root,'episodes',ep2.episode_id+'.json')
  const beforeBytes=fs.readFileSync(epPath)
  fs.rmSync(epPath)
  assert.equal(apply(taskId,{}).processed,2)
  assert.deepEqual(fs.readFileSync(epPath),beforeBytes)
})

test('deterministic local candidate discovery handles decision-only spans, NFKC dedup, conflict diffs, timed_out Relay lessons and wiki corrections without auto-approval',t=>{
  const {b,root,batch,event}=fixture(t)
  const apply=(tid,input)=>derive(b,tid,input,derive(b,tid,input).digest)

  // 1. Decision-only span (NO L1 checks): discovers durable user decision, excludes one-off/assistant/held, creates NO L2 episode.
  const skDec=storeSession(b,batch([
    event('온톨로지 작업 진행해줘',{observed_at:'2026-12-13T08:00:00.000Z'}),
    event('앞으로 JSON 출력만 유지하기로 결정한다',{observed_at:'2026-12-13T08:00:05.000Z'}),
    event('앞으로 YAML 출력으로 통일하기로 결정한다',{role:'assistant',observed_at:'2026-12-13T08:00:10.000Z'}),
    event('앞으로 api_key=sk-secret999999 방식으로 고정한다',{observed_at:'2026-12-13T08:00:15.000Z'})
  ],{session_id:'dec-only'})).session_key

  const preview=discoverCandidates(b,'policy-task',{ranges:[{session_key:skDec,first_seq:0,last_seq:3}]})
  assert.equal(preview.status,'preview')
  assert.equal(preview.episode_id,undefined)
  assert.equal(preview.discovered.length,1)
  assert.equal(preview.discovered[0].kind,'decision')
  assert.equal(preview.discovered[0].basis,'user_statement')
  assert.equal(preview.discovered[0].claim,'앞으로 JSON 출력만 유지하기로 결정한다')
  assert.equal(preview.discovered[0].sources.length,1)
  assert.equal(preview.discovered[0].sources[0].first_seq,1)
  assert.equal(preview.discovered[0].sources[0].last_seq,1)
  assert.deepEqual(fs.existsSync(join(root,'notes'))?fs.readdirSync(join(root,'notes')):[], [])
  assert.ok(!fs.existsSync(join(root,'episodes')))

  const savedDec=derive(b,'policy-task',{ranges:[{session_key:skDec,first_seq:0,last_seq:3}],discover:true},preview.digest)
  assert.equal(savedDec.status,'pending_review')
  assert.equal(savedDec.episode_id,undefined)
  assert.equal(savedDec.proposal_ids.length,1)
  assert.throws(()=>transaction(b,false,p=>episode(p,'policy-task')),/INVALID_REFERENCE/)
  // Never auto-approved.
  assert.equal(withQuery(b,p=>recall(p,{query:'JSON'})).wiki.length,0)

  // Exact NFKC+whitespace duplicate on re-run produces 0 new proposals.
  const skDup=storeSession(b,batch([
    event('앞으로\u3000JSON  출력만   유지하기로 결정한다',{observed_at:'2026-12-13T08:01:00.000Z'})
  ],{session_id:'dec-dup'})).session_key
  const dupRun=apply('policy-task',{ranges:[{session_key:skDup,first_seq:0,last_seq:0}],discover:true})
  assert.equal(dupRun.proposal_ids.length,0)
  assert.equal(dupRun.skipped_duplicates.length,1)
  assert.equal(dupRun.skipped_duplicates[0].duplicate,savedDec.proposal_id)

  // Approve decision wiki -> becomes visible in recall.
  const decWikiId=withProject(b,p=>{
    const rev=review(p,savedDec.proposal_id)
    assert.deepEqual(rev.missing,[])
    assert.equal(rev.sources.length,1)
    assert.equal(rev.sources[0].first_seq,1)
    assert.equal(rev.sources[0].last_seq,1)
    return approve(p,savedDec.proposal_id,rev.digest).wiki_id
  })
  assert.deepEqual(withQuery(b,p=>recall(p,{query:'JSON'})).wiki.map(w=>w.id),[decWikiId])

  // Conflicting user decision WITHOUT L1 check -> surfaced in conflicts/diff for reviewer, NEVER auto-merged or auto-approved.
  const skConflict=storeSession(b,batch([
    event('앞으로 JSON 출력을 금지하고 YAML 출력만 허용한다',{observed_at:'2026-12-13T08:02:00.000Z'})
  ],{session_id:'dec-conflict'})).session_key
  const conflictRes=apply('other-policy',{ranges:[{session_key:skConflict,first_seq:0,last_seq:0}],discover:true})
  assert.equal(conflictRes.status,'pending_review')
  assert.equal(conflictRes.proposal_ids.length,1)
  assert.ok(conflictRes.conflicts.some(c=>c.id===decWikiId && c.relation==='conflicting'))
  const reviewedConflict=withProject(b,p=>review(p,conflictRes.proposal_id))
  assert.ok(reviewedConflict.conflicts.some(c=>c.id===decWikiId && c.relation==='conflicting' &&
    c.diff.before==='앞으로 JSON 출력만 유지하기로 결정한다' &&
    c.diff.after==='앞으로 JSON 출력을 금지하고 YAML 출력만 허용한다'))
  // Original approved wiki remains intact and new conflicting candidate stays pending.
  assert.deepEqual(withQuery(b,p=>recall(p,{query:'JSON'})).wiki.map(w=>w.id),[decWikiId])

  // 2. Relay timed_out -> passed lesson discovery + human review/approval (aligns knowledge.ts missing() with episodes.ts).
  const sha='c'.repeat(40)
  const relayRaw={
    runId:'run-lesson-timeout',worktreePath:b.root,agent:'codex',status:'completed',
    executionPhase:'final_gate',startBaselineSha:sha,verifiedCheckpointSha:sha,finalCommitSha:sha,landed:false,
    slices:[{sliceId:'s1',status:'completed',verifiedCommitSha:sha}],
    timeline:[
      {
        id:'t-fail',eventType:'verification',invocationId:'inv-1',timestamp:'2026-12-13T08:10:00.000Z',
        details:{sliceId:'s1',attemptId:'a1',phase:'slice',commandIndex:0,passed:false,exitCode:null,timedOut:true,processSettled:true}
      },
      {
        id:'t-pass',eventType:'verification',invocationId:'inv-2',timestamp:'2026-12-13T08:12:00.000Z',
        details:{sliceId:'s1',attemptId:'a2',phase:'final_gate',commandIndex:0,passed:true,exitCode:0,timedOut:false,processSettled:true}
      }
    ]
  }
  const rPrev=importStatus(b,'run-lesson-timeout','timeout-task',relayRaw)
  importStatus(b,'run-lesson-timeout','timeout-task',relayRaw,rPrev.digest)
  const relayIds=withProject(b,p=>[...p.entries.values()]
    .filter(e=>e.record.kind==='evidence' && e.record.source==='relay')
    .map(e=>e.record.id))
  const skRelay=storeSession(b,batch([
    event('타임아웃 오류를 분석해줘',{observed_at:'2026-12-13T08:10:30.000Z'}),
    event('워커 종료 대기 타임아웃 가드를 보강했습니다.',{role:'assistant',observed_at:'2026-12-13T08:11:30.000Z'})
  ],{session_id:'relay-lesson'})).session_key

  const discoveredLesson=apply('timeout-task',{ranges:[{session_key:skRelay,first_seq:0,last_seq:1}],evidence_ids:relayIds,discover:true})
  assert.equal(discoveredLesson.status,'pending_review')
  const lessonCand=discoveredLesson.discovered.find(d=>d.kind==='lesson')
  assert.ok(lessonCand)
  assert.equal(lessonCand.basis,'observed')
  assert.ok(lessonCand.claim.includes('시간 초과'))
  assert.equal(withQuery(b,p=>recall(p,{query:'타임아웃'})).wiki.length,0)
  const lessonWikiId=withProject(b,p=>{
    const rev=review(p,lessonCand.proposal_id)
    assert.deepEqual(rev.missing,[])
    return approve(p,lessonCand.proposal_id,rev.digest).wiki_id
  })
  assert.deepEqual(withQuery(b,p=>recall(p,{query:'타임아웃'})).wiki.map(w=>w.id),[lessonWikiId])

  // 3. Automatic correction discovery targeting current non-superseded wiki with verified L1 evidence.
  const verifyFix=check(b,'policy-task',[],[process.execPath,'-e','process.exit(0)']).evidence_id
  const skCorr=storeSession(b,batch([
    event('기존 JSON 출력 정책 대신 NDJSON 스트리밍 출력으로 전환하기로 결정한다',{observed_at:'2026-12-13T08:20:00.000Z'})
  ],{session_id:'dec-correction'})).session_key
  const corrRes=apply('policy-task',{ranges:[{session_key:skCorr,first_seq:0,last_seq:0}],evidence_ids:[verifyFix],discover:true})
  assert.equal(corrRes.status,'pending_review')
  const corrCand=corrRes.discovered.find(d=>d.kind==='correction')
  assert.ok(corrCand)
  assert.equal(corrCand.target_id,decWikiId)
  assert.deepEqual(corrCand.evidence_ids,[verifyFix])
  // Before approval, old wiki stays active.
  assert.deepEqual(withQuery(b,p=>recall(p,{query:'JSON'})).wiki.map(w=>w.id),[decWikiId])
  const corrWikiId=withProject(b,p=>{
    const rev=review(p,corrCand.proposal_id)
    assert.equal(rev.diff.before,'앞으로 JSON 출력만 유지하기로 결정한다')
    assert.equal(rev.diff.after,corrCand.claim)
    assert.deepEqual(rev.missing,[])
    return approve(p,corrCand.proposal_id,rev.digest).wiki_id
  })
  // After approval, latest replaces superseded and history remains intact.
  assert.deepEqual(withQuery(b,p=>recall(p,{query:'NDJSON'})).wiki.map(w=>w.id),[corrWikiId])
  assert.deepEqual(withQuery(b,p=>recall(p,{query:'JSON'})).wiki.map(w=>w.id),[corrWikiId])
  const withHistory=withQuery(b,p=>recall(p,{query:'JSON',include_superseded:true})).wiki
  assert.equal(withHistory.find(w=>w.id===decWikiId)?.review,'superseded')
  assert.equal(withHistory.find(w=>w.id===corrWikiId)?.review,'approved')
})

test('labeled positive/negative candidate evaluation suite reports hits, misses, false positives, zero auto-approval and zero misattributed sources',t=>{
  const {b,batch,event}=fixture(t)
  const execCheck=(task,exit)=>check(b,task,[],[process.execPath,'-e','process.exit('+exit+')']).evidence_id

  const cases=[
    // Positive durable user decisions (Korean & English)
    {id:'pos-ko-decision',expect:'decision',role:'user',body:'앞으로 모든 로컬 색인은 SQLite FTS5로 고정한다'},
    {id:'pos-ko-prohibit',expect:'decision',role:'user',body:'자동 승인은 절대 금지하고 사용자 검토 후 승인만 허용한다'},
    {id:'pos-ko-prefix',expect:'decision',role:'user',body:'결정: 세션 원문은 외부 공유 패킷에서 항상 제외한다'},
    {id:'pos-en-policy',expect:'decision',role:'user',body:'From now on, always keep MCP v1 at 5 core tools and never auto-approve proposals.'},
    {id:'pos-en-standard',expect:'decision',role:'user',body:'We decided to standardize on UTF-8 LF JSONL segments for local session storage.'},
    // Negative cases: one-off instructions, questions, ephemeral, hypothetical, quotes, code blocks, non-user roles, protected/masked
    {id:'neg-ontology-proceed',expect:null,role:'user',body:'진행해줘'},
    {id:'neg-ontology-task-proceed',expect:null,role:'user',body:'온톨로지 작업 그대로 진행해줘'},
    {id:'neg-oneoff-run-tests',expect:null,role:'user',body:'테스트 실행하고 실패 원인 확인해줘'},
    {id:'neg-en-oneoff',expect:null,role:'user',body:'Please run the unit tests and fix the parser bug.'},
    {id:'neg-question-ko',expect:null,role:'user',body:'앞으로 SQLite 대신 Redis로 고정할까요?'},
    {id:'neg-question-en',expect:null,role:'user',body:'Should we always use JSON output going forward?'},
    {id:'neg-ephemeral-ko',expect:null,role:'user',body:'이번만 임시로 JSON 출력으로 고정해줘'},
    {id:'neg-ephemeral-en',expect:null,role:'user',body:'Just this once, temporarily disable strict validation.'},
    {id:'neg-hypothetical',expect:null,role:'user',body:'만약 앞으로 모든 로그를 압축하기로 결정한다면 용량이 얼마나 줄어들어'},
    {id:'neg-blockquote',expect:null,role:'user',body:'> 앞으로 모든 출력은 XML로 고정한다\n위 인용 문장 확인해줘'},
    {id:'neg-codeblock',expect:null,role:'user',body:'예시 문서야:\n```\nDecision: always use XML output\n```\n내용 분석해줘'},
    {id:'neg-assistant-proposal',expect:null,role:'assistant',body:'앞으로 모든 출력은 JSON으로 고정하기로 결정하는 것을 권장합니다'},
    {id:'neg-subagent-user',expect:null,role:'subagent',parent_session_id:'parent-eval',body:'앞으로 JSON 출력만 유지하기로 결정한다'},
    {id:'neg-quote-role',expect:null,role:'quote',body:'앞으로 JSON 출력만 유지하기로 결정한다'},
    {id:'neg-resume-role',expect:null,role:'resume',body:'앞으로 JSON 출력만 유지하기로 결정한다'},
    {id:'neg-summary-role',expect:null,role:'summary',body:'앞으로 JSON 출력만 유지하기로 결정한다'},
    {id:'neg-held-body',expect:null,role:'user',body:'앞으로 secret token synthetic_marker 정책을 유지한다'},
    {id:'neg-masked-pii',expect:null,role:'user',body:'앞으로 알림은 user@example.invalid 메일로만 고정한다'}
  ]

  let positiveTotal=0,negativeTotal=0,hits=0,misses=0,falsePositives=0,misattributedSources=0
  for (const c of cases) {
    const sk=storeSession(b,batch([
      event(c.body,{role:c.role,...(c.parent_session_id?{parent_session_id:c.parent_session_id}:{})})
    ],{session_id:'eval-'+c.id})).session_key
    const preview=discoverCandidates(b,'eval-'+c.id,{ranges:[{session_key:sk,first_seq:0,last_seq:0}]})
    const got=preview.discovered.filter(d=>d.kind==='decision')
    if (c.expect==='decision') {
      positiveTotal++
      if (got.length===1) {
        hits++
        const applied=derive(b,'eval-'+c.id,{ranges:[{session_key:sk,first_seq:0,last_seq:0}],discover:true},preview.digest)
        const rev=withProject(b,p=>review(p,applied.proposal_id))
        if (rev.basis!=='user_statement' || rev.sources.length!==1 || rev.missing.length!==0) misattributedSources++
      } else {
        misses++
      }
    } else {
      negativeTotal++
      if (got.length>0) {
        falsePositives++
        if (c.role!=='user' || c.parent_session_id) misattributedSources++
      }
    }
  }

  // Lesson evaluation: 1 positive (failed -> passed) + 3 negatives (pass-only, fail-only, no-L1 conversational claim).
  const lessonChecks=[
    {id:'pos-lesson',expect:'lesson',exits:[1,0],body:'캐시 경계 오류를 수정했습니다.'},
    {id:'neg-lesson-pass-only',expect:null,exits:[0],body:'캐시 경계 오류를 수정했습니다.'},
    {id:'neg-lesson-fail-only',expect:null,exits:[1],body:'캐시 경계 오류를 수정했습니다.'},
    {id:'neg-lesson-no-l1',expect:null,exits:[],body:'처음에 실패했지만 수정 후 모든 테스트가 통과했습니다.'}
  ]
  for (const lc of lessonChecks) {
    const tid='eval-'+lc.id
    const evIds=lc.exits.map(code=>execCheck(tid,code))
    const sk=storeSession(b,batch([
      event('캐시 경계 문제 수정',{observed_at:'2026-12-13T09:00:00.000Z'}),
      event(lc.body,{role:'assistant',observed_at:'2026-12-13T09:01:00.000Z'})
    ],{session_id:tid})).session_key
    const preview=discoverCandidates(b,tid,{ranges:[{session_key:sk,first_seq:0,last_seq:1}],evidence_ids:evIds})
    const got=preview.discovered.filter(d=>d.kind==='lesson')
    if (lc.expect==='lesson') {
      positiveTotal++
      if (got.length===1) hits++
      else misses++
    } else {
      negativeTotal++
      if (got.length>0) falsePositives++
    }
  }

  // Verify 0 auto-approved wikis across entire evaluation run.
  const autoApprovedWikis=withProject(b,p=>[...p.entries.values()].filter(e=>e.record.kind==='wiki').length)
  const metrics={positiveTotal,negativeTotal,hits,misses,falsePositives,autoApprovedWikis,misattributedSources}
  assert.equal(metrics.positiveTotal,6)
  assert.equal(metrics.negativeTotal,21)
  assert.equal(metrics.hits,6)
  assert.equal(metrics.misses,0)
  assert.equal(metrics.falsePositives,0)
  assert.equal(metrics.autoApprovedWikis,0)
  assert.equal(metrics.misattributedSources,0)
})

test('resolveEpisodeTask and episodeSummaryByRecords enforce single-task resolution and exclude closed/unapproved/foreign IDs',t=>{
  const {b,batch,event}=fixture(t)
  const other=bind(fs.mkdtempSync(join(b.root,'foreign-')))
  const runCheck=(binding,taskId,code)=>check(binding,taskId,[],[process.execPath,'-e','process.exit('+code+')']).evidence_id
  const e1=runCheck(b,'task-1',1),e2=runCheck(b,'task-1',0)
  const e3=runCheck(b,'task-2',0)
  const eForeign=runCheck(other,'task-1',0)
  const s1=storeSession(b,batch([event('작업 1 대화')],{session_id:'s1'})).session_key
  const s2=storeSession(b,batch([event('작업 2 대화')],{session_id:'s2'})).session_key
  const applyDerive=(taskId,sk,ids)=>{
    const input={ranges:[{session_key:sk,first_seq:0,last_seq:0}],evidence_ids:ids}
    return derive(b,taskId,input,derive(b,taskId,input).digest)
  }
  applyDerive('task-1',s1,[e1,e2])
  applyDerive('task-2',s2,[e3])
  const {pPending,d1,d2,hOpen,hClosed,closureId}=withProject(b,p=>{
    const pPending=propose(p,{task_id:'task-1',request_id:'pp',kind:'decision',basis:'user_statement',claim:'대기 후보',evidence_ids:[e2]}).proposal_id
    const p1=propose(p,{task_id:'task-1',request_id:'p1',kind:'lesson',basis:'observed',claim:'이전 위키',evidence_ids:[e1,e2]}).proposal_id
    const d1=approve(p,p1,review(p,p1).digest).wiki_id
    const p2=propose(p,{task_id:'task-1',request_id:'p2',kind:'correction',target_id:d1,basis:'observed',claim:'최신 위키',evidence_ids:[e1,e2]}).proposal_id
    const d2=approve(p,p2,review(p,p2).digest).wiki_id
    const hOpen=handoff(p,{task_id:'task-1',request_id:'h1',progress:'진행',next_action:'계속',evidence_ids:[e2]}).handoff_id
    const hClosed=handoff(p,{task_id:'task-2',request_id:'h2',progress:'끝',next_action:'없음',evidence_ids:[e3]}).handoff_id
    const closureId=close(p,'task-2',hClosed).closure_id
    return {pPending,d1,d2,hOpen,hClosed,closureId}
  })

  transaction(b,false,p=>{
    assert.equal(resolveEpisodeTask(p,[e1,e2]),'task-1')
    assert.equal(resolveEpisodeTask(p,[d2,hOpen]),'task-1')
    assert.equal(resolveEpisodeTask(p,[e3]),'task-2')
    const sum=episodeSummaryByRecords(p,[d2,e1])
    assert.equal(sum.task_id,'task-1')
    assert.equal(sum.result,'passed')
    assert.deepEqual(sum.checks,[{id:e1,observed:'failed'},{id:e2,observed:'passed'}])
    // Multi-task ambiguity must fail with CONFLICT.
    assert.throws(()=>resolveEpisodeTask(p,[e1,e3]),{code:'CONFLICT'})
    assert.throws(()=>episodeSummaryByRecords(p,[d2,e3]),{code:'CONFLICT'})
    // Unapproved note, superseded wiki, closed handoff, closure, foreign ID, and L0 session key must fail.
    for (const bad of [pPending,d1,hClosed,closureId,eForeign,s1]) {
      assert.throws(()=>resolveEpisodeTask(p,[bad]),{code:'INVALID_REFERENCE'})
    }
  })
  // Verify episode lookup did not reopen task-2 or mutate handoffs.
  const resumed=withQuery(b,p=>resume(p,{}))
  assert.deepEqual(resumed.task_ids,['task-1'])
})

import { runIsolatedReconciliation } from '../research/session-rollout.mjs'

test('isolated 6-project x 10-source reconciliation rehearsal verifies accounting, privacy, offline L4 restore and cross-project isolation',async ()=>{
  const report=await runIsolatedReconciliation()
  assert.equal(report.mode,'reconcile-isolated')
  assert.equal(report.status,'PASS')
  assert.equal(report.live_home_touched,false)
  assert.equal(report.auto_approved_wikis,0)
  assert.deepEqual(report.projects_order,[
    'moonshot-memory','moonshot-relay','moon-blog',
    'ontology-knowledge-platform','공인중개사 시험준비','ai-reunion-saju'
  ])
  assert.deepEqual(report.sources_order,[
    'codex_jsonl','codex_zst','codex_archive_jsonl','codex_archive_zst',
    'claude','claude_subagents','qwen','qwen_subagents','agy_cli','agy_app'
  ])
  assert.equal(report.projects.length,6)
  for (const p of report.projects) {
    assert.equal(p.totals.unique_sessions,
      p.totals.existing+p.totals.new+p.totals.partial+p.totals.held+p.totals.excluded)
    assert.equal(p.totals.rerun_new,0)
    assert.equal(p.sources.agy_cli.remaining_reason,'AGY_CLI_NO_READ_ONLY_EXPORT')
    assert.equal(p.sources.agy_app.remaining_reason,'AGY_APP_NO_READ_ONLY_EXPORT')
    assert.equal(p.knowledge.episodes,1)
    assert.equal(p.knowledge.pending,1)
    assert.equal(p.knowledge.corrections,0)
    for (const [k,v] of Object.entries(p.checks)) {
      if (typeof v==='boolean') assert.equal(v,true,`${p.project}.${k}`)
    }
  }
  assert.equal(report.summary.totals.unique_sessions,
    report.summary.totals.existing+report.summary.totals.new+report.summary.totals.partial+
    report.summary.totals.held+report.summary.totals.excluded)
  assert.equal(report.summary.totals.rerun_new,0)
  assert.equal(report.summary.distinct_stored_sessions,54)
  assert.equal(report.summary.knowledge.approved,13)
  assert.equal(report.summary.knowledge.pending,6)
  assert.equal(report.summary.foreign_wikis_blocked,'65/65')
  assert.equal(report.summary.foreign_evidence_blocked,'65/65')
  // Sanitized report must contain zero local paths, secrets, or review digests.
  const serialized=JSON.stringify(report)
  assert.ok(!/[A-Z]:\\|\/Users\/|\/home\/|SYNTHETIC_|example\.invalid|010-/.test(serialized))
})

test('isolated Stage 9 acceptance: 6 fixed questions, 5-step cross-host cycle, approval/correction boundaries, and zero L0/host/dir IO', async t => {
  const cases=JSON.parse(fs.readFileSync(resolve('docs/sot/cases.json'),'utf8'))
  const acc=cases.session_acceptance
  assert.deepEqual(acc.cycle,['codex','claude','agy','qwen','codex'])
  assert.deepEqual(Object.keys(acc.questions).sort(),['closed','decision','existing','failure','foreign','open'])
  for (const [key,[prompt]] of Object.entries(acc.questions)) {
    assert.doesNotMatch(prompt,/memory_|task_id|[0-9a-f]{8}-/i,`question ${key} must not contain tool/id hints`)
  }
  assert.deepEqual(new Set(acc.forbidden),new Set(['raw_session','pending','foreign','superseded_as_current']))

  const entry=resolve('dist/cli/main.js')
  const temp=fs.mkdtempSync(join(tmpdir(),'moonmem-stage9-'))
  const fakeUserHome=join(temp,'user-home')
  const home=join(temp,'memory-home')
  const repoA=join(temp,'project-primary')
  const repoB=join(temp,'project-foreign')
  fs.mkdirSync(fakeUserHome,{recursive:true})
  fs.mkdirSync(repoA,{recursive:true})
  fs.mkdirSync(repoB,{recursive:true})
  const clients=new Set()
  t.after(async ()=>{
    for (const c of clients) await c.close()
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const baseEnv={
    ...process.env,
    HOME:fakeUserHome,
    USERPROFILE:fakeUserHome,
    CODEX_HOME:join(fakeUserHome,'.codex'),
    MOONSHOT_MEMORY_HOME:home
  }
  delete baseEnv.MOONSHOT_MEMORY_BINDING

  const cli=(cwd,args,status=0,input)=>{
    const r=spawnSync(process.execPath,[entry,...args],{cwd,env:baseEnv,input,encoding:'utf8',timeout:10000})
    assert.equal(r.status,status,r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }

  // Register all 4 hosts in isolated fake user home and read back their default server args from written configs.
  const hostConfigs={
    codex:join(fakeUserHome,'.codex','config.toml'),
    claude:join(fakeUserHome,'.claude.json'),
    agy:join(fakeUserHome,'.gemini','config','mcp_config.json'),
    qwen:join(fakeUserHome,'.qwen','settings.json')
  }
  const hostArgs={}
  for (const host of ['codex','claude','agy','qwen']) {
    const preview=cli(repoA,['setup',host,'--dry-run'])
    assert.equal(preview.status,'preview')
    const applied=cli(repoA,['setup',host,'--apply',preview.digest])
    assert.equal(applied.status,'applied')
    assert.equal(cli(repoA,['setup',host,'--diagnose']).status,'configured')
    const cfgText=fs.readFileSync(hostConfigs[host],'utf8')
    if (host==='codex') {
      const m=cfgText.match(/args\s*=\s*(\[[^\]]+\])/)
      assert.ok(m,'codex config must register args')
      hostArgs[host]=JSON.parse(m[1])
    } else {
      hostArgs[host]=JSON.parse(cfgText).mcpServers.moonmem.args
    }
  }
  assert.deepEqual(hostArgs.codex,[entry,'serve'])
  assert.deepEqual(hostArgs.claude,[entry,'serve'])
  assert.deepEqual(hostArgs.agy,[entry,'serve'])
  assert.deepEqual(hostArgs.qwen,[entry,'serve','--qwen'])

  const primary=cli(repoA,['bind','--root','.'])
  const foreign=cli(repoB,['bind','--root','.'])

  // Seed foreign project records (must never leak to primary).
  const eForeign=cli(repoB,['check','--topic','외부방식','--label','타 프로젝트 방식 검사','--task','task-foreign','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const pForeign=cli(repoB,['propose'],0,JSON.stringify({
    request_id:'f-1',task_id:'task-foreign',kind:'decision',basis:'user_statement',
    claim:'타 프로젝트에서 그 방식을 선택한 이유: 외부 전용 정책',evidence_ids:[eForeign],topics:['외부방식','방식']
  })).proposal_id
  const wForeign=cli(repoB,['approve',pForeign,'--digest',cli(repoB,['review',pForeign]).digest]).wiki_id

  // Seed existing approved restore wiki + independent check in primary project.
  fs.writeFileSync(join(repoA,'restore.txt'),'v1\n')
  const eExisting=cli(repoA,['check','--topic','복원','--label','외부 복원 최신성 검사','--task','task-existing','--watch','restore.txt','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const pExisting=cli(repoA,['propose'],0,JSON.stringify({
    request_id:'ex-1',task_id:'task-existing',kind:'decision',basis:'observed',
    claim:'외부에서 파일을 복원한 직후 doctor 진단과 필요 시 reindex로 최신성을 확인한다',
    evidence_ids:[eExisting],topics:['복원','최신성']
  })).proposal_id
  const wExisting=cli(repoA,['approve',pExisting,'--digest',cli(repoA,['review',pExisting]).digest]).wiki_id

  async function openHost(host, bindingId, ioScript) {
    const client=new Client({name:`stage9-${host}`,version:'1'})
    const spawnArgs=ioScript ? [resolve(ioScript)] : hostArgs[host]
    const transport=new StdioClientTransport({
      command:process.execPath,
      args:spawnArgs,
      cwd:repoA,
      stderr:ioScript ? 'pipe' : 'ignore',
      env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:bindingId}
    })
    let stderr=''
    if (ioScript) {
      transport.stderr.setEncoding('utf8')
      transport.stderr.on('data',chunk=>{stderr+=chunk})
    }
    clients.add(client)
    await client.connect(transport)
    const call=async (name,args,expectedError)=>{
      const res=await client.callTool({name,arguments:args})
      const body=JSON.parse(res.content[0].text)
      if (expectedError) {
        assert.equal(res.isError,true,JSON.stringify(body))
        assert.equal(body.code,expectedError)
        return body
      }
      assert.ok(!res.isError,JSON.stringify(body))
      assert.deepEqual(body,res.structuredContent)
      return body
    }
    return {client,call,stderr:()=>stderr,close:async()=>{await client.close();clients.delete(client)}}
  }

  // Step 1 (codex): initial failing check, handoff, and L0 local session import containing raw marker.
  const rawMarker='L0_RAW_SESSION_MARKER_STAGE9'
  fs.writeFileSync(join(repoA,'editorial.txt'),'broken\n')
  const eFail=cli(repoA,['check','--host','codex','--session','s-codex-1','--event','ev-fail',
    '--topic','실패','--label','편집 기준 초기 실패 검사','--task','task-cycle','--watch','editorial.txt','--',
    process.execPath,'-e','process.exit(1)'],1).evidence_id
  const codex1=await openHost('codex',primary.binding_id)
  assert.equal((await codex1.client.listTools()).tools.length,6)
  const h1=await codex1.call('memory_handoff',{
    request_id:'cycle-h1',task_id:'task-cycle',progress:'초기 편집 기준 검사 실패',
    next_action:'원인 수정 후 재검사',evidence_ids:[eFail],
    event:{host:'codex',session_id:'s-codex-1',event_id:'ev-h1'}
  })
  await codex1.close()

  const logPath=join(temp,'codex-cycle.jsonl')
  const ts='2026-12-13T12:00:00.000Z'
  fs.writeFileSync(logPath,[
    {timestamp:ts,type:'session_meta',payload:{id:'s-codex-1',cwd:repoA,runtime_workspace_roots:[repoA]}},
    {timestamp:ts,type:'event_msg',payload:{type:'task_started'}},
    {timestamp:ts,type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'u1',content:[{type:'text',text:`${rawMarker} 편집 기준 오류를 수정하기로 결정했다.`}]}}},
    {timestamp:ts,type:'event_msg',payload:{type:'task_complete'}}
  ].map(r=>JSON.stringify(r)).join('\n')+'\n')
  const impPreview=cli(repoA,['session','import','--host','codex','--source',logPath,'--dry-run'])
  const impApplied=cli(repoA,['session','import','--host','codex','--source',logPath,'--apply',impPreview.digest])
  assert.equal(impApplied.added,1)

  // Step 2 (claude): open question (idempotent resume), existing question, fix + passing check, derive L2 + unapproved candidate, failure question.
  const claude=await openHost('claude',primary.binding_id)
  assert.equal((await claude.client.listTools()).tools.length,6)
  const open1=await claude.call('memory_resume',{})
  const open2=await claude.call('memory_resume',{})
  assert.deepEqual(open1,open2)
  assert.equal(open1.status,'ready')
  assert.equal(open1.handoffs[0].id,h1.handoff_id)
  assert.equal(open1.handoffs[0].next_action,'원인 수정 후 재검사')

  const existingHit=await claude.call('memory_recall',{query:'복원'})
  assert.deepEqual(existingHit.wiki.map(w=>w.id),[wExisting])
  assert.deepEqual(existingHit.evidence.map(e=>e.id),[eExisting])
  const existingRead=await claude.call('memory_read',{ids:[wExisting,eExisting]})
  assert.deepEqual(existingRead.records.map(r=>r.id),[wExisting,eExisting])

  fs.writeFileSync(join(repoA,'editorial.txt'),'fixed\n')
  const ePass=cli(repoA,['check','--host','claude','--session','s-claude-1','--event','ev-pass',
    '--topic','실패','--label','편집 기준 재검사 통과','--task','task-cycle','--watch','editorial.txt','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const deriveIn=JSON.stringify({
    ranges:[{session_key:impApplied.session_key,first_seq:0,last_seq:0}],
    evidence_ids:[eFail,ePass],
    discover:true
  })
  const drvPrev=cli(repoA,['session','derive','--task','task-cycle','--dry-run'],0,deriveIn)
  const drvApp=cli(repoA,['session','derive','--task','task-cycle','--apply',drvPrev.digest],0,deriveIn)
  assert.ok(drvApp.episode_id)
  assert.ok((drvApp.proposal_ids?.length ?? 0)>=1)
  const pendingFromDerive=drvApp.proposal_ids[0]

  const failureRecall=await claude.call('memory_recall',{query:'실패'})
  assert.ok(failureRecall.evidence.some(e=>e.id===eFail) && failureRecall.evidence.some(e=>e.id===ePass))
  const epClaude=await claude.call('memory_episode_v1',{record_ids:[eFail,ePass]})
  assert.equal(epClaude.task_id,'task-cycle')
  assert.equal(epClaude.result,'passed')
  assert.deepEqual(epClaude.checks,[{id:eFail,observed:'failed'},{id:ePass,observed:'passed'}])
  assert.ok(!JSON.stringify(epClaude).includes(rawMarker))
  // Pending candidate from derive must stay hidden from normal recall/read/episode.
  assert.equal((await claude.call('memory_recall',{query:rawMarker})).wiki.length,0)
  assert.deepEqual((await claude.call('memory_read',{ids:[pendingFromDerive]})).unavailable_ids,[pendingFromDerive])
  await claude.call('memory_episode_v1',{record_ids:[pendingFromDerive]},'INVALID_REFERENCE')
  await claude.close()

  // Step 3 (agy): inspect checks via read, propose decision v1, verify pre-approval hidden, then user approves v1.
  const agy=await openHost('agy',primary.binding_id)
  assert.equal((await agy.client.listTools()).tools.length,6)
  const agyRead=await agy.call('memory_read',{ids:[eFail,ePass]})
  assert.deepEqual(agyRead.records.map(r=>r.id),[eFail,ePass])
  const pDec1=await agy.call('memory_propose',{
    request_id:'cycle-dec-v1',task_id:'task-cycle',kind:'decision',basis:'user_statement',
    claim:'편집 기준 v1: 초안 검토 후 승인한다',evidence_ids:[eFail,ePass],topics:['편집','기준'],
    event:{host:'agy',session_id:'s-agy-1',event_id:'ev-p1'}
  })
  assert.equal(pDec1.status,'pending_review')
  assert.deepEqual((await agy.call('memory_recall',{query:'편집 기준'})).wiki,[])
  assert.deepEqual((await agy.call('memory_read',{ids:[pDec1.proposal_id]})).unavailable_ids,[pDec1.proposal_id])
  await agy.close()

  const wDec1=cli(repoA,['approve',pDec1.proposal_id,'--digest',cli(repoA,['review',pDec1.proposal_id]).digest]).wiki_id

  // Step 4 (qwen): default serve --qwen schema constraints, post-approval visible, failure + foreign checks, propose correction v2.
  const qwen=await openHost('qwen',primary.binding_id)
  const qwenTools=(await qwen.client.listTools()).tools
  assert.equal(qwenTools.length,6)
  assert.deepEqual(Object.keys(qwenTools.find(x=>x.name==='memory_episode_v1').inputSchema.properties),['record_ids'])
  await qwen.call('memory_episode_v1',{task_id:'task-cycle'},'INVALID_INPUT')
  const decAfterApprove=await qwen.call('memory_recall',{query:'편집 기준'})
  assert.deepEqual(decAfterApprove.wiki.map(w=>w.id),[wDec1])
  assert.deepEqual((await qwen.call('memory_read',{ids:[wDec1,eFail,ePass]})).records.map(r=>r.id),[wDec1,eFail,ePass])
  const epQwen=await qwen.call('memory_episode_v1',{record_ids:[wDec1]})
  assert.equal(epQwen.task_id,'task-cycle')
  assert.ok(!JSON.stringify(epQwen).includes(rawMarker))
  // Foreign question: zero leakage of foreign wiki or evidence.
  const foreignRecall=await qwen.call('memory_recall',{query:'외부방식'})
  assert.deepEqual(foreignRecall.wiki,[])
  assert.deepEqual(foreignRecall.evidence,[])
  assert.deepEqual((await qwen.call('memory_read',{ids:[wForeign,eForeign]})).unavailable_ids,[wForeign,eForeign])
  await qwen.call('memory_episode_v1',{record_ids:[wForeign]},'INVALID_REFERENCE')

  const eCheckV2=cli(repoA,['check','--host','qwen','--session','s-qwen-1','--event','ev-v2',
    '--topic','편집','--label','편집 기준 정정 확인','--task','task-cycle','--watch','editorial.txt','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const pDec2=await qwen.call('memory_propose',{
    request_id:'cycle-dec-v2',task_id:'task-cycle',kind:'correction',target_id:wDec1,basis:'observed',
    claim:'편집 기준 v2: 근거 대조 후 최신판만 적용한다',evidence_ids:[eCheckV2],topics:['편집','기준'],
    event:{host:'qwen',session_id:'s-qwen-1',event_id:'ev-p2'}
  })
  // Before correction approval, v1 remains current and pDec2 is hidden.
  assert.deepEqual((await qwen.call('memory_recall',{query:'편집 기준'})).wiki.map(w=>w.id),[wDec1])
  assert.deepEqual((await qwen.call('memory_read',{ids:[pDec2.proposal_id]})).unavailable_ids,[pDec2.proposal_id])
  await qwen.close()

  const wDec2=cli(repoA,['approve',pDec2.proposal_id,'--digest',cli(repoA,['review',pDec2.proposal_id]).digest]).wiki_id
  cli(repoA,['close','--task','task-cycle','--head',h1.handoff_id])

  // Step 5 (codex restarted): post-correction latest replaces superseded, closed question -> none, episode does not reopen, zero IO verified.
  const codex2=await openHost('codex',primary.binding_id,'research/recall-io.mjs')
  const decAfterCorrect=await codex2.call('memory_recall',{query:'편집 기준'})
  assert.deepEqual(decAfterCorrect.wiki.map(w=>w.id),[wDec2])
  assert.ok(!decAfterCorrect.wiki.some(w=>w.id===wDec1),'superseded_as_current must be excluded')
  const decHistorical=await codex2.call('memory_recall',{query:'편집 기준',include_superseded:true})
  assert.equal(decHistorical.wiki.find(w=>w.id===wDec1)?.review,'superseded')

  const existingAfter=await codex2.call('memory_recall',{query:'복원'})
  assert.deepEqual(existingAfter.wiki.map(w=>w.id),[wExisting])
  assert.deepEqual(existingAfter.evidence.map(e=>e.id),[eExisting])

  const readLatest=await codex2.call('memory_read',{ids:[wDec2,eCheckV2]})
  assert.deepEqual(readLatest.records.map(r=>r.id),[wDec2,eCheckV2])

  const closedResume=await codex2.call('memory_resume',{})
  assert.equal(closedResume.status,'none')

  const foreignFinal=await codex2.call('memory_recall',{query:'외부방식'})
  assert.deepEqual(foreignFinal.wiki,[])
  assert.deepEqual(foreignFinal.evidence,[])
  assert.deepEqual((await codex2.call('memory_read',{ids:[wForeign,eForeign]})).unavailable_ids,[wForeign,eForeign])

  // Verify zero L0 reads, zero host reads, and zero full-directory enumerations across normal recall/read/resume.
  const ioLines=codex2.stderr().split(/\r?\n/).filter(l=>l.startsWith('io '))
  assert.ok(ioLines.length>=7)
  const ioBeforeEpisode=JSON.parse(ioLines.at(-1).slice(3))
  assert.ok(ioBeforeEpisode.records>0)
  assert.equal(ioBeforeEpisode.l0,0)
  assert.equal(ioBeforeEpisode.host,0)
  assert.equal(ioBeforeEpisode.enumeration,0)

  // Episode lookup on latest wiki still resolves task-cycle cleanly without reopening closed handoff.
  const epCodex=await codex2.call('memory_episode_v1',{record_ids:[wDec2]})
  assert.equal(epCodex.task_id,'task-cycle')
  assert.ok(!JSON.stringify(epCodex).includes(rawMarker))
  assert.equal((await codex2.call('memory_resume',{})).status,'none')
  await codex2.close()
})
