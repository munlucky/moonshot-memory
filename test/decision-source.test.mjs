import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { bind } from '../dist/store/bindings.js'
import { decisionSource } from '../dist/store/decision-source.js'
import { withProject, encode } from '../dist/store/project.js'
import { derive } from '../dist/store/episodes.js'
import { deleteSession, showSession, storeSession } from '../dist/store/sessions.js'
import { approve, propose, review } from '../dist/domain/knowledge.js'
import { hash, reviewDigest } from '../dist/domain/records.js'
import { check } from '../dist/domain/check.js'
import { addRejectedEntry } from '../dist/store/rejected.js'

const claim='앞으로 기본 모드는 로컬로 유지한다.'
const original='  배경 🌙\r\n'+claim+'\n추가 문장.  '
function fixture(t,body=original) {
  const dir=fs.mkdtempSync(join(tmpdir(),'moonmem-source-'))
  const old=process.env.MOONSHOT_MEMORY_HOME
  const home=process.env.MOONSHOT_MEMORY_HOME=join(dir,'home')
  t.after(()=>{
    if (old===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=old
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  const b=bind(dir)
  const {project_id}=b
  const root=join(home,'projects',project_id)
  const event=(body,extra={})=>({project_id,role:'user',observed_at:'2026-12-15T12:00:00Z',
    visibility:'public',task_id:'T',body,...extra})
  const batch=(session_id,events)=>({project_id,session_id,host:'codex',start:0,
    cursor:{format:'jsonl',position:500,fingerprint:hash(session_id)},events})
  const {session_key}=storeSession(b,batch('private-session',[
    event('NEIGHBOR'),event(body,{event_id:'private-event'}),event('OTHER'),
    ...['assistant','tool','summary','quote','resume','subagent'].map(role=>event('HIDDEN',{role})),
    event('CHILD',{parent_session_id:'parent'}),event('PRIVATE',{visibility:'private'}),
    event('test@example.invalid')
  ]))
  storeSession(b,batch('other-session',[event('UNLINKED')]))
  const input=seq=>({ranges:[{session_key,first_seq:seq,last_seq:seq}],candidate:{kind:'decision',claim}})
  const {proposal_id}=derive(b,'T',input(1),derive(b,'T',input(1)).digest)
  const publish=()=>withProject(b,p=>approve(p,proposal_id,review(p,proposal_id).digest).wiki_id)
  const sql=(stmt,...args)=>{
    const db=new DatabaseSync(join(root,'index.sqlite'))
    try {db.prepare(stmt).run(...args)} finally {db.close()}
  }
  const single=folder=>join(root,folder,fs.readdirSync(join(root,folder))[0])
  return {b,root,session_key,input,proposal_id,publish,sql,single,
    links:single('session-links'),state:join(root,'collection',session_key+'.json'),
    segment:single(join('sessions',session_key))}
}
function denied(b,id) {
  assert.throws(()=>decisionSource(b,id),e=>{
    assert.match(e.message,/^(INVALID_REFERENCE|INVALID_INPUT|RECOVERY_REQUIRED|INVALID_STORE|UNBOUND)$/)
    assert.equal(e.record_id,undefined)
    return true
  })
}

test('only the approved statement is returned verbatim, independently of the extracted claim',t=>{
  const {b,publish,proposal_id,input,links,state,segment,root}=fixture(t)
  denied(b,proposal_id)
  for (let seq=3;seq<=11;seq++) assert.throws(()=>derive(b,'T',input(seq)))
  const id=publish()
  assert.throws(()=>showSession(b,id),{code:'INVALID_INPUT'})
  const files=[links,state,segment,join(root,'wiki',id+'.md')]
  const snapshot=()=>files.map(f=>[hash(fs.readFileSync(f)),fs.statSync(f).mtimeMs])
  const before=snapshot()
  assert.deepEqual(decisionSource(b,id),{wiki_id:id,decision:claim,matches_decision:false,
    events:[{host:'codex',seq:1,role:'user',body:original}]})
  assert.deepEqual(snapshot(),before)
  denied(b,'private-session')
  const other=bind(fs.mkdtempSync(join(b.root,'other-')))
  denied(other,id)
  denied({...other,project_id:b.project_id},id)
  const manual=withProject(b,p=>{
    const {proposal_id}=propose(p,{task_id:'T',request_id:'manual',kind:'decision',
      claim,basis:'user_statement',evidence_ids:[]})
    return approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
  })
  denied(b,manual)
})

test('local rejection blocks a conflicting approval even with intact L0',t=>{
  const {b,publish,proposal_id,root}=fixture(t)
  const id=publish()
  addRejectedEntry(root,b.project_id,{proposal_id,proposal_ids:[proposal_id],project_id:b.project_id,
    task_id:'T',category:'decision',claim,evidence_ids:[],source_keys:[]})
  denied(b,id)
})

test('a linked check is verified and an approved correction closes the original source',t=>{
  const {b,input}=fixture(t)
  const evidence_ids=[check(b,'T',[],[process.execPath,'-e','process.exit(0)']).evidence_id]
  function publish(candidate) {
    const data={...input(1),candidate,evidence_ids}
    const {proposal_id}=derive(b,'T',data,derive(b,'T',data).digest)
    return withProject(b,p=>approve(p,proposal_id,review(p,proposal_id).digest).wiki_id)
  }
  const id=publish({kind:'decision',claim})
  assert.equal(decisionSource(b,id).events[0].body,original)
  const correction=publish({kind:'correction',target_id:id,claim:'기본 모드를 변경한다.'})
  denied(b,id)
  denied(b,correction)
})

test('unavailable or ambiguous links, excluded checkpoints and damaged segments fail closed',t=>{
  const {b,publish,links,state,segment,session_key}=fixture(t,claim)
  const id=publish()
  assert.equal(decisionSource(b,id).matches_decision,true)
  function alter(path,mutate) {
    const raw=fs.readFileSync(path,'utf8')
    const data=JSON.parse(raw)
    mutate(data)
    fs.writeFileSync(path,JSON.stringify(data))
    denied(b,id)
    fs.writeFileSync(path,raw)
  }
  for (const change of [
    r=>r.notes.push(r.notes[0]),r=>r.notes=[],r=>r.first_seq=0,
    r=>r.expected_digest=hash('other'),r=>r.session_key=hash('other'),
    r=>{r.first_seq=0;r.last_seq=0}
  ]) alter(links,data=>change(data.links[0]))
  alter(links,data=>data.links.push(data.links[0]))
  for (const patch of [{excluded:true},{dirty:true},{count:5},{last_digest:hash('other')},{host:'claude'}])
    alter(state,data=>Object.assign(data,patch))
  const raw=fs.readFileSync(segment)
  fs.appendFileSync(segment,'HIDDEN')
  denied(b,id)
  fs.writeFileSync(segment,raw)
  assert.equal(decisionSource(b,id).events.length,1)
  deleteSession(b,session_key,deleteSession(b,session_key).digest)
  denied(b,id)
})

test('stale event location, competing links and invalid review status cannot authorize disclosure',t=>{
  const {b,publish,sql,session_key}=fixture(t)
  const id=publish()
  sql('UPDATE session_events SET byte_length=byte_length+1 WHERE session_key=? AND seq=1',session_key)
  denied(b,id)
  sql('UPDATE session_events SET byte_length=byte_length-1 WHERE session_key=? AND seq=1',session_key)
  sql("UPDATE docs SET review='superseded' WHERE id=?",id)
  denied(b,id)
  sql("UPDATE docs SET review='approved' WHERE id=?",id)
  assert.equal(decisionSource(b,id).events.length,1)
  sql("INSERT INTO session_refs SELECT owner_kind,owner_id,segment_id,0,0,expected_digest FROM session_refs WHERE owner_kind='note'")
  denied(b,id)
})

test('reindexed, schema-valid changes to approval metadata do not grant access',t=>{
  const {b,publish,root,sql}=fixture(t)
  const id=publish()
  const path=join(root,'wiki',id+'.md')
  const wiki=withProject(b,p=>p.entries.get(id).record)
  for (const patch of [{task_id:'X'},{producer:'moonmem'},{type:'lesson'},{basis:'observed'},
    {verified:[{by:'agent',at:wiki.recorded_at}]},{title:'other',summary:'other',body:'other'},
    {refs:[{...wiki.refs[0],expected_digest:hash('wrong')}]}]) {
    const changed={...wiki,...patch}
    changed.review_digest=reviewDigest(changed.refs,changed.body,changed)
    fs.writeFileSync(path,encode(changed))
    sql('UPDATE docs SET digest=? WHERE id=?',hash(encode(changed)),id)
    withProject(b,p=>assert.ok(p.entries.has(id)),true)
    denied(b,id)
  }
})

for (const bytes of [65536,65537]) test('UTF-8 byte limit '+bytes,t=>{
  const body='가'.repeat(21845)+'x'.repeat(bytes-65535)
  const {b,publish}=fixture(t,body)
  const id=publish()
  if (bytes===65536) assert.equal(decisionSource(b,id).events[0].body,body)
  else denied(b,id)
})
