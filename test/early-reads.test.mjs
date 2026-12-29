import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync,mkdirSync,readFileSync,renameSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {enableSync,pauseSync,runSync} from '../dist/adapters/sessions/sync.js'
import {loadSyncState} from '../dist/adapters/sessions/sync-state.js'
import {readEarly} from '../dist/store/files.js'
import {checkpointWindow,readStatesEarly,release} from '../dist/store/session-index.js'
import {deleteSession,sessionStatus} from '../dist/store/sessions.js'
import {fixture,lines,meta,stop} from './fixtures/session-adapters.mjs'

const now=Date.parse('2026-07-20T00:00:00Z')
const say=(type,message,id)=>({type:'event_msg',payload:{type,message,id}})
// More than two batches, so that one is read while another is being opened.
const COUNT=70
function setup(t,open=true) {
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
  return {...f,dir,paths,scope}
}
const preview=(b,hooks)=>runSync(b,{now,dryRun:true},'manual',hooks)
const once=change=>{ let done=false; return {onFileRead:path=>{ if (!done) {done=true;change(path)} }} }
const more=lines([{type:'event_msg',payload:{type:'agent_message',message:'late',id:'l'}},stop])

test('a transcript that changes after it was read ahead is read again',async t=>{
  const f=setup(t)
  assert.equal((await preview(f.binding)).added_events,2*COUNT)
  // Every other file ends its turn while the first is being read: two more messages each.
  const result=await preview(f.binding,once(path=>{ for (const p of f.paths) if (p!==path) appendFileSync(p,more) }))
  assert.equal(result.added_events,2+4*(COUNT-1))
  assert.equal(result.deferred,1)
  assert.equal(result.held,0)
})

test('a transcript replaced by a link or another file after it was read ahead is not used',async t=>{
  const f=setup(t),other=f.file('other.jsonl',readFileSync(f.paths[0]))
  let first
  const result=await preview(f.binding,once(path=>{
    first=path
    const [a,b]=f.paths.filter(p=>p!==path)
    rmSync(a)
    writeFileSync(b,'{"type":"x"}\n')
    utimesSync(b,1,1)
  }))
  assert.equal(result.added_events,2*(COUNT-2))
  assert.equal(result.held,2)
  assert.ok(first && other)
})

test('a folder that becomes a link while transcripts are read ahead is refused',async t=>{
  const f=setup(t),moved=join(f.temp,'moved')
  let linked=true
  // In the last batch no other file is open any more.
  const READ=64
  let n=0
  const result=await preview(f.binding,{onFileRead:()=>{
    if (++n!==2*READ+1) return
    try { renameSync(join(f.dir,'day'),moved) } catch { linked=false; return }
    symlinkSync(moved,join(f.dir,'day'),'junction')
  }})
  if (!linked) return t.skip('the system does not move a folder with an open file')
  assert.equal(result.added_events,2*READ)
  assert.equal(result.held,COUNT-READ)
})

for (const dryRun of [true,false]) test('the project folder is resolved again before results are used, preview '+dryRun,async t=>{
  const f=setup(t),moved=f.root+'-moved'
  let linked=true
  const run=runSync(f.binding,{now,dryRun},'manual',once(()=>{
    try { renameSync(f.root,moved) } catch { linked=false; return }
    symlinkSync(moved,f.root,'junction')
  }))
  if (!linked) { await run; return t.skip('the system does not move this folder') }
  await assert.rejects(run,{code:'UNBOUND'})
  assert.deepEqual(loadSyncState(f.binding).files,{})
})

test('an approval that ends while a batch is read ahead stops the preview and the write',async t=>{
  for (const dryRun of [true,false]) {
    const f=setup(t)
    await assert.rejects(runSync(f.binding,{now,dryRun},'manual',once(()=>pauseSync(f.binding))),{code:'SYNC_PAUSED'})
    assert.deepEqual(loadSyncState(f.binding).files,{})
  }
})

test('state files read ahead count only while the file is the same',async t=>{
  const f=setup(t,false)
  assert.equal((await runSync(f.binding,{now})).added_events,2*COUNT)
  const again=await runSync(f.binding,{now})
  assert.equal(again.unchanged_files,COUNT)
  assert.equal(again.metrics.read_bytes,0)
  const ids=sessionStatus(f.binding).sessions.map(s=>s.session_key),kept={},early=new Map()
  await readStatesEarly(f.binding,ids,early)
  assert.ok(ids.every(id=>early.get(id)))
  deleteSession(f.binding,ids[1],deleteSession(f.binding,ids[1]).digest)
  try {
    const seen=checkpointWindow(f.binding,ids,2000,kept,s=>s.excluded?'excluded':'live',early)
    assert.deepEqual(seen,ids.map((_,i)=>i===1?'excluded':'live'))
    const path=join(f.home,'projects',f.binding.project_id,'collection',ids[2]+'.json')
    const text=readFileSync(path,'utf8')
    writeFileSync(path,text.replace('"dirty":false','"dirty":true'))
    assert.throws(()=>checkpointWindow(f.binding,ids,2000,kept,()=>true,early),{code:'RECOVERY_REQUIRED'})
    writeFileSync(path,text)
  } finally { release(kept) }
  const after=await runSync(f.binding,{now})
  assert.equal(after.excluded,1)
  assert.equal(after.unchanged_files,COUNT-1)
})

test('only whole plain files are offered',async t=>{
  const f=fixture(t),a=f.file('a','one'),big=f.file('b','x'.repeat(11))
  const got=await readEarly([a,big,join(f.temp,'none'),f.temp,f.file('empty','')],10)
  assert.deepEqual(got.map(x=>x?.chunk.toString()),['one',undefined,undefined,undefined,''])
})

test('a state folder that is replaced during a leased window ends the preview',async t=>{
  const f=setup(t)
  const dir=join(f.home,'projects',f.binding.project_id,'collection')
  let n=0,linked=true
  const run=preview(f.binding,{onFileRead:()=>{
    if (++n!==5) return
    try { renameSync(dir,dir+'-moved') } catch { linked=false; return }
    symlinkSync(dir+'-moved',dir,'junction')
  }})
  if (!linked) return t.skip('the system does not move this folder')
  await assert.rejects(run,error=>error.code==='RECOVERY_REQUIRED' || error.code==='SYNC_STATE_CHANGED')
})
