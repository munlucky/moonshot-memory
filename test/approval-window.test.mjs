import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync,mkdirSync,renameSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {enableSync,pauseSync,runSync} from '../dist/adapters/sessions/sync.js'
import {loadSyncState} from '../dist/adapters/sessions/sync-state.js'
import {sessionStatus} from '../dist/store/sessions.js'
import {fixture,lines,meta,stop} from './fixtures/session-adapters.mjs'

const now=Date.parse('2026-07-20T00:00:00Z')
const say=(type,message,id)=>({type:'event_msg',payload:{type,message,id}})
const COUNT=6
function setup(t) {
  const f=fixture(t),dir=join(f.temp,'source')
  mkdirSync(join(dir,'day'),{recursive:true})
  const paths=[]
  for (let i=0;i<COUNT;i++) {
    const row=meta(f.root)
    row.payload.id='s'+i
    paths.push(f.file('source/day/s'+i+'.jsonl',lines([row,say('task_started'),say('user_message','question '+i,'u'),
      say('agent_message','answer '+i,'a'),stop,say('task_started'),say('user_message','open','o')])))
  }
  const scope=f.file('scope.json',JSON.stringify([{source:'codex',root:dir}]))
  enableSync(f.binding,scope,enableSync(f.binding,scope).digest)
  return {...f,dir,paths,scope}
}
// Each open file is read twice: whole, then its completed prefix.
const onRead=(n,change)=>{ let i=0; return {onFileRead:path=>{ if (++i===n) change(path) }} }
const preview=(b,hooks)=>runSync(b,{now,dryRun:true},'manual',hooks)

for (const n of [1,2,5,2*COUNT-1,2*COUNT]) {
  test('a preview is never returned after the approval changed at read '+n,async t=>{
    await t.test('pause',async t=>{
      const f=setup(t)
      await assert.rejects(preview(f.binding,onRead(n,()=>pauseSync(f.binding))),{code:'SYNC_PAUSED'})
    })
    await t.test('manifest',async t=>{
      const f=setup(t)
      await assert.rejects(preview(f.binding,onRead(n,()=>appendFileSync(f.scope,' '))),{code:'SCOPE_CHANGED'})
    })
    await t.test('binding',async t=>{
      const f=setup(t),path=join(f.home,'bindings.json')
      await assert.rejects(preview(f.binding,onRead(n,()=>writeFileSync(path,'[]\n'))),{code:'UNBOUND'})
    })
  })
}

test('a run stores nothing for the session that was read while the approval was withdrawn',async t=>{
  for (const n of [1,2]) {
    const f=setup(t)
    await assert.rejects(runSync(f.binding,{now},'manual',onRead(n,()=>pauseSync(f.binding))),{code:'SYNC_PAUSED'})
    assert.deepEqual(loadSyncState(f.binding).files,{})
    // Without any commit there is no session table to read.
    assert.throws(()=>sessionStatus(f.binding).sessions.length || assert.fail('empty'))
  }
})

for (const n of [1,2]) test('a source that grows or changes at its read '+n+' is not counted',async t=>{
  await t.test('grows during the replay or before it',async t=>{
    const f=setup(t)
    const result=await preview(f.binding,onRead(n,path=>appendFileSync(path,'\n')))
    // The first read is tried again and sees the longer file. The replay is put off.
    assert.equal(result.added_events,n===1?2*COUNT:2*COUNT-2)
    assert.equal(result.deferred,COUNT)
    assert.equal(result.held,0)
  })
  await t.test('folder replaced by a link',async t=>{
    const f=setup(t),moved=join(f.temp,'moved')
    let linked=true
    const result=await preview(f.binding,onRead(n,()=>{
      try { renameSync(join(f.dir,'day'),moved) } catch { linked=false; return }
      symlinkSync(moved,join(f.dir,'day'),'junction')
    }))
    if (!linked) return t.skip('the system does not move a folder with an open file')
    assert.equal(result.added_events,0)
    assert.equal(result.held,COUNT)
  })
})
