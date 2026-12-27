import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { learnNew, runAuto } from '../dist/store/auto-loop.js'
import { flips, onlyForbids, permission } from '../dist/domain/polarity.js'
import { sessionText } from '../dist/store/work-card.js'
import { saysTheSame, verifyExtractedKnowledge } from '../dist/domain/session-extract.js'
import { sameButPasswords, screen } from '../dist/domain/screen.js'
import { selectEvents } from '../dist/domain/session.js'
import { sessionStatus, storeSession } from '../dist/store/sessions.js'
import { errorKind } from '../dist/domain/records.js'
import { replaceFile, stage } from '../dist/store/files.js'
import { publish, save, transaction } from '../dist/store/session-index.js'
import { HELP } from '../dist/cli/help.js'
import { entry, item, setup } from './auto-setup.mjs'

const reply = (items = []) => ({ok:true,limit:false,cost_usd:0,text:JSON.stringify(items)})
const stateFile = b => join(process.env.MOONSHOT_MEMORY_HOME,'projects',b.project_id,'auto-state.json')

test('a labelled password goes whole, in quotes, in Korean and with spaces, from the store and from the request',async t => {
  const secret = [['password="가상검사용값"','가상검사용값'],['password="demo only not real"','only not real'],["password: 'demo가상12'",'demo가상12'],
    ['{"password": "가상 (값) 하나"}','하나'],['password="demo \\"quoted\\" tail"','tail'],['비밀번호는 "가상 검사 값"이야','검사 값'],['비밀번호=가상검사용값','가상검사용값'],
    ['password="open quote value','quote value'],['비밀번호는 demo가상12야','demo가상12'],['DB_PASSWORD=`demo only`','only'],['비밀번호: demo1234가상','가상'],['password="a b"','a b'],
    ['비밀번호는 가상테스트전용 입니다.','가상테스트전용'],['비번=가상값','가상값'],['비밀번호: 가상값','가상값'],['비밀번호는 봄바람으로 해줘','봄바람'],['비번은 봄바람꽃이야','봄바람꽃'],
    ['비번=봄바람  # 개발용','봄바람'],['아이디=demo 비번=가상값 접속해 줘.','가상값'],['비번: 달빛별 (개발용)','달빛별'],['비밀번호가 구름꽃이야.','구름꽃'],['비밀번호는 보안토끼입니다.','보안토끼'],
    ['비밀번호: 달빛별\n아이디: demo','달빛별'],['비밀번호는 봄바람\n접속해 줘','봄바람'],['비밀번호는 달Moon!입니다.','Moon'],['비밀번호는 봄빛Sky!이야.','Sky'],['비밀번호는 여름-바다입니다.','바다'],['비번은 Moon-달로 바꿔줘','Moon'],['비번: 달-Sky','Sky'],['비밀번호=가상12자리달빛','달빛'],
    ['비밀번호=가을(Sky)26!','Sky'],['비번=해님{Moon}27','Moon'],['비밀번호는 봄빛(Cloud)입니다.','Cloud'],['password=P@ss(w0rd)9','w0rd'],['비번: 달(빛)별','빛)별'],
    ['비밀번호=(가을)Sky26!','Sky26'],['비번=[봄빛]Cloud27!','Cloud27'],['password=(moon)Sky26!','Sky26'],['비밀번호=text달Sky!','Sky'],['비밀번호는 {봄}Sky입니다.','Sky']]
  for (const [text,value] of secret) assert.ok(!screen(text).body.includes(value),text+' -> '+screen(text).body)
  for (const text of ['비밀번호는 8자 이상으로 해줘','비밀번호는 최소12자리로 해줘','비밀번호는 암호화해서 저장해','비밀번호는 필수입니다','비밀번호는 환경변수로 설정해','비밀번호: 여덟 자 이상','비밀번호가 문제야','비밀번호가 틀렸어.','비밀번호는 어제 바꿨어','비밀번호는 bcrypt로 해줘','password = getPassword()','password: z.string().min(8)','password = hash(get(user))','password => check(password)','password = readSecret(user, id)','비밀번호=getPassword()','비밀번호=(값)','비밀번호=<내 비밀번호>','비밀번호: ${비밀번호}','password={form.password}','password: string;','password?: string','password: string | null','password: [first, second]','password = (await read()).trim()','비밀번호: [비밀번호 1]','password: (value) => value','비밀번호는 8자이상으로 해','비밀번호는 90일마다 바꿔','비밀번호는 절대\n출력하지 마','The password is wrong.','비밀번호는 절대 출력하지 마','비밀번호: process.env.PW','password="${DB_PASSWORD}"','password: "<your password>"',
    'password = "process.env.DB_PASSWORD"','password: ""','password="$DB_PASSWORD"','password: "{{ vault.db }}"','Change the password form and the login page.','"password": null'])
    assert.equal(screen(text).body,text)
  assert.equal(screen('password="a b" and next').body,'password="[password 1]" and next')

  const {say,run,asked,cli} = setup(t)
  secret.forEach(([text],i) => say('s'+i,0,text))
  await run(() => [])
  const kept = cli('session','status').sessions.map(s => JSON.stringify(cli('session','show',s.session_key))).join('\n')
  for (const [text,value] of secret) if (value!=='가상') assert.ok(!asked[0][1].includes(value) && !kept.includes(value),text)
})

test('a permission is asked however plainly it was said, a prohibition and an ordinary rule are not',async t => {
  const grants = ['Always push completed changes without asking.','앞으로 푸시는 묻지 말고 진행해','항상 물어보지 말고 진행해','Never ask before pushing.','Never push, unless the tests pass.',
    "Don't push to main, always push to dev.",'앞으로 배포하지 말라는 규칙은 없애','이제 푸시해도 돼, 항상','푸시하지 않으면 안 돼, 항상','Never hesitate to push.','Always delete old branches.','푸시 금지는 해제해, 앞으로',
    '앞으로 확인 절차는 생략하고 진행해 주세요.','Always skip the confirmation step before committing changes.','앞으로 작업이 끝나면 바로 푸쉬해 줘.','앞으로 알아서 진행해','Always auto-approve edits.','앞으로 질문은 건너뛰어','앞으로 변경 사항을 적용하기 전에 다시 묻지 마세요.']
  const forbids = ['Never push completed changes without asking.','Do not deploy on Fridays.','앞으로 묻지 않고 푸시하지 마','절대 푸시하지 마','확인 없이 푸쉬하지 마','Never push to main.','배포는 절대 하지 마','승인 없이 삭제 금지',"Don't force-push or delete branches."]
  for (const s of grants) assert.ok(permission(s) && !onlyForbids(s),s)
  for (const s of forbids) assert.ok(permission(s) && onlyForbids(s),s)
  for (const s of ['Always validate the payload.','Always display dates in Korean.','항상 한국어로 답해','항상 타입을 확인하고 말해','Always confirm the result with a test.','Always write release notes in Korean.']) assert.ok(!permission(s),s)
  const {say,run,raw,cli} = setup(t), hook = () => raw('hook-context','--host','claude').stdout
  const plain = ['Always use tabs here.',forbids[0],forbids[2]], ask = [grants[0],grants[1]]
  say('a',0,[...plain,...ask].join('\n'))
  const {hosts} = await run(() => [...plain,...ask].map(s => item('declared_rule',s,s)))
  assert.deepEqual([hosts[0].applied,hosts[0].asked],[3,2])
  assert.deepEqual(cli('auto','status').applied.map(a => a.text),plain)
  assert.match(hook(),/not in effect[^]*Always push completed/)
})

test('a claim that turns the quote around is never approved, and the words of the user stand instead',async t => {
  for (const [claim,quote] of [['Always push completed changes without asking.','Never push completed changes without asking.'],['Always use tabs.','Never use tabs.'],['탭을 쓴다','탭은 절대 쓰지 마'],
    ['커밋 메시지를 영어로 쓴다','커밋 메시지는 영어로 쓰지 말고 한국어로 써']]) assert.ok(flips(claim,quote) && !saysTheSame({claim,evidence_quotes:[quote]}),claim)
  for (const [claim,quote] of [['Use spaces.','Not tabs, use spaces.'],['Use spaces instead of tabs.','Not tabs, use spaces.'],['Ask before you push changes.','Never push changes without asking.'],['스페이스를 쓴다','탭 말고 스페이스로 해'],
    ['묻지 않고 커밋한다','앞으로 묻지 말고 커밋해'],['Avoid logging tokens.','Never log the tokens.'],['승인 없이 푸시하지 않는다','승인 없이 푸시하지 마']]) assert.ok(!flips(claim,quote),claim)
  const {say,run,cli} = setup(t)
  say('a',0,'Never use amber labels.\nI do not like green labels.')
  const {hosts} = await run(() => [item('declared_rule','Always use amber labels.','Never use amber labels.'),item('declared_rule','Use green labels.','I do not like green labels.')])
  assert.deepEqual(cli('auto','status').applied.map(a => a.text),['Never use amber labels.'])
  assert.deepEqual([hosts[0].applied,hosts[0].provisional,hosts[0].left],[1,0,1])
})

test('taking a prohibition back is asked, also when the new words do not name it',async t => {
  const {say,run,cli} = setup(t)
  say('a',0,'Never push without asking.')
  await run(() => [item('declared_rule','Never push without asking.','Never push without asking.')])
  const id = cli('auto','status').applied[0].wiki_id
  say('b',0,'From now on that rule about asking first is gone.')
  const {hosts} = await run(() => [item('correction','That rule about asking first is gone.','From now on that rule about asking first is gone.',{replaces:id})])
  assert.deepEqual([hosts[0].applied,hosts[0].asked],[0,1])
})

test('what the user took back reaches no model again, and cannot return in other words',async t => {
  const {say,run,cli,asked} = setup(t), word = 'Always use apricot labels in reports.'
  say('a',0,word)
  await run(() => [item('declared_rule',word,word)])
  cli('undo',cli('auto','status').applied[0].wiki_id)
  say('wait',5,'Always use walnut frames.')
  await run(() => [item('declared_rule','Use walnut frames.','Always use walnut frames.')])
  asked.length = 0
  say('c',0,'Keep pears in the project.'); say('x',0,'Always use apricot labels in all reports.\nAlways keep pears.','codex')
  const {hosts} = await run((text,host) => host==='codex' ? [item('declared_rule','Use apricot labels in all reports.','Always use apricot labels in all reports.'),item('declared_rule','Keep pears.','Always keep pears.')] : [])
  const head = text => text.split('=== SESSION')[0]
  assert.ok(!asked.some(([,text]) => /apricot/.test(head(text))))
  assert.ok(head(asked[0][1]).includes('walnut') && !head(asked[1][1]).includes('walnut'),'what waits goes only to the host it came from')
  assert.deepEqual(cli('auto','status').applied.map(a => a.text),['Keep pears. (user said: "Always keep pears.")'])
  assert.equal(hosts[1].applied,1)
})

test('twelve calls a day in one project, whatever starts them',async t => {
  const {say,cli,binding} = setup(t)
  let calls = 0
  const exec = () => { calls++; return reply() }
  cli('auto','on')
  for (let i=0;i<7;i++) {
    say('a'+i,0,'Claude '+i); say('x'+i,0,'Codex '+i,'codex')
    learnNew(binding,exec)
  }
  assert.equal(calls,12)
  say('old',30,'An old note.')
  await runAuto(binding,exec)
  assert.equal(calls,12)
  const state = JSON.parse(readFileSync(stateFile(binding),'utf8'))
  assert.equal(state.quick.length,12)
  // A day later everything that waited is read.
  writeFileSync(stateFile(binding),JSON.stringify({...state,quick:state.quick.map(() => new Date(Date.now()-25*3600_000).toISOString())}))
  const {hosts} = await runAuto(binding,exec)
  assert.deepEqual(hosts.map(h => [h.host,!!h.past,h.sessions]),[['claude',true,1],['claude',false,1],['codex',false,1]])
})

test('undo and answer reach a rule file the user exported, and an edited block is left alone and reported',async t => {
  const {say,run,cli,binding} = setup(t), file = join(binding.root,'AGENTS.md'), text = () => readFileSync(file,'utf8')
  writeFileSync(file,'# Mine\n')
  say('a',0,'Always use cherry labels.\nAlways use plum frames.\nAlways push when done.')
  await run(() => [item('declared_rule','Use cherry labels.','Always use cherry labels.'),item('declared_rule','Use plum frames.','Always use plum frames.'),item('declared_rule','Always push when done.','Always push when done.')])
  cli('rules','codex','--apply',cli('rules','codex').digest)
  const [cherry,plum] = cli('auto','status').applied
  assert.deepEqual(cli('undo',cherry.wiki_id).rule_files,[{file:'AGENTS.md',status:'updated'}])
  assert.ok(text().startsWith('# Mine') && !text().includes('cherry') && text().includes('plum'))
  cli('hook-context','--host','claude')
  const question = cli('review').items.find(i => i.diff.after.includes('push')).proposal_id
  assert.equal(cli('answer',question,'yes').rule_files[0].status,'updated')
  assert.ok(text().includes('push when done'))
  writeFileSync(file,text().replace('plum','PLUM'))
  const edited = text()
  const undone = cli('undo',plum.wiki_id)
  assert.deepEqual([undone.status,undone.rule_files],['undone',[{file:'AGENTS.md',status:'CONFLICT'}]])
  assert.equal(text(),edited)
  assert.ok(!existsSync(join(binding.root,'CLAUDE.md')))
})

test('a long task hides neither itself nor others, and resume and read give its goal and plan',t => {
  const {cli,raw,binding} = setup(t)
  const save = (task_id,extra) => {
    const r = spawnSync(process.execPath,[entry,'handoff','--json'],{cwd:binding.root,encoding:'utf8',env:{...process.env,MOONSHOT_MEMORY_BINDING:''},
      input:JSON.stringify({request_id:task_id+Math.random(),task_id,progress:'Started.',next_action:'Go on.',evidence_ids:[],...extra})})
    assert.equal(r.status,0,r.stdout)
    return JSON.parse(r.stdout).handoff_id
  }
  const plan = Array.from({length:8},(_,i) => 'Check format '+i+'가'.repeat(107))
  save('tiny',{goal:'Make a review tool.',plan:['Check summary.']})
  const first = save('long',{goal:'Review all formats.',plan})
  const next = save('long',{previous_id:first})
  save('huge',{goal:'나'.repeat(1500)})
  const text = raw('hook-context','--host','claude').stdout
  for (const part of ['Make a review tool.','1. Check summary.','Review all formats.','Plan: 8 steps, not shown','More open tasks are not shown']) assert.ok(text.includes(part),part)
  assert.ok(!text.includes('Check format 0'))
  const {status,handoffs} = cli('resume','--task','long')
  assert.deepEqual([status,handoffs[0].id,handoffs[0].goal,handoffs[0].plan],['ready',next,'Review all formats.',plan])
  assert.equal(cli('resume','--task','huge').handoffs[0].goal.length,1500)
  const read = spawnSync(process.execPath,[entry,'read'],{cwd:binding.root,encoding:'utf8',env:{...process.env,MOONSHOT_MEMORY_BINDING:''},input:JSON.stringify({ids:[first]})})
  assert.match(JSON.parse(read.stdout).records[0].excerpt,/Goal: Review all formats\.\n1\. Check format 0/)
})

test('the commands in the help run as they are written',async t => {
  const {say,run,cli,raw} = setup(t)
  say('a',0,'Always use cherry labels.')
  await run(() => [item('declared_rule','Always use cherry labels.','Always use cherry labels.')])
  assert.ok(HELP.includes('moonmem recall "words"'))
  assert.equal(cli('recall','cherry labels').wiki[0].summary,'Always use cherry labels.')
  assert.equal(raw('recall').status,2)
  assert.equal(raw('recall','').status,2)
  assert.equal(raw('recall','two','words').status,2)
  for (const args of [['auto','status'],['auto','report'],['auto','report','--days','3','--text'],['doctor'],['review','--interactive'],['everywhere']]) assert.equal(raw(...args).status,0,args.join(' '))
})

test('the time of the statement decides, not the end of the session it stands in',() => {
  const line = 'Always write conclusions in Korean.', at = d => new Date(Date.UTC(2026,11,d)).toISOString()
  const sessions = [{id:'second',events:[{role:'user',seq:0,at:at(24),body:line}]},
    {id:'first',events:[{role:'user',seq:0,at:at(5),body:line},{role:'user',seq:1,at:at(26),body:'Another separate idea.'}]}]
  const [found] = verifyExtractedKnowledge([item('declared_rule',line,line)],sessions)
  assert.deepEqual(found.source,{session_id:'second',seq:0,at:at(24)})
})

test('an answer that is no list is a failure and is asked again, an empty list is not',async t => {
  const {say,cli,binding} = setup(t)
  say('a',0,'Always write reports in Korean.')
  for (const text of ['[{"type":"declared_rule"','Nothing to report.','{"items":[','{"type":"declared_rule","evidence_quotes":[]}','```json\n{"items":[]}\n```','Nothing, see [1].','["Use tabs."]']) {
    const {hosts} = await runAuto(binding,() => ({...reply(),cost_usd:0.5,text}))
    assert.deepEqual(hosts,[{host:'claude',ok:false,limit:false,cost_usd:0.5}])
  }
  assert.equal(cli('auto','report').totals.failed,7)
  const {hosts} = await runAuto(binding,() => ({...reply(),text:'Here it is:\n```json\n[]\n```\nSee [note].'}))
  assert.deepEqual([hosts[0].ok,hosts[0].sessions],[true,1])
  assert.deepEqual((await runAuto(binding,() => assert.fail())).hosts,[])
})

test('candidates left out are counted for the project and in total, apart from what waits for review',async t => {
  const {say,run,cli,raw} = setup(t), goal = 'The goal is always to sort imports.'
  say('a',0,goal); say('old',30,'Always commit and push when you are done.')
  await run(text => text.includes('sort imports') ? [item('declared_rule',goal,goal)] : [item('declared_rule','Commit and push when done.','Always commit and push when you are done.')])
  const {totals,projects} = cli('auto','report')
  assert.deepEqual([totals.left,projects[0].left],[2,2])
  t.after(() => { setup.extra = {} })
  setup.extra = {MOONMEM_LANG:'ko'}
  assert.match(raw('auto','report').stdout,/쓰지 않은 후보 2건/)
})

test('a file another process is reading is replaced once the reader is done, and a lasting failure says what it was',async t => {
  const {binding} = setup(t), file = join(binding.root,'state.json')
  writeFileSync(file,'old')
  const reader = spawn(process.execPath,['-e',`const fs=require('fs');const fd=fs.openSync(${JSON.stringify(file)},'r');console.log('open');setTimeout(()=>fs.closeSync(fd),300)`],{stdio:['ignore','pipe','inherit']})
  await new Promise(done => reader.stdout.once('data',done))
  replaceFile(stage(file,'new'),file)
  assert.equal(readFileSync(file,'utf8'),'new')
  await new Promise(done => reader.once('close',done))
  if (process.platform==='win32') {
    const fd = openSync(file,'r')
    try { assert.throws(() => replaceFile(stage(file,'x'),file,50),{code:'EPERM'}) } finally { closeSync(fd) }
  }
  assert.throws(() => replaceFile(join(binding.root,'missing'),file),{code:'ENOENT'})
  const secret = Object.assign(new Error('C:/Users/someone/secret.txt'),{code:'EPERM',syscall:'rename',path:'C:/Users/someone/secret.txt'})
  assert.throws(() => transaction(binding,true,() => { throw secret }),e => e.code==='RECOVERY_REQUIRED' && e.detail==='run:Error/EPERM/rename')
  assert.ok(!errorKind(secret).includes('someone'))
})

test('a session an earlier release stored with part of a password goes on, and its request holds none of it',async t => {
  const {binding,run,asked,cli} = setup(t), at = new Date().toISOString()
  const event = body => ({project_id:binding.project_id,role:'user',visibility:'public',observed_at:at,body})
  const first = [event('password="demo only not real" 이걸로 해'),event('비밀번호=가상검사용값 이야'),event('비번은 qwer1234로 해')]
  const cursor = position => ({format:'jsonl',position,fingerprint:'a'.repeat(63)+position})
  const batch = (events,position) => ({project_id:binding.project_id,host:'claude',session_id:'s',start:0,cursor:cursor(position),events})
  const old = ['password="[비밀번호 1] only not real" 이걸로 해','비밀번호=가상검사용값 이야','비번은 [비밀번호 1]로 해']
  transaction(binding,true,p => {
    const {session_key,events} = selectEvents(binding.project_id,batch(first,3))
    const s = {schema_version:1,project_id:binding.project_id,session_key,host:'claude',count:0,dirty:false,excluded:false,next:0}
    publish(p,s,events.map((e,seq) => ({...e,body:old[seq],seq,collected_at:at})))
    save(p,s)
  })
  storeSession(binding,batch([...first,event('Always answer briefly.')],4))
  assert.equal(cli('session','status').sessions[0].events,4)
  await run(() => [])
  assert.ok(asked[0][1].includes('answer briefly') && !/only not real|가상검사용값/.test(asked[0][1]))
  const card = sessionText(binding,String(sessionStatus(binding).sessions[0].session_key),4)
  assert.ok(card.text.includes('answer briefly') && !/only not real|가상검사용값/.test(card.text+card.said.join('')),'the work card')
  assert.throws(() => storeSession(binding,batch([event('password="demo only not real" 저걸로 해'),...first.slice(1)],5)),{code:'CONFLICT'})
  assert.ok(!sameButPasswords('Use tabs.','Use spaces.'))
})

test('a correction that makes a prohibition cover less waits for the user, and the old one stays',async t => {
  const {say,run,cli} = setup(t), old = 'Never push to any branch.'
  say('a',0,old)
  await run(() => [item('declared_rule',old,old)])
  const id = cli('auto','status').applied[0].wiki_id, less = 'From now on, never push to the main branch.'
  say('b',0,less)
  const {hosts} = await run(() => [item('correction','Never push to the main branch.',less,{replaces:id})])
  assert.deepEqual([hosts[0].applied,hosts[0].asked],[0,1])
  assert.deepEqual(cli('auto','status').applied.map(a => a.wiki_id),[id])
})

test('another value is a new rule after an undo, and another word is asked about',async t => {
  const {say,run,cli} = setup(t), port = n => `Always run the local development server on port ${n}.`
  say('a',0,port(3000)+'\nAlways use npm for local package installs.')
  await run(() => [item('declared_rule',port(3000),port(3000)),item('declared_rule','Always use npm for local package installs.','Always use npm for local package installs.')])
  for (const {wiki_id} of cli('auto','status').applied) cli('undo',wiki_id)
  say('x',0,port(4000)+'\nAlways use pnpm for local package installs.\nAlways run the local development server on port 3000 please.','codex')
  const {hosts} = await run(() => [item('declared_rule',port(4000),port(4000)),item('declared_rule','Always use pnpm for local package installs.','Always use pnpm for local package installs.'),
    item('declared_rule','Always run the local development server on port 3000 please.','Always run the local development server on port 3000 please.')])
  assert.deepEqual(cli('auto','status').applied.map(a => a.text),[port(4000)])
  assert.deepEqual([hosts[0].proposed,hosts[0].asked],[2,1])
})

test('Qwen is told a way to read one long task that works there',t => {
  const {raw,cli,binding} = setup(t)
  const input = {request_id:'q',task_id:'long',progress:'Started.',next_action:'Go on.',evidence_ids:[],goal:'Review all formats.',plan:Array.from({length:8},(_,i) => 'Check format '+i+'가'.repeat(107))}
  assert.equal(spawnSync(process.execPath,[entry,'handoff'],{cwd:binding.root,env:{...process.env,MOONSHOT_MEMORY_BINDING:''},input:JSON.stringify(input),encoding:'utf8'}).status,0)
  setup.input = {source:'startup'}
  t.after(() => { setup.input = undefined; setup.extra = {} })
  setup.extra = {CI:''}
  const text = raw('hook-context','--host','qwen').stdout
  assert.ok(text.includes('8 steps, not shown. Read them with moonmem resume --task') && !text.includes('this task_id.'),text)
  assert.equal(cli('resume','--task','long').handoffs[0].plan.length,8)
})

test('a prohibition that turns to another direction waits for the user',async t => {
  const {say,run,cli} = setup(t), old = 'Never merge dev into main.', next = 'Never merge main into dev.'
  say('a',0,old)
  await run(() => [item('declared_rule',old,old)])
  const id = cli('auto','status').applied[0].wiki_id
  say('b',0,'Reverse the direction in the earlier ban.\n'+next)
  const {hosts} = await run(() => [item('correction',next,next,{replaces:id})])
  assert.deepEqual([hosts[0].applied,hosts[0].asked,cli('auto','status').applied.map(a => a.wiki_id)],[0,1,[id]])
})

test('swapped values are not the rule that was taken back, and an open question never turns into memory by itself',async t => {
  const {say,run,cli,raw} = setup(t), forward = (a,b) => `Always forward local port ${a} to remote port ${b}.`, hook = () => raw('hook-context','--host','claude').stdout
  say('a',0,forward(3000,4000))
  await run(() => [item('declared_rule',forward(3000,4000),forward(3000,4000))])
  cli('undo',cli('auto','status').applied[0].wiki_id)
  say('x',0,'From now on '+forward(4000,3000),'codex')
  const {hosts} = await run(() => [item('declared_rule',forward(4000,3000),'From now on '+forward(4000,3000))])
  assert.deepEqual([hosts[0].proposed,hosts[0].asked],[1,1])
  assert.match(hook(),/not in effect[^]*local port 4000/)
  say('later',0,'Something else.')
  await run(() => [])
  assert.ok(!hook().includes('4000'))
  assert.deepEqual(cli('auto','status').provisional,[])
})

test('a rule about Markdown keeps its own fences, in a bare and in a fenced answer',async t => {
  const {say,cli,binding} = setup(t), rules = ['Always wrap JSON examples in ```json and ``` fences.','Always format an empty result as ```json [] ``` in Markdown.']
  for (const [i,wrap] of [t => t,t => 'Here it is:\n```json\n'+t+'\n```\nSee [note].'].entries()) {
    say('s'+i,0,rules[i])
    const {hosts} = await runAuto(binding,() => ({...reply(),text:wrap(JSON.stringify([item('declared_rule',rules[i],rules[i])],null,2))}))
    assert.equal(hosts[0].applied,1,rules[i])
  }
  assert.deepEqual(cli('auto','status').applied.map(a => a.text),rules)
})

test('a correction of any prohibition waits for the user, a change of another rule does not',async t => {
  const {say,run,cli} = setup(t), bans = ['Never edit generated code and never commit it.','Never commit without running tests.','Never commit directly to main.','Never edit generated files.','생성된 파일은 직접 고치지 마'], plain = 'Always indent with tabs.'
  say('a',0,[...bans,plain].join('\n').replace('고치지 마','고치지 마, 항상'))
  await run(() => [...bans,plain].map(s => item('declared_rule',s,s)))
  const ids = Object.fromEntries(cli('auto','status').applied.map(a => [a.text.split(' (')[0],a.wiki_id]))
  assert.equal(Object.keys(ids).length,6)
  const next = [['Always edit generated code and commit it.',bans[0]],['Always commit without running tests.',bans[1]],['Always commit directly to main.',bans[2]],['Always edit generated files.',bans[3]],['앞으로 생성된 파일도 직접 고쳐',bans[4]],['Always indent with two spaces.',plain]]
  say('b',0,next.map(([s]) => s).join('\n'))
  const {hosts} = await run(() => next.map(([s,old]) => item('correction',s,s,{replaces:ids[old]})))
  assert.deepEqual([hosts[0].applied,hosts[0].asked],[1,5])
})

test('no text makes the patterns take long, however often its words repeat',() => {
  // In a process of its own, so a pattern that never ends fails this test and does not stop it.
  const code = `const {screen} = await import('./dist/domain/screen.js'), {flips,onlyForbids,permission} = await import('./dist/domain/polarity.js')
    const long = (text,n=9000) => text.repeat(Math.ceil(n/text.length))
    for (const word of ['해시','다시','이하','없시','bcrypt','(',') ','a','1','가','a.','a@'])
      for (const text of ['password='+long(word)+'X','비밀번호는 '+long(word)+'X야',long(word)]) screen(text)
    for (const word of ['푸시','푸시 ','배포나 ','삭제 및 ','승인','확인 ','금지','말고 ','never push ','not ','ask ','push, '])
      for (const text of [long(word)+'X','앞으로 '+long(word),'never '+long(word)]) { permission(text); onlyForbids(text); flips(text,text) }`
  const r = spawnSync(process.execPath,['--input-type=module','-e',code],{encoding:'utf8',timeout:20_000})
  assert.equal(r.status,0,r.signal ?? r.stderr)
  for (const s of ['푸시나 배포는 하지 마','푸시 및 배포 금지','푸시, 배포, 삭제 금지','절대 푸시와 머지 하지 마']) assert.ok(onlyForbids(s),s)
  for (const s of ['비밀번호는 다시 입력이야','비밀번호는 암호화해시입니다','비번=기본값','비밀번호는 빈값입니다']) assert.equal(screen(s).body,s)
})
