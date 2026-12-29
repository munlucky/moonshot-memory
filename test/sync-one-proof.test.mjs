import test from 'node:test'
import assert from 'node:assert/strict'
import fs,{appendFileSync,mkdirSync,readdirSync,readFileSync,renameSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {enableSync,pauseSync,runSync} from '../dist/adapters/sessions/sync.js'
import {deleteSession} from '../dist/store/sessions.js'
import {home} from '../dist/store/bindings.js'
import {fixture,lines,meta,stop} from './fixtures/session-adapters.mjs'

const say=(type,message,id)=>({type:'event_msg',payload:{type,message,id}})
const COUNT=20
function setup(t,open=false) {
  const f=fixture(t),dir=join(f.temp,'source'),paths=[]
  mkdirSync(join(dir,'day'),{recursive:true})
  for (let i=0;i<COUNT;i++) {
    const row=meta(f.root)
    row.payload.id='s'+String(i).padStart(3,'0')
    paths.push(f.file('source/day/'+row.payload.id+'.jsonl',lines([row,say('task_started'),say('user_message','question','u'),
      say('agent_message','answer','a'),stop,...(open?[say('task_started'),say('user_message','open','o')]:[])])))
  }
  const scope=f.file('scope.json',JSON.stringify([{source:'codex',root:dir}]))
  enableSync(f.binding,scope,enableSync(f.binding,scope).digest)
  return {...f,dir,paths,scope,store:join(home(),'projects',f.binding.project_id)}
}
const plain=r=>{ const {metrics:{elapsed_ms,...metrics},...rest}=r; return {...rest,metrics} }
const states=f=>readdirSync(join(f.store,'collection')).filter(n=>/^[0-9a-f]{64}\.json$/.test(n)).sort().map(n=>join(f.store,'collection',n))
const slot=f=>JSON.parse(readFileSync(join(f.store,'collection','sync-state.json')))
const timeless=s=>JSON.stringify(s,(k,v)=>/_at$/.test(k)?undefined:v)
// Stored, settled and recorded: the next run finds nothing to do.
async function quiet(t) {
  const f=setup(t)
  assert.equal((await runSync(f.binding)).added_events,2*COUNT)
  await wait(1100)
  const first=await runSync(f.binding)
  assert.equal(first.unchanged_files,COUNT)
  return {...f,first}
}
// Runs change() just before the system looks at the first path that matches, or does nothing for another call.
async function during(match,change,run) {
  const {lstat,fsyncSync}=fs
  let done=false,syncs=0
  fs.lstat=(path,...rest)=>{ if (!done && match(String(path))) {done=true;change()} return lstat(path,...rest) }
  fs.fsyncSync=fd=>{ syncs++; return fsyncSync(fd) }
  syncBuiltinESMExports()
  try { return await run() } finally {
    fs.lstat=lstat; fs.fsyncSync=fsyncSync; syncBuiltinESMExports()
    during.syncs=syncs; during.done=done
  }
}

test('an unchanged run saves one state with the same result and content',async t=>{
  const f=await quiet(t),before=timeless(slot(f))
  const again=await during(()=>false,()=>{},()=>runSync(f.binding))
  assert.equal(during.syncs,0)
  assert.deepEqual(plain(again),plain(f.first))
  assert.equal(timeless(slot(f)),before)
  // The two saves of a run with a stage observer end in the same state.
  assert.deepEqual(plain(await runSync(f.binding,{},'manual',{onStage() {}})),plain(again))
  assert.equal(timeless(slot(f)),before)
  assert.deepEqual(readdirSync(f.store).filter(n=>n.endsWith('.tmp')),[])
})

test('an edited state file is read again, even with its old size and time of change',async t=>{
  const f=await quiet(t),path=states(f)[3],text=readFileSync(path,'utf8'),stat=statSync(path)
  writeFileSync(path,text.replace('"count":2','"count":3'))
  utimesSync(path,stat.atime,stat.mtime)
  await assert.rejects(runSync(f.binding),{code:'RECOVERY_REQUIRED'})
  writeFileSync(path,'{')
  await assert.rejects(runSync(f.binding),{code:'RECOVERY_REQUIRED'})
  writeFileSync(path,text)
  assert.deepEqual(plain(await runSync(f.binding)),plain(f.first))
})

test('a pause, a changed manifest or a deletion during the proof is never overwritten',async t=>{
  const f=await quiet(t),isState=p=>p.includes('collection'),id=states(f)[5].slice(-69,-5)
  const forget=()=>deleteSession(f.binding,id,deleteSession(f.binding,id).digest)
  const result=await during(isState,forget,()=>runSync(f.binding))
  assert.ok(during.done)
  assert.equal(result.excluded,1)
  assert.equal(result.unchanged_files,COUNT-1)
  const manifest=readFileSync(f.scope,'utf8')
  await assert.rejects(during(isState,()=>writeFileSync(f.scope,manifest+' '),()=>runSync(f.binding)),{code:'SCOPE_CHANGED'})
  writeFileSync(f.scope,manifest)
  await assert.rejects(during(isState,()=>pauseSync(f.binding),()=>runSync(f.binding)),{code:'SYNC_PAUSED'})
  assert.equal(slot(f).status,'paused')
})

test('a transcript that grows is stored by the next run',async t=>{
  const f=await quiet(t)
  appendFileSync(f.paths[2],lines([say('task_started'),say('user_message','more','m'),say('agent_message','done','d'),stop]))
  const result=await runSync(f.binding)
  assert.equal(result.added_events,2)
  assert.equal(result.unchanged_files,COUNT-1)
})

const preview=f=>runSync(f.binding,{dryRun:true})
// The second look at a transcript is the proof at the end of the preview.
const second=(path)=>{ let n=0; return p=>p===path && ++n===2 }
test('a preview whose files change before its proof starts again',async t=>{
  const f=setup(t,true),before=plain(await preview(f))
  assert.equal(before.added_events,2*COUNT)
  const more=lines([say('agent_message','late','l'),stop])
  const grown=await during(second(f.paths[4]),()=>appendFileSync(f.paths[4],more),()=>preview(f))
  assert.ok(during.done)
  assert.equal(grown.added_events,2*COUNT+2)
  assert.deepEqual(plain(grown),plain(await preview(f)))
  await assert.rejects(during(second(f.paths[4]),()=>pauseSync(f.binding),()=>preview(f)),{code:'SYNC_PAUSED'})
})

test('a preview refuses a folder that becomes a link and a state that appears',async t=>{
  const f=setup(t,true),moved=join(f.temp,'moved'),day=join(f.dir,'day')
  const linked=await during(second(f.paths[0]),()=>{ renameSync(day,moved); symlinkSync(moved,day,'junction') },()=>preview(f))
  assert.ok(during.done)
  assert.equal(linked.added_events,0)
  const g=setup(t,true)
  await runSync(g.binding)
  const id=states(g)[0],text=readFileSync(id,'utf8')
  fs.rmSync(id)
  await assert.rejects(preview(g),{code:'RECOVERY_REQUIRED'})
  const back=await during(second(g.paths[0]),()=>writeFileSync(id,text),()=>preview(g)).catch(e=>e)
  assert.ok(back.code==='RECOVERY_REQUIRED' || back.added_events===0)
})
