import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { recall } from '../dist/retrieval/query.js'
import { hash } from '../dist/domain/records.js'
import { completeJsonl } from '../dist/domain/session.js'
import { storeSession, showSession, checkpoint, deleteSession } from '../dist/store/sessions.js'
import { rebuildSessions, transaction } from '../dist/store/session-index.js'

import { derive, episode } from '../dist/store/episodes.js'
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
