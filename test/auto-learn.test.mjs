import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { autoOn, learnNew, runAuto, startAuto } from '../dist/store/auto-loop.js'
import { withQuery } from '../dist/store/recall-index.js'
import { standingRules } from '../dist/retrieval/standing-rules.js'
import { commandHint } from '../dist/cli/help.js'
import { entry, item, setup } from './auto-setup.mjs'

test('each host sees only its own sessions, and only what is new',async t => {
  const {say,run,asked} = setup(t)
  say('a',0,'Claude talk one.'); say('x',0,'Codex talk one.','codex'); say('q',0,'Qwen talk.','qwen')
  await run(() => [])
  assert.deepEqual(asked.map(([host]) => host),['claude','codex'])
  assert.ok(asked[0][1].includes('Claude talk one.') && !/Codex talk|Qwen talk/.test(asked[0][1]))
  assert.ok(asked[1][1].includes('Codex talk one.') && !/Claude talk|Qwen talk/.test(asked[1][1]))
  await run(() => [])
  assert.equal(asked.length,2)
  say('b',0,'Claude talk two.')
  await run(() => [])
  assert.equal(asked.length,3)
  assert.ok(asked[2][1].includes('Claude talk two.') && !asked[2][1].includes('Claude talk one.'))
})

test('the newest 20 sessions go first and the remaining five go exactly once',async t => {
  const {say,run,asked} = setup(t)
  const messages = Array.from({length:25},(_,i) => 'Message '+i)
  messages.forEach((body,i) => say('s'+i,i/2,body))
  await run(() => [])
  await run(() => [])
  assert.deepEqual(asked.map(([,text]) => text.match(/Message \d+/g)),
    [messages.slice(0,20).reverse(),messages.slice(20).reverse()])
  assert.deepEqual((await run(() => [])).hosts,[])
})

test('sessions without user text take no slot and are marked only when reached',async t => {
  const {say,run,asked} = setup(t)
  say('new',0,'Assistant only.','claude',0,'assistant')
  for (let i=1;i<=20;i++) say('s'+i,i/2,'Message '+i)
  say('old',11,'Older assistant.','claude',0,'assistant')
  assert.equal((await run(() => [])).hosts[0].sessions,20)
  assert.deepEqual((await run(() => [])).hosts.map(h => h.sessions),[0])
  assert.deepEqual((await run(() => [])).hosts,[])
  assert.equal(asked.length,1)
})

test('events added while the host runs are sent next time',async t => {
  const {say,run,asked} = setup(t)
  say('a',0,'First message.')
  await run(() => {
    say('a',0,'Later message.','claude',1)
    return []
  })
  await run(() => [])
  assert.deepEqual(asked.map(([,text]) => text.match(/\[USER\] .+/g)),[['[USER] First message.'],['[USER] Later message.']])
  assert.deepEqual((await run(() => [])).hosts,[])
})

test('the report counts what was applied, undone and answered in every project, without quoting it',async t => {
  const {raw,cli,binding,say,run} = setup(t), hook = () => raw('hook-context','--host','claude').stdout
  say('a',0,'Always use tabs here.'); say('b',0,'Always sort imports.'); say('c',5,'Never deploy the amber banner.')
  await run(() => [item('declared_rule','Use tabs.','Always use tabs here.'),item('declared_rule','Sort imports.','Always sort imports.'),
    item('declared_rule','Never deploy the amber banner.','Never deploy the amber banner.')])
  const question = /^- \[([0-9a-f-]{36})\] Never deploy/m.exec(hook())[1]
  cli('undo',cli('auto','status').applied[0].wiki_id)
  cli('answer',question,'yes')
  say('d',0,'Another talk.')
  await runAuto(binding,() => ({ok:false,limit:true,text:'',cost_usd:0,reason:'limit'}))
  assert.equal(cli('auto','note','It forgot my port.').project_id,binding.project_id)
  const {totals,projects,notes} = cli('auto','report')
  assert.deepEqual(totals,{said:4,readable:4,by_agents:0,applied:2,undone:1,provisional:0,cards:0,asked:1,left:0,yes:1,no:0,runs:2,failed:1,sessions_read:3,active_days:1})
  assert.deepEqual([projects.length,projects[0].starts,projects[0].rules,notes[0].text],[1,{claude:1},2,'It forgot my port.'])
  assert.equal(projects[0].signals.length,2)
  setup.extra = {MOONMEM_LANG:'ko'}
  t.after(() => { setup.extra = {} })
  const plain = raw('auto','report').stdout
  assert.ok(plain.includes('자동 적용 2건 중 되돌림 1건') && plain.includes('It forgot my port.') && !/tabs|imports|amber/.test(plain))
  assert.match(raw('auto','report','--text').stdout,/\+ Always sort imports[^]*되돌림: Always use tabs here/)
  setup.extra = {MOONMEM_LANG:'en'}
  const english = raw('auto','report','--text').stdout
  assert.ok(english.includes('Rules learned 2, undone 1') && !/[가-힣]/.test(english))
  // An unattended start is not use.
  setup.extra = {CLAUDE_CODE_SESSION_ATTENDED:'0'}
  hook()
  setup.extra = {}
  assert.deepEqual(cli('auto','report').projects[0].starts,{claude:1})
  assert.equal(raw('auto','report','--days','x').status,2)
})

test('the report says when sessions start but the daily run never happens',t => {
  const {cli,binding} = setup(t), log = join(process.env.MOONSHOT_MEMORY_HOME,'projects',binding.project_id,'auto-log.jsonl')
  const signals = () => cli('auto','report').projects[0].signals
  mkdirSync(join(log,'..'),{recursive:true})
  const line = (type,hours) => JSON.stringify({at:new Date(Date.now()-hours*3600_000).toISOString(),type,host:'claude',hosts:[]})+'\n'
  writeFileSync(log,line('start',2))
  assert.deepEqual(signals(),[],'off')
  cli('auto','on')
  assert.equal(signals().length,1)
  writeFileSync(log,line('run',20)+line('start',2))
  assert.deepEqual(signals(),[],'less than a day after the last run')
  writeFileSync(log,line('run',30)+line('start',2)+'broken line\n')
  assert.equal(signals().length,1)
})

test('it is off until turned on, and a failed run is not marked as read',async t => {
  const {cli,binding,say,run} = setup(t)
  assert.equal(autoOn(),false)
  const keep = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  assert.equal(startAuto(binding,'missing.js'),false)
  process.env.NODE_TEST_CONTEXT = keep ?? ''
  cli('auto','on')
  assert.equal(cli('auto','status').due,true)
  assert.equal(cli('auto','off').auto,false)
  say('a',0,'Always use tabs here.')
  const failed = await runAuto(binding,() => ({ok:false,limit:true,text:'',cost_usd:0,reason:'limit'}))
  assert.deepEqual(failed.hosts,[{host:'claude',ok:false,limit:true}])
  const later = await run(() => [item('declared_rule','Use tabs.','Always use tabs here.')])
  assert.equal(later.hosts[0].applied,1)
})

test('what the user says holds in the next session, and only new, recent words are sent for it',async t => {
  const {raw,cli,binding,say} = setup(t), asked = []
  const learn = (answer,ok=true) => learnNew(binding,(host,system,transcript) => {
    asked.push(transcript)
    return {ok,limit:!ok,cost_usd:0,text:JSON.stringify(answer)}
  })
  say('a',0,'Always use tabs here.'); say('old',5,'Always sort imports.')
  assert.equal(learn([]).reason,'disabled')
  cli('auto','on')
  assert.equal(learn([item('declared_rule','Use tabs.','Always use tabs here.')]).hosts[0].applied,1)
  assert.ok(asked[0].includes('use tabs') && !asked[0].includes('sort imports'),'older sessions wait for the daily run')
  assert.match(raw('hook-context','--host','claude').stdout,/Newly remembered[^]*Always use tabs here\./)
  assert.deepEqual([learn([]).reason,asked.length],['nothing new',1])
  // It collects nothing, so the daily run is still due and still missing.
  const log = join(process.env.MOONSHOT_MEMORY_HOME,'projects',binding.project_id,'auto-log.jsonl')
  writeFileSync(log,readFileSync(log,'utf8')+JSON.stringify({at:new Date(Date.now()-7200_000).toISOString(),type:'start',host:'claude'})+'\n')
  assert.deepEqual([cli('auto','status').due,cli('auto','report').projects[0].signals.length],[true,1])
  // Only what was added is sent. A session without a word of the user costs no call.
  say('a',0,'Never use amber.','claude',1); say('quiet',0,'Agent only.','claude',0,'assistant')
  learn([])
  assert.ok(asked[1].includes('Never use amber') && !asked[1].includes('[USER] Always use tabs'))
  // A refused call is not repeated at the next look, and what it did not read is not lost.
  say('b',0,'Always answer briefly.')
  assert.equal(learn([],false).hosts[0].limit,true)
  assert.deepEqual([learn([]).reason,asked.length],['enough for now',3])
  await runAuto(binding,(host,system,transcript) => { asked.push(transcript); return {ok:true,limit:false,cost_usd:0,text:'[]'} })
  assert.ok(asked[3].includes('answer briefly') && asked[3].includes('sort imports'))
})

test('a day has a limit of calls, and an error does not come back at the next look',t => {
  const {cli,binding,say} = setup(t), file = join(process.env.MOONSHOT_MEMORY_HOME,'projects',binding.project_id,'auto-state.json')
  cli('auto','on')
  say('a',0,'Always use tabs here.')
  assert.throws(() => learnNew(binding,() => { throw Error('broken') }),/broken/)
  assert.equal(learnNew(binding,() => assert.fail()).reason,'enough for now')
  const state = JSON.parse(readFileSync(file,'utf8'))
  assert.equal(state.quick.length,1)
  writeFileSync(file,JSON.stringify({...state,quick_wait:undefined,quick:Array(12).fill(new Date().toISOString())}))
  assert.equal(learnNew(binding,() => assert.fail()).reason,'enough for now')
  writeFileSync(file,JSON.stringify({...state,quick_wait:undefined,quick:Array(12).fill(new Date(Date.now()-25*3600_000).toISOString())}))
  assert.equal(learnNew(binding,() => ({ok:true,limit:false,cost_usd:0,text:'[]'})).ran,true)
})

test('with automatic learning on, a proposal of an agent is counted in the report and is no chore of every session',t => {
  const {raw,cli,binding} = setup(t)
  spawnSync(process.execPath,[entry,'propose','--json'],{cwd:binding.root,encoding:'utf8',
    input:JSON.stringify({request_id:'r',task_id:'t',kind:'preference',basis:'user_statement',claim:'Use tabs.',evidence_ids:[]})})
  assert.match(withQuery(binding,p => standingRules(p))?.instructions,/review --interactive/)
  assert.equal(withQuery(binding,p => standingRules(p,false)),undefined)
  assert.equal(cli('auto','report').projects[0].waiting,1)
})

test('an agent whose PATH finds no command or an older release is told what to run',t => {
  const {raw,cli} = setup(t), home = process.env.MOONSHOT_MEMORY_HOME, name = process.platform==='win32' ? 'moonmem.cmd' : 'moonmem'
  assert.equal(commandHint(entry,''),'','nothing is installed')
  cli('hook-config','claude')
  const other = join(home,'../other'), sep = process.platform==='win32' ? ';' : ':'
  mkdirSync(other); writeFileSync(join(other,name),'')
  const hint = path => commandHint(entry,path)
  assert.match(hint(''),/run node ".*\/bin\/moonmem\.mjs" wherever/)
  assert.ok(hint([other,join(home,'bin')].join(sep)))
  assert.equal(hint([join(home,'bin'),other].join(sep)),'')
  const run = spawnSync(process.execPath,[/node "(.*)" wherever/.exec(hint(other))[1],'--version'],{encoding:'utf8'})
  assert.match(run.stdout,/^\d+\.\d+\.\d+\s*$/)
  assert.ok(raw('--help').stdout.includes('moonmem install') && raw().stdout.includes('moonmem undo ID'))
})
