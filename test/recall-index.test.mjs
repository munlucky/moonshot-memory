import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { base, hash, reviewDigest } from '../dist/domain/records.js'
import { bind } from '../dist/store/bindings.js'
import { encode, withProject, withSnapshot, withReadOnlyProject } from '../dist/store/project.js'
import { directoryMark } from '../dist/store/recall-catalog.js'
import { prepareRules, ruleBlock } from '../dist/retrieval/standing-rules.js'
import { withBatchQuery, withQuery } from '../dist/store/recall-index.js'
import { check } from '../dist/domain/check.js'
import { handoff, resume, close } from '../dist/domain/handoffs.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { read, recall } from '../dist/retrieval/query.js'

function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'moonmem-recall-index-'))
  const oldHome=process.env.MOONSHOT_MEMORY_HOME
  const oldStrict=process.env.MOONSHOT_MEMORY_STRICT_RECALL
  const envKey='MOONSHOT_MEMORY_STRICT_RECALL'
  delete process.env[envKey]
  const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,'home')
  t.after(()=>{
    if(oldHome===undefined)delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=oldHome
    if(oldStrict===undefined)delete process.env[envKey]
    else process.env[envKey]=oldStrict
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const root=join(temp,'한글 작업')
  mkdirSync(root)
  const binding=bind(root)
  const source=join(home,'projects',binding.project_id)
  const dbPath=join(source,'index.sqlite')
  return {binding,dbPath,source,root,home,
    fast:query=>withQuery(binding,v=>recall(v,query)),
    strict:query=>withProject(binding,v=>recall(v,query)),
    seed:(...rows)=>withProject(binding,p=>{for(const row of rows)p.save(row)})
  }
}

function checked(binding,label,task_id='task A') {
  const row=base(binding.project_id,task_id,label)
  return {...row,kind:'evidence',source:'check',label,observed:'passed',observed_at:row.recorded_at,
    exit_code:0,watched:[],refs:[]}
}
function wiki(binding,body,evidence,previous) {
  const row=base(binding.project_id,evidence.task_id,body)
  const refs=[
    {relation:'proposal',dst:randomUUID(),expected_digest:'0'.repeat(64)},
    {relation:'evidence',dst:evidence.id,expected_digest:hash(encode(evidence))}
  ]
  if(previous)refs.push({relation:'supersedes',dst:previous.id,expected_digest:hash(encode(previous))})
  return {...row,kind:'wiki',type:previous?'correction':'lesson',title:body,body,
    verified:[{by:'reviewer',at:row.recorded_at}],refs,review_digest:reviewDigest(refs,body)}
}

test('wiki-only lexical hits preview cited checks without promoting them to search hits',t=>{
  const f=fixture(t)
  const failed={...checked(f.binding,'verification'),observed:'failed',exit_code:1}
  const passed=checked(f.binding,'verification')
  const decision=wiki(f.binding,'doctor verification',failed)
  decision.refs.push({relation:'evidence',dst:passed.id,expected_digest:hash(encode(passed))})
  decision.review_digest=reviewDigest(decision.refs,decision.body)
  f.seed(failed,passed,decision)
  const query={query:'doctor'}
  const result=f.fast(query)
  assert.deepEqual(result,f.strict(query))
  assert.deepEqual(result.evidence,[])
  const {linked_checks,...original}=result.wiki[0]
  assert.deepEqual(linked_checks,[failed,passed].map(({id,recorded_at,observed})=>({id,recorded_at,observed})))
  const v1=withQuery(f.binding,v=>recall(v,query,undefined,false))
  assert.deepEqual(v1.wiki,[original])
  assert.equal(f.fast({query:'verification'}).wiki[0].linked_checks,undefined)
  assert.equal(withQuery(f.binding,v=>read(v,{ids:[decision.id]})).records[0].linked_checks,undefined)
})

test('linked observations require the approved task and a verified source digest',t=>{
  const f=fixture(t)
  const other=checked(f.binding,'other','task B')
  const local=checked(f.binding,'local')
  const decision=wiki(f.binding,'doctor',local)
  decision.refs.push({relation:'evidence',dst:other.id,expected_digest:hash(encode(other))})
  decision.review_digest=reviewDigest(decision.refs,decision.body)
  const broken=wiki(f.binding,'broken',local)
  broken.refs[1].expected_digest='0'.repeat(64)
  broken.review_digest=reviewDigest(broken.refs,broken.body)
  f.seed(other,local,decision,broken)
  assert.deepEqual(f.fast({query:'doctor'}).wiki[0].linked_checks.map(c=>c.id),[local.id])
  const result=f.fast({query:'broken'})
  assert.equal(result.wiki[0].linked_checks,undefined)
  assert.equal(result.conflicts.length,1)
})

test('linked check previews leave one read slot for the wiki and omit superseded claims',t=>{
  const f=fixture(t)
  const sources=Array.from({length:5},(_,i)=>checked(f.binding,'job '+i))
  const previous=wiki(f.binding,'earlier',sources[0])
  const current=wiki(f.binding,'updated',sources[0],previous)
  for(const source of sources.slice(1)){
    current.refs.push({relation:'evidence',dst:source.id,expected_digest:hash(encode(source))})
  }
  current.review_digest=reviewDigest(current.refs,current.body)
  f.seed(...sources,previous,current)
  const hit=f.fast({query:'updated'}).wiki[0]
  assert.deepEqual(hit.source_ids,sources.map(s=>s.id))
  assert.deepEqual(hit.linked_checks.map(c=>c.id),hit.source_ids.slice(0,4))
  const old=f.fast({query:'earlier',include_superseded:true}).wiki[0]
  assert.equal(old.review,'superseded')
  assert.equal(old.linked_checks,undefined)
})

test('warm recall reads an indexed snapshot while another connection holds the write reservation',t=>{
  const f=fixture(t)
  const evidence=checked(f.binding,'캐시 검증')
  const other=checked(f.binding,'캐시 격리','task B')
  const record=wiki(f.binding,'캐시 위키',evidence)
  f.seed(evidence,other,record)
  const scoped={query:'캐시',task_id:'task A',limit:1}
  const expected=f.strict(scoped)
  assert.deepEqual(f.fast(scoped),expected)
  const db=new DatabaseSync(f.dbPath)
  try {
    db.exec('BEGIN IMMEDIATE')
    const env={...process.env,MOONSHOT_MEMORY_HOME:f.home}
    const out=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'recall'],
      {cwd:f.root,env,input:JSON.stringify(scoped),encoding:'utf8',timeout:8000})
    assert.equal(out.status,0,out.stderr+out.stdout)
    assert.deepEqual(JSON.parse(out.stdout),expected)
    db.exec('ROLLBACK')
  }finally{db.close()}
  const empty={query:'검색되지않는고유어'}
  assert.deepEqual(f.fast(empty),f.strict(empty))
  const broad={query:'캐시'}
  assert.deepEqual(f.fast(broad),f.strict(broad))
})

test('delta reconciles a completed file publication and a correction without reindexing unchanged rows',t=>{
  const f=fixture(t)
  const evidence=checked(f.binding,'기존 캐시 근거')
  const original=wiki(f.binding,'캐시 이전 위키',evidence)
  f.seed(evidence,original)
  const q={query:'캐시'}
  assert.deepEqual(f.fast(q),f.strict(q))
  const db=new DatabaseSync(f.dbPath)
  try {
    // A full scan that rebuilds the FTS index would clear this unaffected row.
    db.exec("CREATE TRIGGER retain_evidence BEFORE DELETE ON docs WHEN OLD.id='"+evidence.id+"' BEGIN SELECT RAISE(ABORT,'unaffected record was rebuilt'); END")
    const newEvidence=checked(f.binding,'신규 캐시 근거')
    const correction=wiki(f.binding,'캐시 최신 위키',newEvidence,original)
    const ep=join(f.source,'evidence',newEvidence.id+'.json')
    const wp=join(f.source,'wiki',correction.id+'.md')
    // The files are already published, but their writer did not update SQLite.
    writeFileSync(ep,encode(newEvidence))
    writeFileSync(wp,encode(correction))
    const after=f.fast(q)
    assert.deepEqual(after.wiki.map(x=>x.id),[correction.id])
    assert.ok(after.evidence.some(x=>x.id===newEvidence.id))
    assert.deepEqual(after.missing_source_ids,[])
    assert.equal(f.fast({...q,include_superseded:true}).wiki.find(x=>x.id===original.id).review,'superseded')
    assert.deepEqual(f.fast(q),f.strict(q))
    rmSync(wp)
    rmSync(ep)
    const restored=f.fast(q)
    assert.deepEqual(restored.wiki.map(x=>x.id),[original.id])
    assert.ok(!restored.evidence.some(x=>x.id===newEvidence.id))
    assert.deepEqual(restored,f.strict(q))
  }finally{db.close()}
})

test('upgrading format 2 applies pending publications and rolls back with the query',t=>{
  const f=fixture(t)
  const first={...checked(f.binding,'build'),observed:'failed',exit_code:1,
    recorded_at:'2025-01-01T00:00:00.000Z'}
  const next={...checked(f.binding,'build'),recorded_at:'2025-01-02T00:00:00.000Z'}
  f.seed(first)
  const db=new DatabaseSync(f.dbPath)
  try {
    db.exec('DROP INDEX check_history; ALTER TABLE docs DROP COLUMN check_label_hash; UPDATE search_format SET version=2')
    writeFileSync(join(f.source,'evidence',next.id+'.json'),encode(next))
    assert.throws(()=>withQuery(f.binding,v=>{
      assert.equal(recall(v,{query:'실패'}).evidence[0].later_same_label.id,next.id)
      throw new Error('abort query')
    }),/abort query/)
    assert.equal(db.prepare('SELECT version FROM search_format').get().version,2)
    assert.equal(db.prepare('SELECT count(*) n FROM docs').get().n,1)
    assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('docs') WHERE name='check_label_hash'").get(),undefined)
    const got=f.fast({query:'실패'})
    assert.equal(got.evidence[0].later_same_label.id,next.id)
    assert.deepEqual(got,f.strict({query:'실패'}))
  }finally{db.close()}
})

test('source digest checks still reject stale cache hits, including a misleading metadata signature',t=>{
  const f=fixture(t)
  const e=checked(f.binding,'hello original')
  const w=wiki(f.binding,'hello lesson',e)
  f.seed(e,w)
  const q={query:'hello'}
  const file=join(f.source,'evidence',e.id+'.json')
  const bytes=readFileSync(file,'utf8')
  const when=new Date('2025-06-01T00:00:00Z')
  utimesSync(file,when,when)
  const baseline=f.fast(q)
  const before=statSync(file)
  writeFileSync(file,bytes.replaceAll('original','modified'))
  utimesSync(file,when,when)
  const after=statSync(file)
  assert.equal(after.size,before.size)
  assert.equal(after.mtimeMs,before.mtimeMs)
  const db=new DatabaseSync(f.dbPath)
  try {
    // Simulate an already trusted timestamp. Candidate/source verification must
    // still check the content rather than returning stale indexed evidence.
    db.prepare('UPDATE source_dirs SET mark=? WHERE folder=?').run(directoryMark(f.source,'evidence'),'evidence')
    const changed=f.fast(q)
    assert.deepEqual(changed.evidence,[])
    assert.deepEqual(changed.missing_source_ids,[e.id])
    assert.equal(changed.wiki[0].comparison,'unknown')
    assert.equal(db.prepare('SELECT digest FROM docs WHERE id=?').get(e.id).digest,hash(bytes))
    assert.match(readFileSync(file,'utf8'),/modified/)
    assert.deepEqual(changed,f.strict(q))
    writeFileSync(file,bytes)
    assert.deepEqual(f.fast(q),baseline)
  }finally{db.close()}
})

test('a foreign project record never enters the index through the delta path',t=>{
  const f=fixture(t)
  const own=checked(f.binding,'project-owned record')
  const foreign=checked({project_id:randomUUID()},'project-private incident')
  f.seed(own)
  f.fast({query:'project'})
  writeFileSync(join(f.source,'evidence',foreign.id+'.json'),encode(foreign))
  const result=f.fast({query:'project'})
  assert.deepEqual(result.evidence.map(x=>x.id),[own.id])
  assert.deepEqual(result,f.strict({query:'project'}))
})

test('missing and incomplete derived indexes recover on first recall without a manual rebuild',t=>{
  const f=fixture(t)
  const e=checked(f.binding,'복구 검증')
  const w=wiki(f.binding,'복구 위키',e)
  f.seed(e,w)
  const q={query:'복구'}
  const ready=f.fast(q)
  const damaged=new DatabaseSync(f.dbPath)
  try { damaged.prepare('DELETE FROM search WHERE rowid=(SELECT rid FROM docs WHERE id=?)').run(e.id) }
  finally { damaged.close() }
  assert.deepEqual(f.fast(q),ready)
  rmSync(f.dbPath)
  assert.deepEqual(f.fast(q),ready)
})

test('a format 2 index with equal counts but a missing search row is rebuilt from source',t=>{
  const f=fixture(t)
  const e=checked(f.binding,'업그레이드 검사')
  f.seed(e)
  const db=new DatabaseSync(f.dbPath)
  try {
    db.exec(`UPDATE search_format SET version=2;
      UPDATE search SET rowid=rowid+1000`)
    const result=f.fast({query:'업그레이드'})
    assert.deepEqual(result.evidence.map(r=>r.id),[e.id])
    assert.equal(db.prepare('SELECT version FROM search_format').get().version,3)
    assert.equal(db.prepare('SELECT count(*) n FROM docs JOIN search ON docs.rid=search.rowid').get().n,1)
  }finally{db.close()}
})

test('normal writes leave all three queries read-only without directory enumeration',t=>{
  const f=fixture(t)
  const query={query:'lookup'}
  f.fast(query)
  function indexed(action) {
    const phases=[]
    const trace={measure(name,run){phases.push(name);return run()}}
    const listing=t.mock.method(fs,'readdirSync')
    syncBuiltinESMExports()
    try {
      const result=withQuery(f.binding,action,trace)
      assert.equal(listing.mock.callCount(),0)
      assert.ok(!phases.includes('commit'))
      return result
    } finally {
      listing.mock.restore()
      syncBuiltinESMExports()
    }
  }
  const {evidence_id:id}=check(f.binding,'T',[],[process.execPath,'-v'],undefined,'lookup')
  assert.equal(indexed(p=>recall(p,query)).evidence[0].id,id)
  const {handoff_id:head}=withProject(f.binding,p=>handoff(p,{task_id:'T',request_id:'h',
    progress:'progress',next_action:'continue',evidence_ids:[id]}))
  assert.equal(indexed(p=>resume(p,{task_id:'T'})).checks[0].id,id)
  const {proposal_id:note}=withProject(f.binding,p=>propose(p,{task_id:'T',request_id:'p',
    kind:'decision',basis:'observed',claim:'lookup decision',topics:['topicmatch'],evidence_ids:[id]}))
  assert.equal(indexed(p=>recall(p,query)).wiki.length,0)
  const {wiki_id:wiki}=withProject(f.binding,p=>approve(p,note,review(p,note).digest))
  assert.equal(indexed(p=>recall(p,query)).wiki[0].id,wiki)
  assert.equal(indexed(p=>read(p,{ids:[wiki]})).records[0].id,wiki)
  assert.equal(indexed(p=>recall(p,{query:'topicmatch'})).evidence[0].id,id)
  withProject(f.binding,p=>close(p,'T',head))
  assert.equal(indexed(p=>resume(p,{})).status,'none')
  withProject(f.binding,p=>p.deleteRecord(wiki,p.deleteRecord(wiki).digest))
  assert.equal(indexed(p=>recall(p,query)).wiki.length,0)
  assert.deepEqual(indexed(p=>read(p,{ids:[wiki]})).unavailable_ids,[wiki])
})

test('read window stays bounded and ordered for equal timestamps and unrelated sessions',t=>{
  const f=fixture(t)
  const events=Array.from({length:7},(_,i)=>({...checked(f.binding,'item '+i),session_id:'S',
    recorded_at:'2026-01-01T00:00:00.000Z'})).sort((a,b)=>a.id.localeCompare(b.id))
  f.seed(...events,{...events[3],id:randomUUID(),session_id:'other'})
  const result=withQuery(f.binding,p=>read(p,{ids:[events[3].id],window:2}))
  assert.deepEqual(result.records.map(r=>r.id),[3,1,2,4,5].map(i=>events[i].id))
})

test('v1-only home keeps approved results and source bytes through recall, write and reindex',t=>{
  const f=fixture(t)
  const evidence=checked(f.binding,'기존 검사')
  const approved=wiki(f.binding,'기존 위키',evidence)
  f.seed(evidence,approved)
  const path=join(f.source,'wiki',approved.id+'.md')
  const bytes=readFileSync(path)
  const query={query:'기존'}
  const expected=f.fast(query)
  assert.equal(expected.wiki[0].id,approved.id)
  const db=new DatabaseSync(f.dbPath)
  try {
    db.exec(`DROP TABLE session_refs; DROP TABLE episodes;
      DROP TABLE session_events; DROP TABLE session_segments`)
    assert.deepEqual(f.fast(query),expected)
    f.seed(checked(f.binding,'추가 검사'))
    withProject(f.binding,p=>assert.deepEqual(p.diagnostics,[]),true)
    assert.deepEqual(f.fast(query),expected)
    assert.deepEqual(readFileSync(path),bytes)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='session_events'").get(),undefined)
  } finally {db.close()}
})

test('upgrade from the file catalogue and recover a rolled-back writer after publication',t=>{
  const f=fixture(t)
  const old=checked(f.binding,'upgrade original')
  const fresh=checked(f.binding,'upgrade pending')
  f.seed(old)
  const db=new DatabaseSync(f.dbPath)
  try {
    db.exec(`DROP TABLE source_dirs;
      CREATE TABLE recall_files_v1(path TEXT PRIMARY KEY,stamp TEXT NOT NULL) STRICT, WITHOUT ROWID`)
    assert.equal(f.fast({query:'upgrade'}).evidence[0].id,old.id)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM source_dirs').get().n,6)
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='recall_files_v1'").get(),undefined)
    db.exec("CREATE TRIGGER pause_index BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT,'stop'); END")
    assert.throws(()=>f.seed(fresh),{code:'INDEX_PENDING'})
    db.exec('DROP TRIGGER pause_index')
    assert.equal(f.fast({query:'pending'}).evidence[0].id,fresh.id)
    assert.deepEqual(f.fast({query:'upgrade'}),f.strict({query:'upgrade'}))
  } finally {db.close()}
})

test('task events survive restart, isolate neighbors and project, and propagate only reviewed topics',async t=>{
  const {reviewTask}=await import('../dist/domain/knowledge.js')
  const {prepare,shared}=await import('../dist/adapters/git/packet.js')
  const f=fixture(t)
  const write=fn=>withProject(f.binding,fn)
  const get=(id,window=0)=>withQuery(f.binding,p=>read(p,{ids:[id],window}))
  const event=(host,event_id,session_id='s1')=>({host,event_id,session_id})
  const origin={event:event('codex','check'),topics:['독립검색']}
  const counter=join(f.root,'runs')
  const command=[process.execPath,'-e',"require('fs').appendFileSync(process.argv[1],'1')",counter]
  const run=()=>check(f.binding,'T',[],command,undefined,'test',origin)
  const first=run()
  assert.deepEqual(run(),first)
  assert.equal(readFileSync(counter,'utf8'),'1')
  assert.throws(()=>check(f.binding,'T',[],command,undefined,'other',origin),/CONFLICT/)
  const e=first.evidence_id
  assert.equal(f.fast({query:'독립검색'}).evidence[0].id,e)
  const h={request_id:'h',task_id:'T',progress:'중단',failed_attempts:['실패'],next_action:'재개',
    evidence_ids:[e],event:event('codex','pause'),topics:['재연결']}
  const saved=write(p=>handoff(p,h))
  assert.equal(f.fast({query:'재연결'}).evidence[0].id,e)
  assert.throws(()=>write(p=>handoff(p,{...h,request_id:'other'})),/CONFLICT/)
  assert.throws(()=>write(p=>handoff(p,{...h,topics:['변경']})),/CONFLICT/)
  write(p=>handoff(p,{...h,task_id:'T2',event:event('codex','parallel'),request_id:'parallel',evidence_ids:[]}))
  assert.equal(withQuery(f.binding,p=>resume(p,{})).status,'choose_task')
  const next=write(p=>handoff(p,{...h,previous_id:saved.handoff_id,request_id:'next',
    event:event('claude','pause','s2'),progress:'재개'}))
  assert.equal(withQuery(f.binding,p=>resume(p,{task_id:'T'})).handoffs[0].id,next.handoff_id)
  const decision={request_id:'d',task_id:'T',kind:'decision',basis:'user_statement',claim:'기본값 유지',
    event:event('agy','user','s2'),topics:['정책검색'],evidence_ids:[e]}
  const {proposal_id:id}=write(p=>propose(p,decision))
  assert.deepEqual(get(id).unavailable_ids,[id])
  assert.deepEqual(get(e,2).records.map(r=>r.id),[e,saved.handoff_id])
  assert.deepEqual(write(p=>reviewTask(p,'T')).pending,[id])
  assert.deepEqual(f.fast({query:'정책검색'}).evidence,[])
  assert.deepEqual(f.fast({query:'정책검색'}).wiki,[])
  const draft=write(p=>review(p,id))
  assert.deepEqual(draft.event,decision.event)
  const {wiki_id:w}=write(p=>approve(p,id,draft.digest))
  assert.equal(get(w).records[0].origin.basis,'user_statement')
  assert.equal(f.fast({query:'정책검색'}).evidence[0].id,e)
  assert.equal(f.fast({query:'정책검색'}).wiki[0].id,w)
  assert.deepEqual(f.fast({query:'정책검색',task_id:'T2'}).wiki,[])
  const correction={...decision,request_id:'c',kind:'correction',target_id:w,basis:'observed',
    event:event('qwen','correct','s3'),topics:['새정책'],claim:'기본값 변경'}
  const c=write(p=>propose(p,correction)).proposal_id
  assert.equal(f.fast({query:'정책검색'}).wiki[0].id,w)
  write(p=>approve(p,c,review(p,c).digest))
  withProject(f.binding,p=>assert.deepEqual(p.diagnostics,[]),true)
  assert.equal(write(p=>propose(p,decision)).proposal_id,id)
  assert.deepEqual(write(p=>handoff(p,h)),saved)
  assert.deepEqual(write(p=>reviewTask(p,'T')).pending,[])
  assert.deepEqual(f.fast({query:'정책검색'}).evidence,[])
  assert.equal(f.fast({query:'새정책'}).evidence[0].id,e)
  const {records}=write(p=>prepare(p,[e,saved.handoff_id,w]))
  for (const r of records) {
    for (const key of ['topics','event','basis','command_digest']) assert.equal(key in r,false)
    assert.throws(()=>shared({...r,event:decision.event}),/INVALID_PACKET/)
  }
  const second=join(f.root,'another')
  mkdirSync(second)
  const other=bind(second)
  assert.deepEqual(withQuery(other,p=>recall(p,{query:'새정책'})).wiki,[])
  assert.throws(()=>withProject(other,p=>propose(p,decision)),/INVALID_REFERENCE/)
})

test('normal recall, read and resume perform zero L0/L2 reads and zero directory enumerations when episodes exist',async t=>{
  const {storeSession}=await import('../dist/store/sessions.js')
  const {derive}=await import('../dist/store/episodes.js')
  const f=fixture(t)
  const {evidence_id:e1}=check(f.binding,'T-ep',[],[process.execPath,'-e','process.exit(1)'],undefined,'격리검사 실패')
  const {evidence_id:e2}=check(f.binding,'T-ep',[],[process.execPath,'-e','process.exit(0)'],undefined,'격리검사 통과')
  const {handoff_id:h1}=withProject(f.binding,p=>handoff(p,{task_id:'T-ep',request_id:'h-ep',
    progress:'진행 중',next_action:'다음 검증',evidence_ids:[e1,e2]}))
  const w1=withProject(f.binding,p=>{
    const {proposal_id}=propose(p,{task_id:'T-ep',request_id:'p-ep',kind:'lesson',basis:'observed',
      claim:'격리검사 위키 요약',evidence_ids:[e1,e2]})
    return approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
  })
  const sk=storeSession(f.binding,{
    project_id:f.binding.project_id,session_id:'ep-session',host:'codex',start:0,
    cursor:{format:'jsonl',position:100,fingerprint:hash('ep')},
    events:[{project_id:f.binding.project_id,role:'user',observed_at:'2026-12-13T01:00:00Z',
      visibility:'public',body:'L0_BODY_NEVER_READ_BY_RECALL'}]
  }).session_key
  const input={ranges:[{session_key:sk,first_seq:0,last_seq:0}],evidence_ids:[e1,e2]}
  assert.equal(derive(f.binding,'T-ep',input,derive(f.binding,'T-ep',input).digest).processed,1)

  // Warm query path must not enumerate any directory or read sessions/, episodes/, session-links/, collection/.
  const origReaddir=fs.readdirSync
  const origOpendir=fs.opendirSync
  const origReadFile=fs.readFileSync
  const origOpen=fs.openSync
  let enumerations=0
  const forbiddenReads=[]
  const checkPath=p=>{
    const s=String(p).replaceAll('\\','/')
    if (/\/projects\/[^/]+\/(sessions|episodes|session-links|collection)\//.test(s)) forbiddenReads.push(s)
  }
  fs.readdirSync=(...a)=>{enumerations++;return origReaddir(...a)}
  fs.opendirSync=(...a)=>{enumerations++;return origOpendir(...a)}
  fs.readFileSync=(p,...a)=>{checkPath(p);return origReadFile(p,...a)}
  fs.openSync=(p,...a)=>{checkPath(p);return origOpen(p,...a)}
  syncBuiltinESMExports()
  try {
    const phases=[]
    const trace={measure(name,run){phases.push(name);return run()}}
    const recalled=withQuery(f.binding,p=>recall(p,{query:'격리검사'}),trace)
    assert.deepEqual(recalled.wiki.map(w=>w.id),[w1])
    assert.deepEqual(recalled.evidence.map(e=>e.id).sort(),[e1,e2].sort())
    const detailed=withQuery(f.binding,p=>read(p,{ids:[w1,e1,e2]}),trace)
    assert.equal(detailed.records.length,3)
    const resumed=withQuery(f.binding,p=>resume(p,{}),trace)
    assert.equal(resumed.status,'ready')
    assert.equal(resumed.handoffs[0].id,h1)
    assert.ok(!phases.includes('commit'))
    assert.ok(!JSON.stringify({recalled,detailed,resumed}).includes('L0_BODY_NEVER_READ_BY_RECALL'))
  } finally {
    fs.readdirSync=origReaddir
    fs.opendirSync=origOpendir
    fs.readFileSync=origReadFile
    fs.openSync=origOpen
    syncBuiltinESMExports()
  }
  assert.equal(enumerations,0)
  assert.deepEqual(forbiddenReads,[])
})

test('bulk status and rule reads preserve order, verify linked bytes and recover after drift',async t=>{
  const f=fixture(t)
  const pairs=Array.from({length:19},(_,i)=>{
    const check=checked(f.binding,'bulk '+i)
    return [check,wiki(f.binding,'lesson '+i,check)]
  })
  f.seed(...pairs.flat())
  const list=p=>[...p.entries.keys()]
  const snapshot=await withSnapshot(f.binding,list)
  assert.equal(snapshot.index_state,'ready')
  assert.deepEqual(snapshot,withReadOnlyProject(f.binding,list))
  const rules=()=>withBatchQuery(f.binding,prepareRules,ruleBlock)
  assert.deepEqual(await rules(),withQuery(f.binding,ruleBlock))
  const [source]=pairs[17]
  const path=join(f.source,'evidence',source.id+'.json')
  const bytes=readFileSync(path,'utf8')
  writeFileSync(path,bytes.replaceAll('bulk 17','fake 17'))
  assert.equal((await withSnapshot(f.binding,list)).index_state,'stale')
  const block=await rules()
  assert.doesNotMatch(block.body,/lesson 17 \(check passed/)
  assert.match(block.body,/lesson 18 \(check passed/)
  writeFileSync(path,bytes)
  assert.match((await rules()).body,/lesson 17 \(check passed/)
})

test('read transaction keeps its snapshot during a WAL publication and sees the next commit on reopen',t=>{
  const f=fixture(t)
  const first=checked(f.binding,'before'), next=checked(f.binding,'after')
  f.seed(first)
  withQuery(f.binding,p=>{
    assert.equal(p.lookup(first.id).record.id,first.id)
    f.seed(next)
    assert.equal(p.lookup(next.id),undefined)
  })
  assert.equal(f.fast({query:'after'}).evidence[0].id,next.id)
})

test('checkpoint reads one state per transaction and still rejects a changed count',async t=>{
  const {storeSession,checkpoint}=await import('../dist/store/sessions.js')
  const f=fixture(t)
  const {session_key}=storeSession(f.binding,{
    project_id:f.binding.project_id,session_id:'single',host:'codex',start:0,
    cursor:{format:'jsonl',position:100,fingerprint:hash('single')},
    events:[{project_id:f.binding.project_id,role:'user',observed_at:'2026-12-13T01:00:00Z',
      visibility:'public',body:'checkpoint'}]
  })
  const path=join(f.source,'collection',session_key+'.json')
  const original=fs.readFileSync
  let reads=0
  try {
    fs.readFileSync=(file,...args)=>{
      if (file===path) reads++
      return original(file,...args)
    }
    syncBuiltinESMExports()
    assert.equal(checkpoint(f.binding,session_key).count,1)
    assert.equal(reads,1)
    writeFileSync(path,JSON.stringify({...JSON.parse(original(path)),count:2}))
    assert.throws(()=>checkpoint(f.binding,session_key),{code:'RECOVERY_REQUIRED',exit:4})
    assert.equal(reads,2)
  } finally {
    fs.readFileSync=original
    syncBuiltinESMExports()
  }
})
