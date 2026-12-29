import { DatabaseSync } from 'node:sqlite'
import { checkpointWindow, release } from '../dist/store/session-index.js'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { readSource } from '../dist/adapters/sessions/read.js'
import { enableSync, runSync } from '../dist/adapters/sessions/sync.js'
import { loadSyncState } from '../dist/adapters/sessions/sync-state.js'
import { checkpoint, sessionStatus, storeSession } from '../dist/store/sessions.js'
import { completed, fixture, lines, meta, stop } from './fixtures/session-adapters.mjs'

const start = {type:'event_msg',payload:{type:'task_started'}}
const message = id => completed({type:'UserMessage',id,content:[{type:'text',text:id}]})

for (const size of [65535,65536,65537]) {
  test('JSONL reads validate the descriptor and count every byte at '+size+' bytes',async t=>{
    const {root,binding,file}=fixture(t)
    const text=lines([meta(root),start,message('one'),stop])
    const bytes=Buffer.from(text.padStart(text.length+size-Buffer.byteLength(text),' '))
    const path=file('session.jsonl',bytes)
    let count=0
    const result=await readSource(binding,'codex',path,undefined,undefined,n=>{count+=n})
    assert.equal(count,size)
    assert.equal(result.batch.cursor.position,size)
    assert.equal(result.batch.events.length,1)
    let changed=false
    await assert.rejects(readSource(binding,'codex',path,undefined,undefined,()=>{
      if (!changed) appendFileSync(path,' ')
      changed=true
    }),{code:'SOURCE_CHANGED'})
  })
}

test('an open prefix preview repeats cursor checks without advancing the saved turn',async t=>{
  const {binding,root,temp,file}=fixture(t)
  const dir=join(temp,'source')
  mkdirSync(dir)
  const path=file('source/session.jsonl',lines([meta(root),start,message('first'),stop]))
  const scope=file('scope.json',JSON.stringify([{source:'codex',root:dir}]))
  enableSync(binding,scope,enableSync(binding,scope).digest)
  assert.equal((await runSync(binding)).added_events,1)
  const prior=sessionStatus(binding)
  const saved=loadSyncState(binding)
  const id=prior.sessions[0].session_key
  const before=checkpoint(binding,id)
  appendFileSync(path,lines([start,message('second'),stop,start,message('unfinished')]))
  for(let pass=0;pass<2;pass++){
    const preview=await runSync(binding,{dryRun:true})
    assert.equal(preview.added_events,1)
    assert.equal(preview.deferred,1)
    assert.equal(preview.held,0)
    assert.deepEqual(sessionStatus(binding),prior)
    assert.deepEqual(checkpoint(binding,id),before)
    assert.deepEqual(loadSyncState(binding),saved)
  }
  const result=await runSync(binding)
  assert.equal(result.added_events,1)
  assert.equal(result.held,0)
})

test('checkpoint batches retain duplicates and discard a stale SQLite snapshot',async t=>{
  const {binding,root,temp,home,file}=fixture(t)
  const dir=join(temp,'source')
  mkdirSync(dir)
  for (const id of ['a','b']) {
    const row=meta(root)
    row.payload.id=id
    file('source/'+id+'.jsonl',lines([row,start,message(id),stop]))
  }
  const scope=file('scope.json',JSON.stringify([{source:'codex',root:dir}]))
  enableSync(binding,scope,enableSync(binding,scope).digest)
  assert.equal((await runSync(binding)).added_events,2)
  const sessions=sessionStatus(binding).sessions.map(s=>s.session_key)
  assert.equal(sessions.length,2)
  const ids=[...sessions,sessions[0]]
  const path=join(dir,'b.jsonl')
  appendFileSync(path,lines([start,message('later'),stop]))
  const {batch}=await readSource(binding,'codex',path)
  const other=sessions.find(id=>id!==batch.session_key)
  assert.ok(sessions.includes(batch.session_key))
  const kept={}
  const writer=new DatabaseSync(join(home,'projects',binding.project_id,'index.sqlite'))
  try {
    assert.deepEqual(checkpointWindow(binding,ids,2000,kept,s=>s.session_key),ids)
    assert.deepEqual(checkpointWindow(binding,ids,2000,kept,(s,i)=>{
      if(i===1) writer.exec('PRAGMA user_version=1')
      return s.session_key
    }),[])
    assert.deepEqual(checkpointWindow(binding,ids,2000,kept,s=>s.session_key),ids)
    assert.deepEqual(checkpointWindow(binding,[other,batch.session_key],2000,kept,(s,i)=>{
      if(i===0) assert.equal(storeSession(binding,batch).added,1)
      return s.count
    }),[])
    assert.deepEqual(checkpointWindow(binding,[other,batch.session_key],2000,kept,s=>s.count),[1,2])
    writer.prepare('DELETE FROM session_events WHERE session_key=?').run(sessions[1])
    assert.throws(()=>checkpointWindow(binding,ids,2000,kept,s=>s.session_key),{code:'RECOVERY_REQUIRED'})
  } finally {
    release(kept)
    writer.close()
  }
})
