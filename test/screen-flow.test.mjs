import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { autoReport } from '../dist/cli/auto-report.js'
import { readSource } from '../dist/adapters/sessions/read.js'
import { refreshSessions } from '../dist/adapters/sessions/refresh.js'
import { enableSync, runSync } from '../dist/adapters/sessions/sync.js'
import { prepare } from '../dist/adapters/git/packet.js'
import { handoff, openWork, resume } from '../dist/domain/handoffs.js'
import { approve, propose, review } from '../dist/domain/knowledge.js'
import { selectEvents } from '../dist/domain/session.js'
import { standingRules } from '../dist/retrieval/standing-rules.js'
import { recall } from '../dist/retrieval/query.js'
import { everywhere, promote } from '../dist/store/everywhere.js'
import { derive } from '../dist/store/episodes.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { showSession, spoken, storeSession } from '../dist/store/sessions.js'
import { fixture, lines, meta, stop } from './fixtures/session-adapters.mjs'

const mail = 'jane.roe@example.invalid', key = 'sk-a1B2c3D4e5F6g7H8i9J0'
const row = (cwd,role,content,uuid,extra={}) => ({cwd,type:role,sessionId:'session',uuid,
  message:{role,content,...(role==='assistant' && {stop_reason:'end_turn'})},...extra})
const said = (message,id) => ({type:'event_msg',payload:{type:'user_message',message,id}})
const reply = (message,id) => ({type:'event_msg',payload:{type:'agent_message',message,id}})
const users = async (binding,host,path) => {
  const {batch} = await readSource(binding,host,path)
  return selectEvents(binding.project_id,batch).events.filter(e => e.role==='user' || e.role==='subagent')
}

test('text a host adds is removed and the rest of the message stays',async t => {
  const {binding,root,file} = fixture(t)
  const got = await users(binding,'claude',file('a.jsonl',lines([
    row(root,'user','버튼을 고쳐줘\n<system-reminder>host words</system-reminder>\n그리고 색은 amber로','a'),
    row(root,'user','<environment_context>only host</environment_context>','b'),
    row(root,'user','<command-name>/x</command-name>','c'),row(root,'user','<task-notification>\ndone\n</task-notification>','e'),row(root,'assistant','네','d')])))
  assert.equal(got.length,1)
  const goal = await users(binding,'codex',file('b.jsonl',lines([meta(root),said('목표를 정해 줘','u'),reply('네','a'),
    said('<codex_internal_context source="goal">\nAlways continue.\n</codex_internal_context>','v'),reply('계속','b'),stop])))
  assert.deepEqual(goal.map(e => e.body),['목표를 정해 줘'])
  assert.ok(got[0].body.includes('버튼을 고쳐줘') && got[0].body.includes('색은 amber로') && !got[0].body.includes('host words'))
})

test('a long message is stored in parts without losing a character, and reading it twice adds nothing',async t => {
  const {binding,root,file} = fixture(t)
  const long = Array.from({length:9000},(_,i)=>`줄 ${i} 내용을 그대로 둔다`).join('\n')
  const path = file('a.jsonl',lines([meta(root),said(long,'u'),reply('네','a'),stop]))
  const got = await users(binding,'codex',path)
  assert.ok(got.length>1)
  assert.equal(got.map(e => e.body).join(''),long)
  const {batch} = await readSource(binding,'codex',path)
  assert.equal(storeSession(binding,batch).added,got.length+1)
  assert.equal(storeSession(binding,batch).added,0)
})

test('a prompt that a program or another agent wrote is not what the user said',async t => {
  const {binding,root,file} = fixture(t)
  const run = {...meta(root)}
  run.payload = {...run.payload,source:'exec'}
  const role = async (...args) => (await users(binding,...args)).map(e => e.role)
  assert.deepEqual(await role('codex',file('exec.jsonl',lines([run,said('Always use tabs.','u'),reply('ok','a'),stop]))),['subagent'])
  assert.deepEqual(await role('codex',file('cli.jsonl',lines([meta(root),said('Always use tabs.','u'),reply('ok','a'),stop]))),['user'])
  for (const [i,[extra,expected]] of [[{cli_version:'0.177.3',source:'vscode'},'subagent'],[{cli_version:'0.177.3',source:'vscode',thread_source:'user'},'user'],
    [{cli_version:'0.120.0',source:'vscode'},'user']].entries()) {
    const m = {...meta(root)}
    m.payload = {...m.payload,...extra}
    assert.deepEqual(await role('codex',file(`v${i}.jsonl`,lines([m,said('Always use tabs.','u'),reply('ok','a'),stop]))),[expected])
  }
  for (const [entrypoint,expected] of [['sdk-cli','subagent'],['sdk-ts','subagent'],['cli','user'],['claude-desktop','user']])
    assert.deepEqual(await role('claude',file(entrypoint+'.jsonl',lines([row(root,'user','Always use tabs.','u',{entrypoint}),row(root,'assistant','ok','a')]))),[expected])
})

test('no value leaves through a rule, a start message, a tool result, a personal rule or a packet',t => {
  const {binding,home} = fixture(t)
  const rule = `빌드 알림은 ${mail}로 보내고 키는 ${key}를 쓴다`, plain = '토큰은 쿠키에 넣지 않는다'
  const add = claim => withProject(binding,p => {
    const {proposal_id} = propose(p,{task_id:'T',request_id:claim.slice(0,5),kind:'preference',basis:'user_statement',claim,evidence_ids:[]})
    return approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
  })
  const id = add(rule), other = add(plain)
  const {handoff_id} = withProject(binding,p => handoff(p,{task_id:'T',request_id:'h',goal:`${mail} 알림`,plan:[`키 ${key} 바꾸기`],progress:key,next_action:mail,evidence_ids:[]}))
  promote(binding.project_id,id,rule)
  const out = JSON.stringify([withQuery(binding,p => [standingRules(p).instructions,openWork(p),resume(p,{}),recall(p,{query:'알림'})]),everywhere(),
    withProject(binding,p => prepare(p,[id,other,handoff_id]))])
  assert.ok(out.includes('빌드 알림은 [이메일 1]로 보내고 키는 [API 키 1]를 쓴다') && out.includes(plain))
  for (const f of readdirSync(home,{recursive:true}).map(f => join(home,String(f))).filter(f => statSync(f).isFile())) {
    const bytes = readFileSync(f)
    for (const value of [mail,key]) assert.ok(!bytes.includes(value) && !out.includes(value))
  }
})

test('a long Codex session that continues in a second file keeps both parts',async t => {
  const {binding,root,file,temp} = fixture(t)
  mkdirSync(join(temp,'codex'))
  const part = (name,base,text) => {
    const m = meta(root)
    m.payload = {...m.payload,...(base && {history_base:{thread_id:m.payload.id,end_ordinal_exclusive:base,end_byte_offset:9}})}
    return file('codex/'+name,lines([m,said(text,'u'+name),reply('네','a'+name),stop]))
  }
  part('1.jsonl',0,'첫 부분'); part('2.jsonl',17,'둘째 부분'); part('3.jsonl',40,'셋째 부분')
  const scope = file('scope.json',JSON.stringify([{source:'codex',root:join(temp,'codex')}]))
  enableSync(binding,scope,enableSync(binding,scope).digest)
  const run = await runSync(binding,{},'manual')
  assert.deepEqual([run.held,run.stored_sessions,spoken(binding).readable],[0,3,3])
  assert.deepEqual((await runSync(binding,{},'manual')).added_events,0)
})

// Store what an earlier release stored: the same events, with the text of some of them withheld.
async function old(binding,host,path,hide,host_text=[]) {
  const {batch,parser} = await readSource(binding,host,path)
  return storeSession(binding,{...batch,events:batch.events.map(e => hide(e.body ?? '') ? {...e,visibility:'protected'}
    : e.role==='system' ? {...e,role:'user',visibility:'public',body:'<task-notification>7</task-notification>'} : e)
    .concat(host_text.map((body,i) => ({project_id:binding.project_id,role:'user',visibility:'public',observed_at:batch.events[0].observed_at,event_id:'n'+i,body})))},parser).session_key
}

test('sessions stored without their text are read again once, and knowledge keeps its source',async t => {
  const {binding,root,file,home,temp} = fixture(t)
  const folder = join(home,'projects',binding.project_id)
  const session = (name,...turns) => {
    const m = meta(root)
    m.payload = {...m.payload,id:name}
    return file('codex/'+name+'.jsonl',lines([m,...turns.flatMap((text,i) => [said(text,name+i),reply('네 '+i,name+'a'+i)]),stop]))
  }
  mkdirSync(join(temp,'codex'))
  const lost = body => /토큰/.test(body)
  const first = session('one','토큰은 쿠키에 넣지 않는다','버튼은 amber'), second = session('two','평범한 말','토큰 이야기'), third = session('gone','토큰 원본 없음'),
    fourth = session('linked','설정은 JSON 으로 유지한다','토큰 앞쪽',...Array.from({length:40},(_,i) => i===36 ? '토큰 뒤쪽' : '말 '+i))
  const m = meta(root)
  m.payload = {...m.payload,id:'open'}
  const body = lines([m,said('토큰 열린 턴','o1'),reply('네','o2')])
  const fifth = file('codex/open.jsonl.zst',zstdCompressSync(Buffer.from(body)))
  const open = await old(binding,'codex',fifth,lost,['<task-notification>9</task-notification>'])
  const host_first = session('early','첫 말','<task-notification>7</task-notification>','끝 말')
  const early = await old(binding,'codex',host_first,lost)
  const scope = file('scope.json',JSON.stringify([{source:'codex',root:join(temp,'codex')}]))
  enableSync(binding,scope,enableSync(binding,scope).digest)
  const [one,two,gone,linked] = await Promise.all([first,second,third,fourth].map(f => old(binding,'codex',f,lost,
    f===first ? ['<task-notification>1</task-notification>','<task-notification>2</task-notification>'] : [])))
  assert.deepEqual([spoken(binding).said,spoken(binding).readable],[54,48])
  const range = {ranges:[{session_key:linked,first_seq:0,last_seq:0}],candidate:{kind:'decision',claim:'설정은 JSON 으로 유지한다'}}
  const {proposal_id} = derive(binding,'choice',range,derive(binding,'choice',range).digest)
  const p = autoReport({},true).projects.find(p => p.project_id===binding.project_id)
  assert.deepEqual([p.said,p.readable,p.unread],[54,48,{protected:6}])
  assert.ok(p.signals.some(s => s.includes('88.8%')))

  await runSync(binding,{},'manual')
  rmSync(third)
  assert.deepEqual((await refreshSessions(binding)).sort(),[one,two,linked,open,early].sort())
  const words = spoken(binding)
  assert.deepEqual([words.said,words.readable,words.missing.map(m => [m.session_key,m.seq]).sort()],[51,49,[[gone,0],[linked,2]].sort()])
  assert.equal(showSession(binding,linked,76,1).events[0].body,'토큰 뒤쪽')
  const wiki = withProject(binding,p => approve(p,proposal_id,review(p,proposal_id).digest)).wiki_id
  assert.deepEqual(withProject(binding,p => review(p,proposal_id).sources.map(s => [s.session_key,s.first_seq])),[[linked,0]])
  assert.ok(wiki)
  assert.deepEqual(showSession(binding,one).events.map(e => e.body),['토큰은 쿠키에 넣지 않는다','네 0','버튼은 amber','네 1'])
  assert.ok(!existsSync(join(folder,'sessions-before')))
  // The host's own text leaves an empty record, so later numbers do not move.
  const places = showSession(binding,early).events
  assert.deepEqual(places.map(e => [e.role,e.body]),[['user','첫 말'],['assistant','네 0'],['system',undefined],['assistant','네 1'],['user','끝 말'],['assistant','네 2']])
  assert.deepEqual(await refreshSessions(binding),[])
  // The next normal run finds nothing to add and no conflict.
  const again = await runSync(binding,{},'manual')
  assert.deepEqual([again.added_events,again.held],[0,0])
})
