import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync,
  statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fixture, lines, meta, completed, response, stop } from './fixtures/session-adapters.mjs'
import { hash } from '../dist/domain/records.js'

const entry=resolve('dist/cli/main.js')
const claim='앞으로 cache 기본값은 로컬로 유지한다.'
const body='  ONLY_L0 🌙 e\u0301\r\n'+claim+'\n끝.  '
const summary='앞으로 SUMMARY_ONLY 규칙을 유지한다.'
const lostDecision='앞으로 LOST_ONLY 규칙을 유지한다.'
const forbidden=/NEIGHBOR|PRIVATE_ONLY|TOOL_ONLY|SUMMARY_ONLY|LOST_ONLY|SYNTHETIC_SECRET_MARKER|raw-user/
const task='source-flow'

function transcript(host,cwd) {
  if (host==='codex') {
    const user=(id,text)=>completed({type:'UserMessage',id,content:[{type:'text',text}]})
    const selected=user('raw-user',body)
    const compact={type:'compacted',payload:{message:summary}}
    const prior=meta(cwd)
    prior.payload.id='prior'
    const answer=completed({type:'AgentMessage',id:'answer',content:[{type:'Text',text:'답변'}]})
    return {
      lost:[prior,user('lost',lostDecision),stop],
      replacement:[prior,compact,answer,stop],
      initial:[meta(cwd),user('before','NEIGHBOR A'),selected,user('after','NEIGHBOR B'),
        completed({type:'Reasoning',raw_content:'PRIVATE_ONLY'}),
        response({type:'function_call',name:'check',arguments:'TOOL_ONLY',call_id:'call'}),answer,stop],
      append:[selected,compact,stop],
      roles:['user','user','user','tool','assistant']
    }
  }
  const row=(uuid,type,content)=>({type,uuid,sessionId:'main',cwd,message:{role:type,content}})
  const user=(id,text)=>row(id,'user',[{type:'text',text}])
  const answer=id=>{
    const r=row(id,'assistant',[{type:'thinking',thinking:'PRIVATE_ONLY'},{type:'text',text:'답변'}])
    r.message.stop_reason='end_turn'
    return r
  }
  const selected=user('raw-user',body)
  const compact={...user('summary',summary),isCompactSummary:true}
  const prior=row=>({...row,sessionId:'prior'})
  return {
    lost:[user('lost',lostDecision),answer('lost-end')].map(prior),
    replacement:[compact,answer('end')].map(prior),
    initial:[user('before','NEIGHBOR A'),selected,user('after','NEIGHBOR B'),
      row('tool','assistant',[{type:'tool_use',id:'call',name:'check',input:'TOOL_ONLY'}]),answer('first')],
    append:[selected,compact,{...user('resume',summary),provenance:'resume'},
      {...user('quote',summary),isQuote:true},answer('end')],
    roles:['user','user','user','tool','assistant','summary','resume','quote','assistant']
  }
}

function snapshot(root) {
  return readdirSync(root,{recursive:true,withFileTypes:true})
    .filter(e=>e.isFile() && !e.name.startsWith('index.sqlite'))
    .map(e=>{
      const path=join(e.parentPath,e.name)
      return [path,hash(readFileSync(path)),statSync(path,{bigint:true}).mtimeNs]
    }).sort(([a],[b])=>a.localeCompare(b))
}

for (const host of ['codex','claude']) test(host+' decision survives only after local commit',t=>{
  const {binding,root,temp,home,file}=fixture(t)
  const project=join(home,'projects',binding.project_id)
  const env={...process.env,HOME:temp,USERPROFILE:temp}
  delete env.MOONSHOT_MEMORY_BINDING
  delete env.MOONSHOT_MEMORY_TRACE
  const costs=[]
  let queries=0
  function cli(args,input,status=0,cwd=root) {
    const before=args[1]==='source'?snapshot(home):undefined
    const start=performance.now()
    const r=spawnSync(process.execPath,[entry,...args],{cwd,env,encoding:'utf8',input:JSON.stringify(input),
      timeout:20000,windowsHide:true})
    const elapsed=performance.now()-start
    if (before) {
      assert.deepEqual(snapshot(home),before)
      queries++
    }
    assert.equal(r.status,status,args.slice(0,2).join(' ')+' exit '+r.status)
    assert.doesNotMatch(r.stdout+r.stderr,forbidden)
    assert.ok(!r.stderr.includes('ONLY_L0'))
    if (args[1]==='source' && !status) costs.push([Math.round(elapsed),Buffer.byteLength(r.stdout)])
    else assert.ok(!r.stdout.includes('ONLY_L0'))
    const result=JSON.parse(r.stdout)
    if (status) assert.deepEqual(Object.keys(result).sort(),['code','retryable'])
    return result
  }
  const data=transcript(host,root)
  const path=file(host+'.jsonl',lines(data.lost))
  const collect=['session','import','--host',host,'--source',path]
  function preview() { return cli([...collect,'--dry-run']) }
  function commit() {
    const plan=preview()
    assert.ok(plan.digest,plan.reason)
    const saved=cli([...collect,'--apply',plan.digest])
    assert.equal(saved.status,'stored')
    return saved
  }
  // A preview has no durable event. A changed transcript cannot use that approval.
  const lost=preview()
  assert.ok(lost.digest)
  writeFileSync(path,lines(data.replacement))
  assert.equal(cli([...collect,'--apply',lost.digest],undefined,3).code,'CONFLICT')
  assert.ok(!existsSync(join(project,'sessions')))
  const prior=commit()
  assert.equal(prior.added,host==='codex'?1:2)
  const derive=['session','derive','--task',task]
  const priorRange={session_key:prior.session_key,first_seq:0,last_seq:prior.added-1}
  assert.deepEqual(cli([...derive,'--dry-run'],{ranges:[priorRange],discover:true}).discovered,[])
  const priorFiles=snapshot(home)
  const bytes=Buffer.from(lines(data.initial))
  const moon=bytes.indexOf(Buffer.from('🌙'))
  assert.ok(moon>0)
  const split=moon+2
  writeFileSync(path,bytes.subarray(0,split))
  assert.equal(preview().reason,'INCOMPLETE_TURN')
  assert.deepEqual(snapshot(home),priorFiles)
  appendFileSync(path,bytes.subarray(split))
  const first=commit()
  assert.equal(first.added,5)
  const key=first.session_key
  assert.notEqual(key,prior.session_key)
  appendFileSync(path,lines(data.append))
  const next=commit()
  assert.equal(next.source_duplicates,1)
  assert.equal(next.added,data.roles.length-5)
  assert.equal(commit().added,0)
  assert.equal(readFileSync(path,'utf8'),lines([...data.initial,...data.append]))
  const dir=join(project,'sessions',key)
  const segments=readdirSync(dir).filter(f=>f.endsWith('.jsonl')).map(f=>join(dir,f))
  const events=segments.flatMap(f=>readFileSync(f,'utf8').trimEnd().split('\n').map(line=>JSON.parse(line)))
    .sort((a,b)=>a.seq-b.seq)
  assert.deepEqual(events.map(e=>e.role),data.roles)
  assert.equal(events[1].body,body)
  assert.equal(events.filter(e=>e.body===body).length,1)
  assert.doesNotMatch(JSON.stringify(events),/LOST_ONLY|PRIVATE_ONLY|TOOL_ONLY|SYNTHETIC_SECRET_MARKER/)
  unlinkSync(path)
  assert.equal(existsSync(path),false)

  const ranges=[{session_key:key,first_seq:0,last_seq:events.length-1}]
  function apply(input) {
    const plan=cli([...derive,'--dry-run'],input)
    return cli([...derive,'--apply',plan.digest],input)
  }
  const discovered=apply({ranges,discover:true})
  assert.deepEqual(discovered.discovered.map(c=>[c.kind,c.basis,c.claim]),[['decision','user_statement',claim]])
  const sources=discovered.discovered[0].sources
  assert.deepEqual(sources.map(s=>[s.session_key,s.segment_id,s.first_seq,s.last_seq]),
    [[key,events[1].segment_id,1,1]])
  const proposal=discovered.proposal_id
  const source=id=>['session','source',id,'--json']
  assert.equal(cli(source(proposal),undefined,2).code,'INVALID_REFERENCE')
  const recall=()=>cli(['recall'],{query:'cache'})
  assert.deepEqual(recall().wiki,[])
  function approve(id) {
    const review=cli(['review',id])
    assert.deepEqual(review.missing,[])
    return cli(['approve',id,'--digest',review.digest]).wiki_id
  }
  const wiki=approve(proposal)
  assert.equal(recall().wiki[0].id,wiki)
  assert.equal(cli(['read'],{ids:[wiki]}).records[0].excerpt,claim)
  function verify() {
    assert.deepEqual(cli(source(wiki)),{wiki_id:wiki,decision:claim,matches_decision:false,
      events:[{host,seq:1,role:'user',body}]})
  }
  verify()
  const other=join(temp,'other')
  mkdirSync(other)
  cli(['bind','--root','.'],undefined,0,other)
  assert.equal(cli(source(wiki),undefined,2,other).code,'INVALID_REFERENCE')

  // Move the disposable index aside only after every CLI process has closed.
  for (const name of ['index.sqlite','index.sqlite-wal','index.sqlite-shm']) {
    if (existsSync(join(project,name))) renameSync(join(project,name),join(temp,name))
  }
  assert.equal(cli(source(wiki),undefined,4).code,'RECOVERY_REQUIRED')
  cli(['reindex'])
  verify()
  const segment=join(dir,events[1].segment_id+'.jsonl')
  const intact=readFileSync(segment)
  appendFileSync(segment,'damage')
  assert.equal(cli(source(wiki),undefined,4).code,'RECOVERY_REQUIRED')
  writeFileSync(segment,intact)
  verify()
  assert.equal(costs.length,3)

  if (host==='codex') {
    const del=['session','delete',key]
    const impact=cli(del)
    assert.ok(impact.affected.some(r=>r.id===wiki))
    assert.equal(cli([...del,'--digest',impact.digest]).excluded,true)
    cli(['session','reindex'])
    assert.equal(cli(source(wiki),undefined,2).code,'INVALID_REFERENCE')
    writeFileSync(path,lines(data.initial))
    assert.equal(preview().reason,'EXCLUDED')
  } else {
    const {evidence_id}=cli(['check','--task',task,'--',process.execPath,'-e','process.exit(0)'])
    const correction=apply({ranges:[{session_key:key,first_seq:1,last_seq:1}],evidence_ids:[evidence_id],
      candidate:{kind:'correction',target_id:wiki,claim:'cache 기본값을 변경한다.'}})
    const replacement=approve(correction.proposal_id)
    for (const id of [wiki,replacement]) assert.equal(cli(source(id),undefined,2).code,'INVALID_REFERENCE')
  }
  assert.equal(queries,host==='codex'?8:9)
  t.diagnostic(JSON.stringify({host,bodyBytes:Buffer.byteLength(body),codePoints:[...body].length,
    stored:events.length,segments:segments.length,queries,costsMsAndBytes:costs}))
})
