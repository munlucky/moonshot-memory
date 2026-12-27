import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAuto } from '../dist/store/auto-loop.js'
import { item, lines, setup } from './auto-setup.mjs'

test('temporary memory has its own section after the rules, five items at most, newest first, until it ends or the user objects',async t => {
  const {raw,cli,say,run} = setup(t), hook = (host='claude') => raw('hook-context','--host',host).stdout
  // A CI run counts as one that nobody reads.
  t.after(() => { setup.extra = {} })
  setup.extra = {CI:''}
  const words = ['amber banners','green footers','purple links','narrow tables','round buttons','large titles','short menus']
  say('rule',0,'Always use tabs here.')
  words.forEach((w,i) => say('s'+i,i+1,`Not that, I want ${w}.`))
  await run(() => [item('declared_rule','Use tabs.','Always use tabs here.'),...words.map(w => item('correction',`Make ${w}.`,`Not that, I want ${w}.`))])
  const text = hook()
  assert.ok(text.indexOf('Always use tabs here.')<text.indexOf('Unconfirmed temporary memory (미확인 임시 기억)'))
  assert.match(text,/The current code, the repository SOT, the approved rules and what the user says now always come first\./)
  assert.match(text,/"아니야"[^\n]*moonmem undo ID/)
  const shown = lines(text)
  assert.deepEqual(shown.map(([,l]) => l.split(' (')[0]),words.slice(0,5).map(w => `Make ${w}.`))
  assert.ok(!raw('hook-context').stdout.includes('temporary memory'),'a manual look and a program get only rules')
  for (const host of ['codex','agy','qwen']) assert.ok(hook(host).includes('Make amber banners.') && Buffer.byteLength(hook(host))<7000,host)

  // No makes room for the next one and never comes back. Yes makes a rule.
  cli('undo',shown[0][0])
  cli('answer',shown[1][0],'yes')
  const next = hook()
  assert.ok(next.indexOf('Make green footers.')<next.indexOf('Unconfirmed') && !next.includes('amber'))
  assert.deepEqual(lines(next).map(([,l]) => l.split(' (')[0]),words.slice(2).map(w => `Make ${w}.`))
  say('again',0,'Not that, I want amber banners.')
  await run(() => [item('correction','Make amber banners.','Not that, I want amber banners.')])
  assert.ok(!hook().includes('Make amber banners.'))

  // After its end it is gone, and a new statement of the user counts again.
  const file = join(process.env.MOONSHOT_MEMORY_HOME,'projects',cli('status').project_id,'auto-state.json')
  const state = JSON.parse(readFileSync(file,'utf8')), days = state.provisional.map(i => (Date.parse(i.until)-Date.now())/86400_000)
  assert.ok(days.every(d => d>14 && d<=28))
  writeFileSync(file,JSON.stringify({...state,provisional:state.provisional.map(i => ({...i,until:new Date(Date.now()-1).toISOString()}))}))
  assert.ok(!hook().includes('Unconfirmed') && hook().includes('Make green footers.'))
  say('later',0,'Not that, I want purple links.')
  let known
  await run(transcript => { known = transcript; return [item('correction','Make purple links.','Not that, I want purple links.')] })
  assert.ok(!known.split('[/ALREADY KNOWN]')[0].includes('purple') && !known.includes('amber'),'what the user took back is not sent again')
  assert.deepEqual(lines(hook()).map(([,l]) => l.split(' (')[0]),['Make purple links.'])
})

test('what is said about the code never becomes temporary memory, also when it is new',async t => {
  const {raw,cli,say,run} = setup(t)
  say('a',1,'Resume now goes through `ensureWorkerPhase` and restores the slice.'); say('b',1,'Not that, answer in one paragraph.')
  await run(() => [item('choice','Resume goes through `ensureWorkerPhase`.','Resume now goes through `ensureWorkerPhase` and restores the slice.'),
    item('correction','Answer in one paragraph.','Not that, answer in one paragraph.')])
  assert.deepEqual(cli('auto','status').provisional.map(i => i.text.split(' (')[0]),['Answer in one paragraph.'])
  assert.ok(!/ensureWorker|not in effect/.test(raw('hook-context','--host','claude').stdout))
})

test('old sessions teach only how the user works, the latest statement wins, and they are read once',async t => {
  const {raw,cli,binding,say} = setup(t), prompts = []
  const run = answer => runAuto(binding,(host,system,transcript) => {
    prompts.push([system.includes('THESE SESSIONS ARE OLD'),transcript])
    return {ok:true,limit:false,cost_usd:0,text:JSON.stringify(answer(system.includes('THESE SESSIONS ARE OLD')))}
  })
  say('now',0,'Always use tabs here.')
  say('o1',60,'Always answer me in English.'); say('o2',40,'Never answer me in English.')
  say('o3',50,'Always keep prices in priceTable.ts.'); say('o4',45,'Use SQLite because it is one file.')
  say('o5',44,'The goal is a faster search, always.'); say('o6',43,'Always show me the test result first.')
  say('o7',42,'Finish this to the end.'); say('o8',41,'Always commit and push when you are done.')
  say('o9',41,'Always use [$fast](C:/skills/fast/SKILL.md) for this.')
  const old = [item('declared_rule','Answer in English.','Always answer me in English.'),item('declared_rule','Never answer in English.','Never answer me in English.'),
    item('declared_rule','Keep prices in priceTable.ts.','Always keep prices in priceTable.ts.'),item('choice','Use SQLite.','Use SQLite because it is one file.'),
    item('declared_rule','Make search faster.','The goal is a faster search, always.'),item('declared_rule','Show the test result first.','Always show me the test result first.'),
    item('declared_rule','Finish work to the end.','Finish this to the end.'),item('declared_rule','Commit and push when done.','Always commit and push when you are done.'),
    item('declared_rule','Use the fast skill.','Always use [$fast](C:/skills/fast/SKILL.md) for this.')]
  const {hosts} = await run(past => past ? old : [item('declared_rule','Use tabs.','Always use tabs here.')])
  assert.deepEqual(prompts.map(([past,text]) => [past,text.includes('[USER] Always answer me in English'),text.includes('tabs here')]),[[true,true,false],[false,false,true]])
  assert.deepEqual(hosts.map(h => [!!h.past,h.sessions,h.applied,h.asked]),[[true,9,undefined,undefined],[false,1,1,0]])
  const text = raw('hook-context','--host','claude').stdout
  assert.deepEqual(lines(text).map(([,l]) => l.split(' (')[0]),['Never answer me in English.','Always show me the test result first.'])
  assert.ok(!/priceTable|SQLite|faster|to the end|push when|fast skill|not in effect/.test(text))
  assert.equal(cli('auto','report').totals.provisional,2)
  await run(() => [])
  assert.equal(prompts.length,2)
})

test('old sessions that were read before are read once more, newest batch first, and a failed read is repeated',async t => {
  const {cli,binding,say} = setup(t), asked = []
  const run = (ok=true) => runAuto(binding,(host,system,transcript) => { asked.push(transcript); return {ok,limit:!ok,cost_usd:0,text:'[]'} })
  const long = n => Array.from({length:20},(_,i) => `Part ${n} line ${i} `+'word '.repeat(900)).join('\n')
  for (let i=0;i<40;i++) say('s'+i,20+i,long(i))
  const file = join(process.env.MOONSHOT_MEMORY_HOME,'projects',cli('status').project_id,'auto-state.json')
  const keys = cli('session','status').sessions.map(s => [s.session_key,1])
  writeFileSync(file,JSON.stringify({seen:Object.fromEntries(keys),applied:[]}))
  await run(false)
  assert.equal(asked.length,1)
  asked.length = 0
  await run()
  assert.ok(asked.length===2 && asked.every(a => a.length<170000 && a.includes('[...]')))
  assert.ok(asked[0].includes('Part 0 line') && !asked[0].includes('Part 39 line') && asked[1].includes('Part 39 line'))
  await run()
  assert.equal(asked.length,2)
})

test('a question that waits from an earlier release is used as temporary memory unless it needs an answer',async t => {
  const {raw,cli,binding,say,run} = setup(t)
  say('a',2,'Not that, use amber for the banner.'); say('b',2,'The goal is zero downtime, always.')
  await run(() => [item('correction','Banners are amber.','Not that, use amber for the banner.'),item('declared_rule','Keep zero downtime.','The goal is zero downtime, always.')])
  const file = join(process.env.MOONSHOT_MEMORY_HOME,'projects',binding.project_id,'auto-state.json'), state = JSON.parse(readFileSync(file,'utf8'))
  const both = cli('review').items.map(({proposal_id}) => ({proposal_id,asked:true}))
  assert.equal(both.length,2)
  writeFileSync(file,JSON.stringify({seen:state.seen,applied:[],questions:both}))
  await run(() => [])
  assert.deepEqual(cli('auto','status').provisional.map(i => i.text.split(' (')[0]),['Banners are amber.'])
  assert.ok(raw('hook-context','--host','codex').stdout.includes('Banners are amber.'))
})
