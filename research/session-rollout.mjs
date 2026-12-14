// Opt-in P6 & Stage 8 rehearsal.
// --isolated-v1: reads only v1 records from registered projects into an isolated temp home.
// --reconcile-isolated: self-contained 6-project x 10-source reconciliation & backup/restore rehearsal
//   in an isolated temp home. Never reads or mutates live ~/.moonshot-memory or real host configs.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {
  appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,statSync,writeFileSync
} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {zstdCompressSync} from 'node:zlib'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {profiles} from '../dist/cli/history-profiles.js'
import {history} from '../dist/cli/history.js'
import {bind,forServer,home} from '../dist/store/bindings.js'
import {folders,stamp} from '../dist/store/recall-catalog.js'
import {verifySource,withProject} from '../dist/store/project.js'
import {deleteSession,sessionStatus,showSession,storeSession} from '../dist/store/sessions.js'
import {rebuildSessions,transaction} from '../dist/store/session-index.js'
import {derive,episode} from '../dist/store/episodes.js'
import {
  batchSources,buildReconciliationRows,RECONCILIATION_SOURCES,ROLLOUT_PROJECTS,summarizeProjectKnowledge
} from '../dist/adapters/sessions/batch.js'
import {scanSource} from '../dist/adapters/sessions/read.js'
import {syncSource} from '../dist/adapters/sessions/sync.js'
import {check} from '../dist/domain/check.js'
import {approve,propose,review,reviewTask} from '../dist/domain/knowledge.js'
import {hash} from '../dist/domain/records.js'
import {localKey} from '../dist/domain/session.js'

const cwd=process.cwd()
const entry=resolve('dist/cli/main.js')
const names=Object.keys(profiles)
const hosts=['codex','claude','qwen']
const task='local-session-migration'
const read=path=>readFileSync(path,'utf8')
const data=(dir,b)=>join(dir,'projects',b.project_id)

function baseline(){
  // Use the fixed acceptance queries, including the two corrected P0 terms.
  const rows=[]
  let name
  for(const line of read(resolve('research/local-session-p0.md')).split('\n')){
    const [,project,query,id]=line.split('|').map(s=>s.trim())
    if(!/^[a-f0-9-]{36}$/.test(id??''))continue
    name=project||name
    rows.push({name,query,id})
  }
  assert.deepEqual([...new Set(rows.map(r=>r.name))],names)
  assert.equal(new Set(rows.map(r=>r.id)).size,13)
  return rows
}

function inventory(root,b){
  const files=[]
  for(const folder of Object.values(folders)){
    const dir=join(root,folder)
    if(!existsSync(dir))continue
    for(const file of readdirSync(dir).sort()){
      const path=folder+'/'+file
      const {digest}=verifySource(root,b.project_id,path)
      files.push({path,folder,digest})
    }
  }
  return files
}

function turn(host,root,n){
  const timestamp='2026-12-13T00:00:0'+n+'.000Z'
  const user='P6 synthetic '+n,answer='response '+n
  const rows=host==='codex'?[
    ...(n===1?[{type:'session_meta',payload:{cwd:root,id:'same-session'}}]:[]),
    {type:'event_msg',payload:{type:'task_started'}},
    {type:'event_msg',payload:{type:'user_message',message:user,id:'u'+n}},
    {type:'event_msg',payload:{type:'agent_message',message:answer,id:'a'+n}},
    {type:'event_msg',payload:{type:'task_complete'}}
  ]:[
    {type:'user',uuid:'u'+n,provenance:'real_user',message:host==='claude'?
      {role:'user',content:user}:{role:'user',parts:[{text:user}]}},
    {type:'assistant',uuid:'a'+n,message:host==='claude'?
      {role:'assistant',content:answer,stop_reason:'end_turn'}:{role:'model',parts:[{text:answer}]}}
  ].map(row=>({...row,cwd:root,sessionId:'same-session'}))
  return rows.map(row=>JSON.stringify({...row,timestamp})+'\n').join('')
}

async function increment(b,other,host){
  const source=join(b.root,host+'.jsonl')
  writeFileSync(source,turn(host,b.root,1),{flag:'wx'})
  const denied=await scanSource(other,host,source)
  assert.equal(denied.reason,'PROJECT_MISMATCH')
  const sync=async expected=>{
    const plan=await syncSource(b,host,source,{})
    assert.equal(plan.added,expected)
    const saved=await syncSource(b,host,source,{},plan.digest)
    assert.equal(saved.added,expected)
    return saved.session_key
  }
  const key=await sync(2)
  const first=showSession(b,key).events
  assert.equal(first.length,2)
  const file=join(data(home(),b),'sessions',key,first[0].segment_id+'.jsonl')
  const before=stamp(file)
  const more=turn(host,b.root,2)
  appendFileSync(source,more.slice(0,-1))
  await assert.rejects(syncSource(b,host,source,{}),/INCOMPLETE_TURN/)
  assert.deepEqual(showSession(b,key).events,first)
  appendFileSync(source,'\n')
  assert.equal(await sync(2),key)
  assert.equal(await sync(0),key)
  assert.equal(stamp(file),before)
  const events=showSession(b,key).events
  assert.deepEqual(events.slice(0,2),first)
  assert.deepEqual(events.map(e=>e.seq),[0,1,2,3])
  assert.equal(events[3].body,'response 2')
  assert.throws(()=>showSession(other,key),/INVALID_REFERENCE/)
  renameSync(source,source+'.offline')
  return {key,digest:hash(JSON.stringify(events))}
}

async function rehearse(tmp){
  const rows=baseline(),live=home()
  const registered=JSON.parse(read(join(live,'bindings.json')))
  const sources=names.map(name=>{
    const group=registered.filter(b=>basename(b.root)===name)
    assert.equal(group.length,1)
    const b=forServer(group[0].binding_id,group[0].root)
    const root=data(live,b)
    const files=inventory(root,b)
    const matches=rows.filter(r=>r.name===name)
    const evidence=new Set()
    for(const {id} of matches){
      const {record}=verifySource(root,b.project_id,'wiki/'+id+'.md')
      for(const ref of record.refs)if(ref.relation==='evidence')evidence.add(ref.dst)
    }
    return {name,b,root,files,matches,evidence}
  })
  assert.equal(new Set(sources.map(s=>s.b.project_id)).size,6)
  process.env.MOONSHOT_MEMORY_HOME=join(tmp,'memory')
  delete process.env.MOONSHOT_MEMORY_SHARE
  const bindings=sources.map(({name,b,files,root})=>{
    const path=join(tmp,name)
    mkdirSync(path)
    const git=(...args)=>execFileSync('git',args,{cwd:path,encoding:'utf8',stdio:['ignore','pipe','pipe']})
    git('init','-q')
    assert.equal(git('remote').trim(),'')
    const local=bind(path,b.project_id)
    const dest=data(home(),local)
    for(const {path,folder,digest} of files){
      // Decoding and re-encoding v1 can reorder keys and invalidate reference hashes.
      const bytes=readFileSync(join(root,path))
      assert.equal(hash(bytes),digest)
      mkdirSync(join(dest,folder),{recursive:true})
      writeFileSync(join(dest,path),bytes,{flag:'wx'})
    }
    withProject(local,p=>assert.equal(p.diagnostics.length,0),true)
    return local
  })
  const keys=new Set()
  for(const [i,b] of bindings.entries()){
    const {name,matches,files}=sources[i]
    process.chdir(b.root)
    const client=new Client({name:'p6-isolated',version:'1'})
    try{
      await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve',b.binding_id],
        cwd:b.root,stderr:'pipe',env:{MOONSHOT_MEMORY_HOME:home()}}))
      const search=async()=>{
        const results=[]
        for(const {query,id} of matches){
          const r=await client.callTool({name:'memory_recall',arguments:{query}})
          assert.ok(!r.isError && r.structuredContent.coverage==='both_searched')
          assert.ok(r.structuredContent.wiki.some(w=>w.id===id&&w.review==='approved'))
          assert.equal(r.structuredContent.conflicts.length+r.structuredContent.missing_source_ids.length,0)
          results.push(hash(JSON.stringify(r.structuredContent)))
        }
        return results
      }
      const before=await search()
      const saved=[]
      for(const host of hosts)saved.push(await increment(b,bindings[(i+1)%bindings.length],host))
      const sessions=sessionStatus(b).sessions
      assert.equal(sessions.length,3)
      assert.ok(sessions.every(s=>s.events===4&&s.segments===2))
      assert.deepEqual(await search(),before)
      assert.deepEqual(transaction(b,true,rebuildSessions),{sessions:3,events:12})
      for(const {key,digest} of saved){
        keys.add(key)
        assert.equal(hash(JSON.stringify(showSession(b,key).events)),digest)
      }
      assert.deepEqual(await search(),before)
      const foreign=rows.filter(r=>r.name!==name).map(r=>r.id)
      assert.equal(history(b,'isolate',{ids:foreign.join(',')}).unavailable_ids.length,foreign.length)
      const references=sources[(i+1)%sources.length].evidence
      assert.ok(references.size)
      assert.equal(history(b,'isolate',{ids:[...references].join(',')}).unavailable_ids.length,references.size)
      const pending=withProject(b,p=>reviewTask(p,task).pending.length)
      assert.deepEqual(inventory(data(home(),b),b),files)
      console.log(JSON.stringify({name,records:files.length,wiki:matches.length,isolated:foreign.length,foreign_evidence:references.size,
        synthetic_sessions:sessions.length,initial:6,increment:6,replay_added:0,pending}))
    }finally{await client.close()}
  }
  assert.equal(keys.size,18)
  for(const {root,b,files} of sources)assert.deepEqual(inventory(root,b),files)
}

// --- Stage 8: Self-contained 6-project x 10-source reconciliation & isolated restore rehearsal ---

const DOMAIN_PRIVACY_FIXTURES={
  'moonshot-memory':{
    held:['api_key=SYNTHETIC_MEM_SECRET_TOKEN'],
    masked:['연락처 mem-check@example.invalid 확인'],
    forbidden:['SYNTHETIC_MEM_SECRET_TOKEN','mem-check@example.invalid'],
    extraUnsupportedFile:null
  },
  'moonshot-relay':{
    held:['secret=SYNTHETIC_RELAY_SECRET_KEY'],
    masked:['로컬 경로 C:\\Users\\synthetic-owner\\relay-run.log 확인'],
    forbidden:['SYNTHETIC_RELAY_SECRET_KEY','synthetic-owner','relay-run.log'],
    extraUnsupportedFile:null
  },
  'moon-blog':{
    held:[
      '미공개 원고 초안 SYNTHETIC_BLOG_DRAFT_BODY',
      '영수증 원문 SYNTHETIC_BLOG_RECEIPT_DATA',
      '분석 계정 SYNTHETIC_BLOG_ANALYTICS_ID'
    ],
    masked:['담당자 연락처 010-1234-5678 확인'],
    forbidden:['SYNTHETIC_BLOG_DRAFT_BODY','SYNTHETIC_BLOG_RECEIPT_DATA','SYNTHETIC_BLOG_ANALYTICS_ID','010-1234-5678'],
    extraUnsupportedFile:null
  },
  'ontology-knowledge-platform':{
    held:[
      '위키 본문 원문 SYNTHETIC_ONTOLOGY_WIKI_BODY',
      'api_key=SYNTHETIC_ONTOLOGY_DB_SECRET'
    ],
    masked:['관리자 메일 onto-admin@example.invalid 확인'],
    forbidden:['SYNTHETIC_ONTOLOGY_WIKI_BODY','SYNTHETIC_ONTOLOGY_DB_SECRET','onto-admin@example.invalid'],
    extraUnsupportedFile:{name:'ontology-graph.db',content:'SYNTHETIC_ONTOLOGY_DB_DUMP'}
  },
  '공인중개사 시험준비':{
    held:[
      '시험 문항 1번 SYNTHETIC_EXAM_QUESTION_TEXT',
      '학습 기록 SYNTHETIC_EXAM_STUDY_LOG'
    ],
    masked:['수험생 연락처 010-9876-5432 확인'],
    forbidden:['SYNTHETIC_EXAM_QUESTION_TEXT','SYNTHETIC_EXAM_STUDY_LOG','010-9876-5432'],
    extraUnsupportedFile:null
  },
  'ai-reunion-saju':{
    held:[
      '개인정보 주민등록 900101-1234567 SYNTHETIC_SAJU_PII',
      '상담 원문 SYNTHETIC_SAJU_CONSULTATION',
      '결제 내역 SYNTHETIC_SAJU_PAYMENT_INFO',
      '리포트 원문 SYNTHETIC_SAJU_REPORT_BODY'
    ],
    masked:['고객 이메일 saju-client@example.invalid 확인'],
    forbidden:[
      '900101-1234567','SYNTHETIC_SAJU_PII','SYNTHETIC_SAJU_CONSULTATION',
      'SYNTHETIC_SAJU_PAYMENT_INFO','SYNTHETIC_SAJU_REPORT_BODY','saju-client@example.invalid'
    ],
    extraUnsupportedFile:null
  }
}

const RAW_TOOL_MARKER='SYNTHETIC_RAW_TOOL_IO_MARKER'
const jsonl=rows=>rows.map((r,idx)=>JSON.stringify({
  timestamp:`2026-12-13T01:${String(Math.floor(idx/60)).padStart(2,'0')}:${String(idx%60).padStart(2,'0')}.000Z`,
  ...r
})+'\n').join('')

function codexSession(cwdPath,sessionId,turns){
  const rows=[{type:'session_meta',payload:{id:sessionId,cwd:cwdPath,runtime_workspace_roots:[cwdPath]}}]
  for(const t of turns){
    rows.push({type:'event_msg',payload:{type:'task_started'}})
    if(t.user!==undefined){
      rows.push({type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:t.uid,content:[{type:'text',text:t.user}]}}})
    }
    if(t.tool){
      rows.push({type:'response_item',payload:{type:'function_call',name:t.tool,arguments:RAW_TOOL_MARKER,call_id:t.callId}})
      rows.push({type:'response_item',payload:{type:'function_call_output',call_id:t.callId,output:RAW_TOOL_MARKER,status:'completed'}})
    }
    if(t.assistant!==undefined){
      rows.push({type:'event_msg',payload:{type:'item_completed',item:{type:'AgentMessage',id:t.aid,content:[{type:'Text',text:t.assistant}]}}})
    }
    rows.push({type:'event_msg',payload:{type:'task_complete'}})
  }
  return jsonl(rows)
}

function hashFilesInDir(dir){
  const out={}
  for(const rel of readdirSync(dir,{recursive:true}).map(String).sort()){
    const full=join(dir,rel)
    if(statSync(full).isFile()) out[rel]=hash(readFileSync(full))
  }
  return out
}

function assertNoForbiddenLeaks(projectDir,forbiddenTerms){
  for(const rel of readdirSync(projectDir,{recursive:true}).map(String)){
    const full=join(projectDir,rel)
    if(!statSync(full).isFile()) continue
    const bytes=readFileSync(full)
    for(const term of forbiddenTerms){
      assert.ok(!bytes.includes(term),`forbidden term leaked in ${rel}`)
    }
  }
}

export async function runIsolatedReconciliation(){
  assert.ok(existsSync(entry),'Build dist/cli/main.js before running reconciliation')
  assert.deepEqual(names,[...ROLLOUT_PROJECTS])
  const tmp=mkdtempSync(join(tmpdir(),'moonmem-reconcile-'))
  const prevHome=process.env.MOONSHOT_MEMORY_HOME
  const prevShare=process.env.MOONSHOT_MEMORY_SHARE
  const prevBinding=process.env.MOONSHOT_MEMORY_BINDING
  const prevCwd=process.cwd()
  try{
    const homeSource=join(tmp,'home-source')
    const homeRehearsal=join(tmp,'home-rehearsal')
    const reposRoot=join(tmp,'repos')
    const sourcesRoot=join(tmp,'sources')
    mkdirSync(reposRoot,{recursive:true})
    mkdirSync(sourcesRoot,{recursive:true})

    process.env.MOONSHOT_MEMORY_HOME=homeSource
    delete process.env.MOONSHOT_MEMORY_SHARE
    delete process.env.MOONSHOT_MEMORY_BINDING

    // 1. Seed isolated source home with 6 projects & 13 approved v1 baseline wikis + L1 checks.
    const seeded=[]
    for(const [index,name] of ROLLOUT_PROJECTS.entries()){
      const repoPath=join(reposRoot,name)
      mkdirSync(repoPath,{recursive:true})
      const git=(...args)=>execFileSync('git',args,{cwd:repoPath,encoding:'utf8',stdio:['ignore','pipe','pipe']})
      git('init','-q')
      assert.equal(git('remote').trim(),'')
      const binding=bind(repoPath)
      const profile=profiles[name]
      const wikis=[]
      const checks=[]
      for(const [ci,cand] of profile.candidates.entries()){
        const ev=check(binding,cand.task,[],[process.execPath,'-e','process.exit(0)'],undefined,cand.topic,{topics:[cand.topic]})
        checks.push({task:cand.task,topic:cand.topic,id:ev.evidence_id})
        const wikiId=withProject(binding,p=>{
          const {proposal_id}=propose(p,{
            task_id:cand.task,request_id:`baseline-${index}-${ci}`,kind:'decision',basis:'user_statement',
            claim:cand.decision,evidence_ids:[ev.evidence_id],topics:[cand.topic]
          })
          return approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
        })
        wikis.push({task:cand.task,query:cand.topic,id:wikiId})
      }
      const rootDir=data(homeSource,binding)
      const v1Files=inventory(rootDir,binding)
      const baselineKnowledge=summarizeProjectKnowledge(binding)
      assert.equal(baselineKnowledge.approved,profile.candidates.length)
      assert.equal(baselineKnowledge.pending,0)
      assert.equal(baselineKnowledge.episodes,0)
      seeded.push({index,name,repoPath,sourceBinding:binding,sourceRoot:rootDir,v1Files,wikis,checks,baselineKnowledge})
    }
    assert.equal(new Set(seeded.map(s=>s.sourceBinding.project_id)).size,6)
    assert.equal(seeded.reduce((n,s)=>n+s.wikis.length,0),13)

    // 2. Byte-exact backup copy into isolated rehearsal home (never mutating homeSource or live home).
    process.env.MOONSHOT_MEMORY_HOME=homeRehearsal
    const rehearsalBindings=seeded.map(s=>{
      const local=bind(s.repoPath,s.sourceBinding.project_id)
      const dest=data(homeRehearsal,local)
      for(const {path,folder,digest} of s.v1Files){
        const bytes=readFileSync(join(s.sourceRoot,path))
        assert.equal(hash(bytes),digest)
        mkdirSync(join(dest,folder),{recursive:true})
        writeFileSync(join(dest,path),bytes,{flag:'wx'})
      }
      withProject(local,p=>assert.equal(p.diagnostics.length,0),true)
      return local
    })

    const allSessionKeys=new Set()
    const projectReports=[]
    const grandSources=Object.fromEntries(RECONCILIATION_SOURCES.map(s=>[s,{
      files:0,unidentified_files:0,unique_sessions:0,existing:0,new:0,partial:0,held:0,excluded:0,
      new_events:0,body_held:0,masked:0,rerun_new:0,reasons:new Set()
    }]))
    const grandKnowledge={episodes:0,candidates:0,approved:0,pending:0,corrections:0}
    let totalForeignWikisBlocked=0,totalForeignWikisChecked=0
    let totalForeignEvidenceBlocked=0,totalForeignEvidenceChecked=0

    // 3. Rehearse each of the 6 projects in exact ROLLOUT_PROJECTS order.
    for(const [i,item] of seeded.entries()){
      const b=rehearsalBindings[i]
      const other=rehearsalBindings[(i+1)%rehearsalBindings.length]
      const privacy=DOMAIN_PRIVACY_FIXTURES[item.name]
      const firstCand=profiles[item.name].candidates[0]
      const firstCheck=item.checks[0]
      process.chdir(b.root)

      // Baseline stdio recall before session migration.
      const runRecallCheck=async()=>{
        const client=new Client({name:`reconcile-${i}`,version:'1'})
        try{
          await client.connect(new StdioClientTransport({
            command:process.execPath,args:[entry,'serve',b.binding_id],cwd:b.root,stderr:'pipe',
            env:{MOONSHOT_MEMORY_HOME:homeRehearsal}
          }))
          const digests=[]
          for(const w of item.wikis){
            const r=await client.callTool({name:'memory_recall',arguments:{query:w.query}})
            assert.ok(!r.isError && r.structuredContent.coverage==='both_searched')
            assert.ok(r.structuredContent.wiki.some(row=>row.id===w.id && row.review==='approved'))
            assert.equal(r.structuredContent.conflicts.length+r.structuredContent.missing_source_ids.length,0)
            digests.push(hash(JSON.stringify(r.structuredContent)))
          }
          // Pending session candidates must never leak into recall.
          const pendingProbe=await client.callTool({name:'memory_recall',arguments:{query:'격리재색인단독후보'}})
          assert.ok(!pendingProbe.isError)
          assert.equal(pendingProbe.structuredContent.wiki.length,0)
          return digests
        }finally{await client.close()}
      }
      const recallBefore=await runRecallCheck()

      // Build isolated 10-source fixtures for this project.
      const projSrc=join(sourcesRoot,`p${i+1}`)
      const dirs={
        codex:join(projSrc,'codex'),
        codex_archive:join(projSrc,'codex_archive'),
        claude:join(projSrc,'claude'),
        claude_sub:join(projSrc,'claude','subagents'),
        qwen:join(projSrc,'qwen'),
        qwen_sub:join(projSrc,'qwen','subagents'),
        agy_cli:join(projSrc,'agy_cli'),
        agy_app:join(projSrc,'agy_app')
      }
      for(const d of Object.values(dirs)) mkdirSync(d,{recursive:true})

      // Pre-seed one existing session and one excluded session in rehearsal home.
      const existingBytes=codexSession(b.root,`existing-${i}`,[
        {uid:'ex-u1',user:'사전 완료 세션 질문',aid:'ex-a1',assistant:'사전 완료 세션 답변'}
      ])
      const existingPath=join(dirs.codex,'existing.jsonl')
      writeFileSync(existingPath,existingBytes)
      storeSession(b,(await import('../dist/adapters/sessions/read.js').then(m=>m.readSource(b,'codex',existingPath))).batch)

      const excludedBytes=codexSession(b.root,`excluded-${i}`,[
        {uid:'del-u1',user:'삭제 제외 세션',aid:'del-a1',assistant:'삭제 제외 응답'}
      ])
      const excludedPath=join(dirs.codex,'excluded.jsonl')
      writeFileSync(excludedPath,excludedBytes)
      const excludedKey=storeSession(b,(await import('../dist/adapters/sessions/read.js').then(m=>m.readSource(b,'codex',excludedPath))).batch).session_key
      const delPlan=deleteSession(b,excludedKey)
      deleteSession(b,excludedKey,delPlan.digest)

      // Main Codex session: durable decision + tool raw I/O + domain privacy holds & masks + grounded change/remaining.
      const mainTurns=[
        {
          uid:'m-u0',
          user:`결정: 앞으로 ${firstCand.task} 작업의 세션 이관 검증에서는 격리재색인단독후보 기준을 항상 유지한다.`,
          tool:'verify_tool',callId:'call-1',
          aid:'m-a0',
          assistant:`변경: ${firstCand.task} 격리 검증 절차를 적용했습니다. 남은 일: 실홈 승인 검토가 남아 있습니다.`
        },
        ...privacy.held.map((text,hi)=>({uid:`m-uh-${hi}`,user:text,aid:`m-ah-${hi}`,assistant:`보호 확인 ${hi}`})),
        ...privacy.masked.map((text,mi)=>({uid:`m-um-${mi}`,user:text,aid:`m-am-${mi}`,assistant:`마스킹 확인 ${mi}`}))
      ]
      const mainCodexBytes=codexSession(b.root,'shared-session-id',mainTurns)
      writeFileSync(join(dirs.codex,'main.jsonl'),mainCodexBytes)

      // Shorter archive copy of mainCodexBytes -> verified deduplicated copy in codex_archive_jsonl.
      writeFileSync(join(dirs.codex_archive,'main-prefix-copy.jsonl'),codexSession(b.root,'shared-session-id',[mainTurns[0]]))

      // Partial turn (incomplete JSON line) -> partial: 1.
      writeFileSync(join(dirs.codex,'partial.jsonl'),codexSession(b.root,`partial-${i}`,[
        {uid:'p-u1',user:'미완결 세션 시작',aid:'p-a1',assistant:'중간 응답'}
      ])+'{"type":"event_msg"')

      // Conflicting duplicate copies -> held: 1, copies: 1 (EVENT_CONFLICT).
      writeFileSync(join(dirs.codex,'conflict-a.jsonl'),codexSession(b.root,`conflict-${i}`,[
        {uid:'c-u1',user:'원본 충돌 문장',aid:'c-a1',assistant:'응답 A'}
      ]))
      writeFileSync(join(dirs.codex,'conflict-b.jsonl'),codexSession(b.root,`conflict-${i}`,[
        {uid:'c-u1',user:'변조 충돌 문장',aid:'c-a1',assistant:'응답 A'}
      ]))

      // Foreign project file -> unidentified_files (PROJECT_MISMATCH).
      writeFileSync(join(dirs.codex,'foreign.jsonl'),codexSession(other.root,`foreign-${i}`,[
        {uid:'f-u1',user:'타 프로젝트 대화',aid:'f-a1',assistant:'타 프로젝트 응답'}
      ]))

      // Optional domain-specific unsupported DB file (e.g. ontology graph DB).
      if(privacy.extraUnsupportedFile){
        writeFileSync(join(dirs.codex,privacy.extraUnsupportedFile.name),privacy.extraUnsupportedFile.content)
      }

      // codex_zst
      writeFileSync(join(dirs.codex,'compressed.jsonl.zst'),zstdCompressSync(Buffer.from(
        codexSession(b.root,`codex-zst-${i}`,[{uid:'z-u1',user:'압축 세션 질문',aid:'z-a1',assistant:'압축 세션 답변'}])
      )))

      // codex_archive_jsonl (unique archived session)
      writeFileSync(join(dirs.codex_archive,'archived.jsonl'),codexSession(b.root,`archive-jsonl-${i}`,[
        {uid:'aj-u1',user:'보관 JSONL 질문',aid:'aj-a1',assistant:'보관 JSONL 답변'}
      ]))

      // codex_archive_zst (unique archived compressed session)
      writeFileSync(join(dirs.codex_archive,'archived.jsonl.zst'),zstdCompressSync(Buffer.from(
        codexSession(b.root,`archive-zst-${i}`,[{uid:'az-u1',user:'보관 ZST 질문',aid:'az-a1',assistant:'보관 ZST 답변'}])
      )))

      // claude (reuses same session_id 'shared-session-id' for host separation + branching + tool raw I/O)
      const claudeMainRows=[
        {type:'user',uuid:'cu1',sessionId:'shared-session-id',cwd:b.root,provenance:'real_user',
          message:{role:'user',content:[{type:'text',text:'클로드 분기 질문'}]}},
        {type:'assistant',uuid:'ca1',parentUuid:'cu1',sessionId:'shared-session-id',cwd:b.root,
          message:{role:'assistant',content:[{type:'text',text:'클로드 분기 응답 1'},{type:'tool_use',id:'ct1',name:'inspect',input:{secret:RAW_TOOL_MARKER}}]}},
        {type:'user',uuid:'ct-res',parentUuid:'ca1',sessionId:'shared-session-id',cwd:b.root,
          message:{role:'user',content:[{type:'tool_result',tool_use_id:'ct1',content:RAW_TOOL_MARKER}]}},
        {type:'assistant',uuid:'ca2',parentUuid:'cu1',sessionId:'shared-session-id',cwd:b.root,
          message:{role:'assistant',content:[{type:'text',text:'클로드 분기 응답 2'}],stop_reason:'end_turn'}}
      ]
      writeFileSync(join(dirs.claude,'main.jsonl'),jsonl(claudeMainRows))

      // claude_subagents (valid child + orphan unidentified)
      writeFileSync(join(dirs.claude_sub,'child.jsonl'),jsonl([
        {type:'user',uuid:'csu1',sessionId:'shared-session-id',agentId:`claude-sub-${i}`,isSidechain:true,cwd:b.root,
          message:{role:'user',content:[{type:'text',text:'클로드 하위 위임'}]}},
        {type:'assistant',uuid:'csa1',parentUuid:'csu1',sessionId:'shared-session-id',agentId:`claude-sub-${i}`,isSidechain:true,cwd:b.root,
          message:{role:'assistant',content:[{type:'text',text:'클로드 하위 결과'}],stop_reason:'end_turn'}}
      ]))
      writeFileSync(join(dirs.claude_sub,'orphan.jsonl'),jsonl([
        {type:'user',uuid:'cso1',sessionId:'orphan-claude',cwd:b.root,message:{role:'user',content:[{type:'text',text:'부모 없는 하위'}]}}
      ]))

      // qwen (reuses same session_id 'shared-session-id' for host separation + functionCall/Response + summary)
      writeFileSync(join(dirs.qwen,'main.jsonl'),jsonl([
        {type:'user',uuid:'qu1',sessionId:'shared-session-id',cwd:b.root,provenance:'real_user',
          message:{role:'user',parts:[{text:'큐웬 실사용자 질문'}]}},
        {type:'assistant',uuid:'qa1',parentUuid:'qu1',sessionId:'shared-session-id',cwd:b.root,
          message:{role:'model',parts:[{functionCall:{id:'qc1',name:'check',args:{raw:RAW_TOOL_MARKER}}}]}},
        {type:'tool_result',uuid:'qt1',parentUuid:'qa1',sessionId:'shared-session-id',cwd:b.root,
          message:{role:'user',parts:[{functionResponse:{id:'qc1',response:{output:RAW_TOOL_MARKER}}}]}},
        {type:'user',uuid:'qs1',sessionId:'shared-session-id',cwd:b.root,isCompactSummary:true,
          message:{role:'user',parts:[{text:'큐웬 압축 요약'}]}},
        {type:'assistant',uuid:'qa2',parentUuid:'qu1',sessionId:'shared-session-id',cwd:b.root,
          message:{role:'model',parts:[{text:'큐웬 완료 답변'}]}}
      ]))

      // qwen_subagents
      writeFileSync(join(dirs.qwen_sub,'child.jsonl'),jsonl([
        {type:'user',uuid:'qsu1',sessionId:'shared-session-id',agentId:`qwen-sub-${i}`,isSidechain:true,cwd:b.root,
          message:{role:'user',parts:[{text:'큐웬 하위 위임'}]}},
        {type:'assistant',uuid:'qsa1',parentUuid:'qsu1',sessionId:'shared-session-id',agentId:`qwen-sub-${i}`,isSidechain:true,cwd:b.root,
          message:{role:'model',parts:[{text:'큐웬 하위 결과'}]}}
      ]))

      // agy_cli & agy_app fail-closed placeholders
      writeFileSync(join(dirs.agy_cli,'state.vscdb'),'SYNTHETIC_AGY_CLI_DB')
      writeFileSync(join(dirs.agy_app,'app.sqlite'),'SYNTHETIC_AGY_APP_DB')

      const manifestPath=join(projSrc,'scope.json')
      writeFileSync(manifestPath,JSON.stringify([
        {source:'codex',root:dirs.codex},
        {source:'codex_archive',root:dirs.codex_archive},
        {source:'claude',root:dirs.claude},
        {source:'qwen',root:dirs.qwen},
        {source:'agy_cli',root:dirs.agy_cli},
        {source:'agy_app',root:dirs.agy_app}
      ]))

      const inputHashesBefore=hashFilesInDir(projSrc)
      const sessionsDir=join(data(homeRehearsal,b),'sessions')
      const beforePreviewSessions=existsSync(sessionsDir)?readdirSync(sessionsDir).sort():[]

      // Step C: Preview (zero writes) -> Apply.
      const preview=await batchSources(b,manifestPath)
      assert.equal(preview.status,'preview')
      assert.equal(preview.blocked.agy_cli,'AGY_CLI_NO_READ_ONLY_EXPORT')
      assert.equal(preview.blocked.agy_app,'AGY_APP_NO_READ_ONLY_EXPORT')
      assert.deepEqual(existsSync(sessionsDir)?readdirSync(sessionsDir).sort():[],beforePreviewSessions)

      const applied=await batchSources(b,manifestPath,undefined,preview.digest)
      assert.equal(applied.status,'applied')
      assert.equal(applied.stored,8)
      assert.equal(applied.stored,preview.totals.new)
      assert.deepEqual(hashFilesInDir(projSrc),inputHashesBefore)

      // Step D: Re-apply idempotency (rerun_new === 0).
      const rerunPreview=await batchSources(b,manifestPath)
      assert.equal(rerunPreview.totals.new,0)
      assert.equal(rerunPreview.totals.new_events,0)
      const rerunApplied=await batchSources(b,manifestPath,undefined,rerunPreview.digest)
      assert.equal(rerunApplied.stored,0)

      const reconciled=buildReconciliationRows(preview,rerunPreview)
      for(const srcName of RECONCILIATION_SOURCES){
        const row=reconciled.sources[srcName]
        assert.equal(row.unique_sessions,row.existing+row.new+row.partial+row.held+row.excluded)
        assert.equal(row.rerun_new,0)
      }
      assert.equal(reconciled.sources.agy_cli.remaining_reason,'AGY_CLI_NO_READ_ONLY_EXPORT')
      assert.equal(reconciled.sources.agy_app.remaining_reason,'AGY_APP_NO_READ_ONLY_EXPORT')
      assert.ok(reconciled.totals.body_held>=privacy.held.length)
      assert.ok(reconciled.totals.masked>=privacy.masked.length)

      // Step E: Host separation, order, branch, parent & evidence-linked L2 derivation (0 auto-approvals).
      const codexKey=localKey(b.project_id,'codex','shared-session-id')
      const claudeKey=localKey(b.project_id,'claude','shared-session-id')
      const qwenKey=localKey(b.project_id,'qwen','shared-session-id')
      assert.equal(new Set([codexKey,claudeKey,qwenKey]).size,3)

      const claudeEvents=showSession(b,claudeKey,0,20).events
      assert.deepEqual(claudeEvents.map(e=>e.seq),claudeEvents.map((_,idx)=>idx))
      assert.equal(claudeEvents[0].role,'user')
      const branchA=claudeEvents.find(e=>e.body==='클로드 분기 응답 1')
      const branchB=claudeEvents.find(e=>e.body==='클로드 분기 응답 2')
      assert.ok(branchA && branchB)
      assert.equal(branchA.parent_event_key,claudeEvents[0].event_key)
      assert.equal(branchB.parent_event_key,claudeEvents[0].event_key)
      assert.ok(claudeEvents.some(e=>e.role==='tool' && e.tool_name==='inspect' && e.body===undefined))

      const statusList=sessionStatus(b).sessions
      assert.equal(statusList.length,9) // 1 existing + 8 newly stored
      const claudeSub=statusList.find(s=>s.host==='claude' && s.session_key!==claudeKey)
      const qwenSub=statusList.find(s=>s.host==='qwen' && s.session_key!==qwenKey)
      assert.ok(claudeSub && qwenSub)
      assert.equal(showSession(b,claudeSub.session_key).events[0].parent_session_key,claudeKey)
      assert.equal(showSession(b,qwenSub.session_key).events[0].parent_session_key,qwenKey)

      const mainEvents=showSession(b,codexKey,0,50).events
      const epInput={
        ranges:[{session_key:codexKey,first_seq:0,last_seq:mainEvents.length-1}],
        evidence_ids:[firstCheck.id],
        discover:true
      }
      const epPlan=derive(b,firstCand.task,epInput)
      const epSaved=derive(b,firstCand.task,epInput,epPlan.digest)
      assert.equal(epSaved.processed,1)
      assert.ok(epSaved.discovered.length>=1)
      const epBeforeReindex=transaction(b,false,p=>episode(p,firstCand.task))
      assert.ok(epBeforeReindex.evidence_ids.includes(firstCheck.id))

      const knowledge=summarizeProjectKnowledge(b)
      assert.equal(knowledge.episodes,1)
      assert.equal(knowledge.approved,item.baselineKnowledge.approved)
      assert.equal(knowledge.pending,epSaved.discovered.length)
      assert.equal(knowledge.candidates,item.baselineKnowledge.candidates+epSaved.discovered.length)
      assert.equal(knowledge.corrections,0)

      // Step F: Privacy/protection leak scan across every stored file in the project directory.
      assertNoForbiddenLeaks(data(homeRehearsal,b),[
        ...privacy.forbidden,RAW_TOOL_MARKER,'SYNTHETIC_AGY_CLI_DB','SYNTHETIC_AGY_APP_DB',
        ...(privacy.extraUnsupportedFile?[privacy.extraUnsupportedFile.content]:[])
      ])

      // Step G: Offline L4 session reindex restoration after deleting source files AND index.sqlite.
      const savedDigests=new Map()
      for(const s of statusList){
        allSessionKeys.add(s.session_key)
        savedDigests.set(s.session_key,hash(JSON.stringify(showSession(b,s.session_key,0,100).events)))
        assert.throws(()=>showSession(other,s.session_key),/INVALID_REFERENCE/)
      }
      const expectedTotalEvents=statusList.reduce((sum,s)=>sum+s.events,0)
      rmSync(projSrc,{recursive:true,force:true})
      const dbPath=join(data(homeRehearsal,b),'index.sqlite')
      for(const suffix of ['','-wal','-shm']) rmSync(dbPath+suffix,{force:true})

      const restored=withProject(b,p=>{
        assert.equal(p.diagnostics.length,0)
        return rebuildSessions(p)
      },true)
      assert.deepEqual(restored,{sessions:statusList.length,events:expectedTotalEvents})
      for(const [k,digest] of savedDigests){
        assert.equal(hash(JSON.stringify(showSession(b,k,0,100).events)),digest)
      }
      assert.deepEqual(transaction(b,false,p=>episode(p,firstCand.task)),epBeforeReindex)
      assert.deepEqual(await runRecallCheck(),recallBefore)

      // Step H: Cross-project isolation (foreign wikis & foreign evidence IDs) + baseline v1 immutability.
      const foreignWikis=seeded.filter(s=>s.name!==item.name).flatMap(s=>s.wikis.map(w=>w.id))
      const foreignEvidence=seeded.filter(s=>s.name!==item.name).flatMap(s=>s.checks.map(c=>c.id))
      const wikiIso=history(b,'isolate',{ids:foreignWikis.join(',')})
      const evIso=history(b,'isolate',{ids:foreignEvidence.join(',')})
      assert.equal(wikiIso.unavailable_ids.length,foreignWikis.length)
      assert.equal(evIso.unavailable_ids.length,foreignEvidence.length)
      totalForeignWikisBlocked+=wikiIso.unavailable_ids.length
      totalForeignWikisChecked+=foreignWikis.length
      totalForeignEvidenceBlocked+=evIso.unavailable_ids.length
      totalForeignEvidenceChecked+=foreignEvidence.length

      // Verify all original baseline v1 files in rehearsal home still match source home byte-for-byte.
      const rehearsalV1=new Map(inventory(data(homeRehearsal,b),b).map(f=>[f.path,f.digest]))
      for(const {path,digest} of item.v1Files) assert.equal(rehearsalV1.get(path),digest)

      // Aggregate grand totals.
      for(const srcName of RECONCILIATION_SOURCES){
        const r=reconciled.sources[srcName],g=grandSources[srcName]
        g.files+=r.files
        g.unidentified_files+=r.unidentified_files
        g.unique_sessions+=r.unique_sessions
        g.existing+=r.existing
        g.new+=r.new
        g.partial+=r.partial
        g.held+=r.held
        g.excluded+=r.excluded
        g.new_events+=r.new_events
        g.body_held+=r.body_held
        g.masked+=r.masked
        g.rerun_new+=r.rerun_new
        if(r.remaining_reason!=='NONE') for(const part of r.remaining_reason.split(', ')) g.reasons.add(part)
      }
      grandKnowledge.episodes+=knowledge.episodes
      grandKnowledge.candidates+=knowledge.candidates
      grandKnowledge.approved+=knowledge.approved
      grandKnowledge.pending+=knowledge.pending
      grandKnowledge.corrections+=knowledge.corrections

      projectReports.push({
        order:i+1,
        project:item.name,
        sources:reconciled.sources,
        totals:reconciled.totals,
        knowledge,
        checks:{
          backup_copy_verified:true,
          preview_zero_writes:true,
          source_immutable:true,
          rerun_zero_new:reconciled.totals.rerun_new===0,
          host_separation:true,
          order_branch_parent_verified:true,
          offline_l4_reindex_restored:true,
          baseline_recall_unchanged:true,
          privacy_zero_leaks:true,
          foreign_wikis_blocked:`${wikiIso.unavailable_ids.length}/${foreignWikis.length}`,
          foreign_evidence_blocked:`${evIso.unavailable_ids.length}/${foreignEvidence.length}`
        }
      })
    }

    // Verify source home was NEVER modified across the entire rehearsal.
    for(const s of seeded) assert.deepEqual(inventory(s.sourceRoot,s.sourceBinding),s.v1Files)
    assert.equal(allSessionKeys.size,54) // 6 projects x 9 unique stored sessions

    const summarySources=Object.fromEntries(RECONCILIATION_SOURCES.map(src=>{
      const {reasons,...nums}=grandSources[src]
      assert.equal(nums.unique_sessions,nums.existing+nums.new+nums.partial+nums.held+nums.excluded)
      return [src,{...nums,remaining_reason:reasons.size?[...reasons].sort().join(', '):'NONE'}]
    }))
    const grandTotals=Object.values(summarySources).reduce((acc,r)=>({
      files:acc.files+r.files,
      unidentified_files:acc.unidentified_files+r.unidentified_files,
      unique_sessions:acc.unique_sessions+r.unique_sessions,
      existing:acc.existing+r.existing,
      new:acc.new+r.new,
      partial:acc.partial+r.partial,
      held:acc.held+r.held,
      excluded:acc.excluded+r.excluded,
      new_events:acc.new_events+r.new_events,
      body_held:acc.body_held+r.body_held,
      masked:acc.masked+r.masked,
      rerun_new:acc.rerun_new+r.rerun_new
    }),{files:0,unidentified_files:0,unique_sessions:0,existing:0,new:0,partial:0,held:0,excluded:0,
      new_events:0,body_held:0,masked:0,rerun_new:0})
    assert.equal(grandTotals.unique_sessions,
      grandTotals.existing+grandTotals.new+grandTotals.partial+grandTotals.held+grandTotals.excluded)

    return {
      mode:'reconcile-isolated',
      status:'PASS',
      live_home_touched:false,
      auto_approved_wikis:0,
      projects_order:[...ROLLOUT_PROJECTS],
      sources_order:[...RECONCILIATION_SOURCES],
      projects:projectReports,
      summary:{
        sources:summarySources,
        totals:grandTotals,
        knowledge:grandKnowledge,
        distinct_stored_sessions:allSessionKeys.size,
        foreign_wikis_blocked:`${totalForeignWikisBlocked}/${totalForeignWikisChecked}`,
        foreign_evidence_blocked:`${totalForeignEvidenceBlocked}/${totalForeignEvidenceChecked}`
      }
    }
  }finally{
    process.chdir(prevCwd)
    if(prevHome===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=prevHome
    if(prevShare===undefined) delete process.env.MOONSHOT_MEMORY_SHARE
    else process.env.MOONSHOT_MEMORY_SHARE=prevShare
    if(prevBinding===undefined) delete process.env.MOONSHOT_MEMORY_BINDING
    else process.env.MOONSHOT_MEMORY_BINDING=prevBinding
    rmSync(tmp,{recursive:true,force:true,maxRetries:3})
  }
}

const isMain=process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)
if(isMain){
  const mode=process.argv[2]
  if(process.argv.length!==3||(mode!=='--isolated-v1'&&mode!=='--reconcile-isolated')||!existsSync(entry)){
    throw Error('Build first, then run with --isolated-v1 or --reconcile-isolated.')
  }
  if(mode==='--reconcile-isolated'){
    try{
      const report=await runIsolatedReconciliation()
      console.log(JSON.stringify(report,null,2))
    }catch(error){
      const line=error.stack?.match(/session-rollout\.mjs:(\d+)/)?.[1]
      console.error('Reconciliation rehearsal failed',error.code??'ERROR','line',line)
      process.exitCode=1
    }
  }else{
    const tmp=mkdtempSync(join(tmpdir(),'moonmem-p6-'))
    try{
      await rehearse(tmp)
      console.log('P6 isolated v1 and synthetic increments PASS')
    }catch(error){
      // Never print source data, identifiers, paths or assertion diffs.
      const line=error.stack?.match(/session-rollout\.mjs:(\d+)/)?.[1]
      console.error('P6 rehearsal failed',error.code??'ERROR','line',line)
      process.exitCode=1
    }finally{
      process.chdir(cwd)
      rmSync(tmp,{recursive:true,force:true,maxRetries:3})
    }
  }
}
