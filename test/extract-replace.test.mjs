import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { storeSession } from '../dist/store/sessions.js'
import { autoExtractDue, loadStoredSessionsForExtraction, runHostExtraction } from '../dist/store/session-extract-bridge.js'
import { formatHookContext, HOOK_LIMITS } from '../dist/domain/session-extract.js'

const entry = resolve('dist/cli/main.js')
function setup(t) {
  const temp = mkdtempSync(join(tmpdir(),'moonmem-replace-')), old = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(temp,'home'), root = join(temp,'project')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  mkdirSync(root)
  const raw = (args,cwd=root) => spawnSync(process.execPath,[entry,...args],{cwd,encoding:'utf8',input:'',env:{...process.env,MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:''}})
  const cli = (...args) => {
    const r = raw([...args,'--json'])
    assert.equal(r.status,0,args.join(' ')+r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }
  cli('init')
  const binding = {...cli('bind','--root',root),root}
  const say = (id,at,...bodies) => storeSession(binding,{project_id:binding.project_id,host:'claude',session_id:id,start:0,
    cursor:{format:'jsonl',position:10,fingerprint:createHash('sha256').update(id).digest('hex')},
    events:bodies.map((body,i) => ({project_id:binding.project_id,role:'user',visibility:'public',observed_at:`${at}T01:0${i}:00Z`,body}))})
  // The model's answer is fixed. Everything around it is the product.
  const extract = answer => runHostExtraction(binding,{execHost:(host,system,transcript) =>
    ({ok:true,limit:false,cost_usd:0,text:JSON.stringify(answer(transcript))})})
  const approve = id => cli('approve',id,'--digest',cli('review',id).digest).wiki_id
  return {temp,raw,cli,binding,say,extract,approve}
}
const rule = (claim,quote,extra={}) => ({type:'declared_rule',claim,evidence_quotes:[quote],...extra})

test('sessions are read in time order and only the most recent ones are kept',t => {
  const {binding,say} = setup(t)
  for (let i=1;i<=9;i++) say('s'+i,'2026-12-0'+i,'Message of day '+i+'.')
  const days = opts => loadStoredSessionsForExtraction(binding,opts).map(s => s.events[0].body.match(/\d/)[0]).join('')
  assert.equal(days(),'123456789')
  assert.equal(days({maxSessions:3}),'789')
  // Later sessions without a user message do not push real ones out.
  for (const id of ['x','y','z']) storeSession(binding,{project_id:binding.project_id,host:'codex',session_id:id,start:0,
    cursor:{format:'jsonl',position:10,fingerprint:createHash('sha256').update(id).digest('hex')},
    events:[{project_id:binding.project_id,role:'assistant',visibility:'public',observed_at:'2026-12-20T01:00:00Z',body:'Working.'}]})
  assert.equal(days({maxSessions:3}),'789')
})

test('a changed rule replaces the approved one and names the session it came from',t => {
  const {raw,cli,say,extract,approve} = setup(t)
  say('one','2026-12-01','Rename the helper. From now on write logs in English.')
  const first = extract(() => [rule('Write logs in English.','From now on write logs in English.')])
  assert.equal(first.proposals.length,1)
  const old = approve(first.proposals[0].proposal_id)
  assert.match(raw(['hook-context']).stdout,/logs in English/)

  say('two','2026-12-02','Fix the typo.','Support moved, so logs must be in German from now on.')
  let input
  const answer = [rule('Logs must be in German.','logs must be in German from now on.',{reason:'Support moved',replaces:old}),
    rule('Write logs in English.','From now on write logs in English.'),
    rule('Fix typos at once.','Fix the typo.',{replaces:'00000000-0000-4000-8000-000000000000'})]
  const second = extract(x => { input = x; return answer })
  assert.ok(input.includes(`- [${old}] Write logs in English.`))
  assert.deepEqual(second.verified.map(v => [v.claim,v.replaces]),[['Logs must be in German.',old],['Fix typos at once.',undefined]])

  const id = second.proposals[0].proposal_id, seen = cli('review',id)
  assert.equal(seen.target_id,old)
  const wiki = approve(id), text = raw(['hook-context']).stdout
  assert.ok(text.includes('Logs must be in German. (reason: Support moved)') && !text.includes('in English'))
  // The recorded origin opens the very message the user wrote.
  const {event} = seen, from = event.event_id.replace('seq-','')
  assert.equal(cli('session','show',event.session_id,'--from',from,'--limit','1').events[0].body,'Support moved, so logs must be in German from now on.')
  assert.ok(wiki)

  // The same facts are not proposed again, whatever happened to them.
  assert.equal(extract(() => answer).proposals.length,0)
})

test('the hook stays silent outside a bound project and never exceeds a host limit',t => {
  const {temp,raw} = setup(t)
  const outside = raw(['hook-context','--host','codex'],temp)
  assert.deepEqual([outside.status,outside.stdout,outside.stderr],[0,'',''])
  assert.notEqual(raw(['hook-context'],temp).status,0)
  const rules = Array.from({length:300},(_,i) => `규칙 ${i}: 모든 파일 이름은 정해진 형식을 따른다.`)
  for (const limit of Object.values(HOOK_LIMITS)) {
    const text = formatHookContext(rules,['Lesson.'],limit), shown = text.match(/^- 규칙/gm).length
    assert.ok(Buffer.byteLength(text)<=limit && shown>50)
    assert.ok(text.includes(300-shown+' more approved items are not shown'))
  }
})

test('nothing is sent to a model in the background until the user names a host',t => {
  const {binding} = setup(t), keep = {...process.env}
  delete process.env.NODE_TEST_CONTEXT
  t.after(() => { process.env.NODE_TEST_CONTEXT = keep.NODE_TEST_CONTEXT ?? ''; delete process.env.MOONSHOT_MEMORY_AUTO_EXTRACT })
  delete process.env.MOONSHOT_MEMORY_AUTO_EXTRACT
  assert.equal(autoExtractDue(binding),false)
  process.env.MOONSHOT_MEMORY_AUTO_EXTRACT = '1'
  assert.equal(autoExtractDue(binding),false)
  process.env.MOONSHOT_MEMORY_AUTO_EXTRACT = 'claude'
  assert.equal(autoExtractDue(binding),true)
})
