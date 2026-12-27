import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sessionStatus } from '../dist/store/sessions.js'
import { setup } from './auto-setup.mjs'

const stateFile = b => join(process.env.MOONSHOT_MEMORY_HOME,'projects',b.project_id,'auto-state.json')

test('old sessions past the limit of one run are read by the next, and only what was read is marked',async t => {
  const {say,run,asked} = setup(t)
  for (let i=0;i<101;i++) say('old'+i,20+i,'Old note number '+i+'.')
  assert.equal((await run(() => [])).hosts[0].sessions,100)
  assert.ok(!asked[0][1].includes('Old note number 100.'))
  assert.equal((await run(() => [])).hosts[0].sessions,1)
  assert.ok(asked[1][1].includes('Old note number 100.'))
  assert.deepEqual([(await run(() => [])).hosts,asked.length],[[],2])
})

test('old sessions an earlier release marked without reading are given back once, the read ones are not',async t => {
  const {say,run,asked,binding} = setup(t)
  for (let i=0;i<103;i++) say('old'+i,20+i,'Old note number '+i+'.')
  // The state and the log as 0.1.0 leaves them: all marked, one request with the newest 100.
  const seen = Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,1])), log = join(stateFile(binding),'..','auto-log.jsonl')
  writeFileSync(stateFile(binding),JSON.stringify({seen,applied:[],past:{claude:true}}))
  writeFileSync(log,JSON.stringify({at:new Date().toISOString(),type:'run',hosts:[{host:'claude',ok:true,past:true,sessions:100}]})+'\n')
  assert.deepEqual((await run(() => [])).hosts.map(h => h.sessions),[3])
  assert.deepEqual(asked[0][1].match(/number \d+/g),['number 102','number 101','number 100'])
  assert.deepEqual((await run(() => [])).hosts,[])
  // Fewer than the limit were sent, so nothing was left out.
  writeFileSync(stateFile(binding),JSON.stringify({seen,applied:[],past:{claude:true}}))
  writeFileSync(log,JSON.stringify({at:new Date().toISOString(),type:'run',hosts:[{host:'claude',ok:true,past:true,sessions:60}]})+'\n')
  assert.deepEqual((await run(() => [])).hosts,[])
})

test('a session opened again before the update does not hide the one that was never read',async t => {
  const {say,run,asked,binding} = setup(t)
  for (let i=0;i<101;i++) say('old'+i,20+i,'Old note number '+i+'.')
  const seen = Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,1])), log = join(stateFile(binding),'..','auto-log.jsonl')
  writeFileSync(stateFile(binding),JSON.stringify({seen,applied:[],past:{claude:true}}))
  writeFileSync(log,JSON.stringify({at:new Date(Date.now()+60_000).toISOString(),type:'run',hosts:[{host:'claude',ok:true,past:true,sessions:100}]})+'\n')
  // Said while the old release waited for its answer: before the end of the run that the log has.
  say('old5',0,'A new word in an old session.','claude',1)
  await run(() => [])
  const sent = asked.map(([,text]) => text).join('\n')
  assert.deepEqual(sent.match(/number \d+/g),['number 100'])
  assert.ok(sent.includes('A new word in an old session.'))
  assert.deepEqual((await run(() => [])).hosts,[])
})

test('a session stored after the old run was read by a later one and is not sent again',async t => {
  const {say,run,asked,binding} = setup(t)
  for (let i=0;i<100;i++) say('old'+i,20+i,'Old note number '+i+'.')
  const at = new Date().toISOString()
  await new Promise(done => setTimeout(done,20))
  say('late',300,'Stored later.')
  const seen = Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,1]))
  writeFileSync(stateFile(binding),JSON.stringify({seen,applied:[],past:{claude:true}}))
  writeFileSync(join(stateFile(binding),'..','auto-log.jsonl'),[100,1].map(sessions => JSON.stringify({at,type:'run',hosts:[{host:'claude',ok:true,past:true,sessions}]})+'\n').join(''))
  assert.deepEqual((await run(() => [])).hosts,[])
  assert.equal(asked.length,0)
  // All sessions were stored again since: then nothing tells them apart, and the one past the limit is read.
  const state = JSON.parse(readFileSync(stateFile(binding),'utf8'))
  writeFileSync(join(stateFile(binding),'..','screened'),'2\n')
  writeFileSync(stateFile(binding),JSON.stringify({...state,past_checked:undefined}))
  await run(() => [])
  assert.ok(asked.length===1 && asked[0][1].includes('Stored later.'))
})

test('an old release that reached its limit twice is made good twice, and what lay between is not sent again',async t => {
  const {say,run,asked,binding} = setup(t), ends = [], dir = join(stateFile(binding),'..')
  const wait = () => new Promise(done => setTimeout(done,20))
  for (let i=0;i<100;i++) say('a'+i,20+i,'First group '+i+'.')
  ends.push([new Date().toISOString(),100]); await wait()
  say('b',400,'Between the groups.')
  ends.push([new Date().toISOString(),1]); await wait()
  for (let i=0;i<101;i++) say('c'+i,200+i,'Second group '+i+'.')
  ends.push([new Date().toISOString(),100])
  writeFileSync(stateFile(binding),JSON.stringify({seen:Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,1])),applied:[],past:{claude:true}}))
  writeFileSync(join(dir,'auto-log.jsonl'),ends.map(([at,sessions]) => JSON.stringify({at,type:'run',hosts:[{host:'claude',ok:true,past:true,sessions}]})+'\n').join(''))
  assert.deepEqual((await run(() => [])).hosts.map(h => h.sessions),[1])
  assert.ok(asked[0][1].includes('Second group 100.'))
  assert.deepEqual((await run(() => [])).hosts,[])
})

for (const again of [false,true]) test('a session stored while an old run waited for its answer is not taken for one that it read'+(again ? ', after all were stored again' : ''),async t => {
  const {say,run,asked,binding} = setup(t), ends = [], dir = join(stateFile(binding),'..'), wait = () => new Promise(done => setTimeout(done,20))
  for (let i=0;i<100;i++) say('a'+i,40+i,'First group '+i+'.')
  await wait()
  if (again) writeFileSync(join(dir,'screened'),'2\n')
  await wait()
  say('m',30,'Stored during the run.'); await wait()
  ends.push(new Date().toISOString()); await wait()
  // All of the second group is newer, so the limit left out the one from before.
  for (let i=0;i<100;i++) say('b'+i,16+i/10,'Second group '+i+'.')
  ends.push(new Date().toISOString())
  writeFileSync(stateFile(binding),JSON.stringify({seen:Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,1])),applied:[],past:{claude:true}}))
  writeFileSync(join(dir,'auto-log.jsonl'),ends.map(at => JSON.stringify({at,type:'run',hosts:[{host:'claude',ok:true,past:true,sessions:100}]})+'\n').join(''))
  await run(() => [])
  assert.ok(asked[0][1].includes('Stored during the run.'))
  assert.ok(asked[0][1].match(/group \d+/g).length<=1,'at most the one it was mistaken for')
  assert.deepEqual((await run(() => [])).hosts,[])
})

test('what an old run marked long after it was stored takes no place in the next one',async t => {
  const {say,run,asked,binding} = setup(t), dir = join(stateFile(binding),'..'), log = [], hour = 3600_000
  const ran = () => log.push(JSON.stringify({at:new Date().toISOString(),type:'run',hosts:[{host:'claude',ok:true,past:true,sessions:100}]})+'\n')
  t.mock.timers.enable({apis:['Date'],now:Date.now()-60*hour})
  for (let i=0;i<150;i++) say('a'+i,20+i/10,'First group '+i+'.')
  t.mock.timers.tick(3*hour); ran()
  t.mock.timers.tick(21*hour)
  for (let i=0;i<100;i++) say('b'+i,60+i/10,'Second group '+i+'.')
  t.mock.timers.tick(3*hour); ran()
  t.mock.timers.tick(24*hour)
  writeFileSync(stateFile(binding),JSON.stringify({seen:Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,1])),applied:[],past:{claude:true}}))
  writeFileSync(join(dir,'auto-log.jsonl'),log.join(''))
  assert.deepEqual((await run(() => [])).hosts.map(h => h.sessions),[50])
  assert.ok(asked[0][1].includes('First group 100.') && !/First group 99\.|Second group/.test(asked[0][1]))
  assert.deepEqual((await run(() => [])).hosts,[])
})

test('a session opened again after one old run takes its place in the next, so what that one left out is found',async t => {
  const {say,run,asked,binding} = setup(t), dir = join(stateFile(binding),'..'), log = [], hour = 3600_000
  const ran = () => log.push(JSON.stringify({at:new Date().toISOString(),type:'run',hosts:[{host:'claude',ok:true,past:true,sessions:100}]})+'\n')
  t.mock.timers.enable({apis:['Date'],now:Date.now()-20*24*hour})
  for (let i=0;i<101;i++) say('a'+i,20+i/10,'First group '+i+'.')
  t.mock.timers.tick(3*hour); ran()
  t.mock.timers.tick(21*hour); say('a100',0,'Opened again.','claude',1)
  t.mock.timers.tick(16*24*hour)
  for (let i=0;i<100;i++) say('b'+i,60+i/10,'Second group '+i+'.')
  t.mock.timers.tick(3*hour); ran()
  t.mock.timers.tick(24*hour)
  writeFileSync(stateFile(binding),JSON.stringify({seen:Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,Number(s.events)])),applied:[],past:{claude:true}}))
  writeFileSync(join(dir,'auto-log.jsonl'),log.join(''))
  await run(() => [])
  assert.ok(asked[0][1].includes('Second group 99.'))
  assert.ok(asked[0][1].match(/=== SESSION/g).length<=2,'at most the one that was opened again beside it')
  assert.deepEqual((await run(() => [])).hosts,[])
})

test('a run that broke after it had marked the old sessions left some out too',async t => {
  const {say,run,asked,binding} = setup(t)
  for (let i=0;i<101;i++) say('old'+i,20+i,'Old note number '+i+'.')
  writeFileSync(stateFile(binding),JSON.stringify({seen:Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,1])),applied:[],past:{claude:true}}))
  writeFileSync(join(stateFile(binding),'..','auto-log.jsonl'),JSON.stringify({at:new Date().toISOString(),type:'run',hosts:[],error:'STORE_ERROR'})+'\n')
  assert.deepEqual((await run(() => [])).hosts.map(h => h.sessions),[1])
  assert.ok(asked[0][1].includes('Old note number 100.'))
})

test('old words that were stored late take their place in the run that came after them',async t => {
  const {say,run,asked,binding} = setup(t), dir = join(stateFile(binding),'..'), log = [], hour = 3600_000
  const ran = sessions => log.push(JSON.stringify({at:new Date().toISOString(),type:'run',hosts:[{host:'claude',ok:true,past:true,sessions}]})+'\n')
  t.mock.timers.enable({apis:['Date'],now:Date.now()-60*hour})
  say('a',120,'Short copy.')
  t.mock.timers.tick(3*hour); ran(1)
  t.mock.timers.tick(21*hour)
  // A longer copy of the same conversation, brought from another place. All of it was said long before the first run.
  say('a',20,'Rest of the longer copy.','claude',1)
  for (let i=0;i<100;i++) say('b'+i,60+i/10,'Second group '+i+'.')
  t.mock.timers.tick(3*hour); ran(100)
  t.mock.timers.tick(24*hour)
  writeFileSync(stateFile(binding),JSON.stringify({seen:Object.fromEntries(sessionStatus(binding).sessions.map(s => [s.session_key,Number(s.events)])),applied:[],past:{claude:true}}))
  writeFileSync(join(dir,'auto-log.jsonl'),log.join(''))
  await run(() => [])
  assert.deepEqual(asked.map(([,text]) => text.match(/group \d+/g)),[['group 99']])
  assert.deepEqual((await run(() => [])).hosts,[])
})
