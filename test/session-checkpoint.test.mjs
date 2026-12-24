import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {appendFileSync,mkdirSync,renameSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fixture,lines,meta,stop,timestamp} from './fixtures/session-adapters.mjs'
import {localKey} from '../dist/domain/session.js'
import {check} from '../dist/domain/check.js'
import {checkpoint,deleteSession,sessionStatus,showSession} from '../dist/store/sessions.js'
import {rebuildSessions,transaction} from '../dist/store/session-index.js'
import {checkpointSource} from '../dist/adapters/sessions/checkpoint.js'
import {readSource} from '../dist/adapters/sessions/read.js'
import {loadSyncState} from '../dist/adapters/sessions/sync-state.js'
import {enableSync,pauseSync,disableSync,runSync,reconcileBoundaries} from '../dist/adapters/sessions/sync.js'

const now=Date.parse(timestamp)+10000
function setup(t,host='codex',archive=false) {
  const {binding,root,temp,file}=fixture(t)
  const id=localKey(binding.project_id,host,'session')
  const scope=[{source:host,root:join(temp,'logs')}]
  if (archive) scope.push({source:'codex_archive',root:join(temp,'archive')})
  for (const entry of scope) mkdirSync(entry.root)
  const manifest=file('scope.json',JSON.stringify(scope))
  const event=(type,message,id)=>({type:'event_msg',payload:{type,message,id},task_id:'sample'})
  const message=(role,content,uuid)=>({type:role,sessionId:'session',cwd:root,uuid,task_id:'sample',
    message:{role,content,...(role==='assistant'?{stop_reason:'end_turn'}:{})}})
  const start=(n,text)=>lines(host==='codex'?[event('task_started'),event('user_message',text,'u'+n)]:
    [message('user',text,'u'+n)])
  const end=n=>lines(host==='codex'?[event('agent_message','reply '+n,'a'+n),stop]:
    [message('assistant','reply '+n,'a'+n)])
  const seed=(host==='codex'?lines([meta(root)]):'')+start(1,'first')+end(1)
  const path=file('logs/sample.jsonl',seed)
  const enable=()=>enableSync(binding,manifest,enableSync(binding,manifest).digest)
  const cli=(...args)=>spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','checkpoint',
    '--host',host,'--source',path,...args],{cwd:root,encoding:'utf8',timeout:10000})
  const save=hooks=>checkpointSource(binding,host,path,hooks)
  return {binding,root,file,id,path,manifest,start,end,seed,enable,cli,save}
}

for (const host of ['codex','claude']) {
  test(host+' automatic sync keeps only finished turns after interruption',async t=>{
    const {binding,id,path,seed,start,end,enable}=setup(t,host)
    const ev=check(binding,'sample',[],[process.execPath,'-e','process.exit(0)'],undefined,'sync-test')
    const prefix=seed+start(2,'evidence '+ev.evidence_id)+end(2)
    writeFileSync(path,prefix+start(3,'pending'))
    enable()
    const original=loadSyncState(binding)
    const preview=await runSync(binding,{now,dryRun:true})
    assert.deepEqual(loadSyncState(binding),original)
    assert.deepEqual(sessionStatus(binding).sessions,[])
    const first=await runSync(binding,{now})
    assert.equal(first.added_events,4)
    assert.equal(preview.added_events,4)
    assert.equal(first.deferred,1)
    assert.equal(first.boundaries.events.length,0)
    assert.deepEqual(first.boundaries.proposal_ids,[])
    const [tracked]=Object.values(loadSyncState(binding).files)
    assert.equal(tracked.status,'partial')
    assert.equal(tracked.reason,'INCOMPLETE_TURN')
    assert.equal(tracked.cursor.position,Buffer.byteLength(prefix))
    assert.equal(checkpoint(binding,id).parser.finished,false)
    assert.equal(showSession(binding,id).events.length,4)
    const repeat=await runSync(binding,{now})
    assert.equal(repeat.added_events,0)
    assert.equal(repeat.metrics.full_reads,0)
    assert.ok(repeat.metrics.read_bytes<=Math.min(4096,Buffer.byteLength(prefix)))
    assert.equal(repeat.deferred,1)
    appendFileSync(path,end(3))
    const completed=await runSync(binding,{now})
    assert.equal(completed.added_events,2)
    assert.equal(completed.boundaries.recovered,1)
    assert.equal(showSession(binding,id).events.length,6)
    assert.equal((await runSync(binding,{now})).added_events,0)
  })

  test(host+' automatic sync defers the first open turn and cuts before an unfinished line',async t=>{
    const {binding,id,path,seed,start,enable}=setup(t,host)
    writeFileSync(path,seed.slice(0,seed.indexOf(start(1,'first')))+start(1,'first'))
    enable()
    assert.equal((await runSync(binding,{now})).added_events,0)
    assert.deepEqual(sessionStatus(binding).sessions,[])
    writeFileSync(path,seed+'{')
    assert.equal((await runSync(binding,{now})).added_events,2)
    assert.equal(checkpoint(binding,id).cursor.position,Buffer.byteLength(seed))
    assert.equal(checkpoint(binding,id).parser.finished,false)
  })

  test(host+' automatic prefix respects project and pause guards',async t=>{
    const {binding,root,path,file,seed,start,enable}=setup(t,host)
    const live=seed+start(2,'pending')
    writeFileSync(path,live.replaceAll(JSON.stringify(root),JSON.stringify(resolve(root,'..'))))
    enable()
    assert.equal((await runSync(binding,{now})).excluded,1)
    file('logs/local.jsonl',live)
    await assert.rejects(runSync(binding,{now},'manual',{onStage:stage=>{
      if (stage==='before_session_commit') pauseSync(binding)
    }}),{code:'SYNC_PAUSED'})
    assert.deepEqual(sessionStatus(binding).sessions,[])
  })

  for (const prior of [false,true]) test(host+' partial replay and real end, prior sync='+prior,async t=>{
    const {binding,id,path,seed,start,end,enable,cli}=setup(t,host)
    enable()
    if (prior) assert.equal((await runSync(binding,{now})).added_events,2)
    const ev=check(binding,'sample',[],[process.execPath,'-e','process.exit(0)'],undefined,'checkpoint-test')
    const prefix=seed+start(2,'evidence '+ev.evidence_id)+end(2)
    writeFileSync(path,prefix+start(3,'pending text'))
    const first=cli()
    assert.equal(first.status,0,first.stdout)
    assert.doesNotMatch(first.stdout,/pending text|sample|evidence|jsonl|session_key|project_id/)
    const result=JSON.parse(first.stdout)
    assert.equal(result.status,'partial')
    assert.equal(result.terminal_turn,false)
    assert.equal(result.added,prior?2:4)
    const saved=checkpoint(binding,id)
    assert.equal(saved.cursor.position,Buffer.byteLength(prefix))
    assert.equal(saved.parser.finished,false)
    assert.equal(saved.next,4)
    assert.equal(JSON.parse(cli().stdout).added,0)
    assert.deepEqual(checkpoint(binding,id),saved)
    assert.equal(showSession(binding,id).events.length,4)
    assert.equal(loadSyncState(binding).collection.status,'partial')
    transaction(binding,true,rebuildSessions)
    assert.equal(reconcileBoundaries(binding,{now}).events.length,0)
    for (let i=0;i<2;i++) {
      const live=await runSync(binding,{now})
      assert.equal(live.boundaries.events.length,0)
      assert.equal(live.added_events,0)
      assert.equal(checkpoint(binding,id).cursor.position,saved.cursor.position)
    }
    appendFileSync(path,end(3))
    const live=await runSync(binding,{now})
    assert.equal(live.added_events,2)
    assert.equal(live.boundaries.recovered,1)
    assert.equal(checkpoint(binding,id).parser.finished,true)
    assert.equal((await runSync(binding,{now})).added_events,0)
    assert.equal(showSession(binding,id).events.length,6)
  })
}

test('a live session that keeps growing neither fails nor blocks the whole sync',async t=>{
  const {binding,id,path,start,end,enable}=setup(t)
  appendFileSync(path,start(2,'pending'))
  enable()
  const row=()=>Object.values(loadSyncState(binding).files)[0]
  // It grows while its finished turn is written: try again next time.
  const first=await runSync(binding,{now},'manual',{onStage:stage=>{
    if (stage==='before_session_commit') appendFileSync(path,'\n')
  }})
  assert.deepEqual([first.added_events,first.held,first.deferred,row().reason],[0,0,1,'CONCURRENT_WRITE'])
  // It grows after that: what was stored stays valid.
  const second=await runSync(binding,{now},'manual',{onStage:stage=>{
    if (stage==='before_collection_state_save') appendFileSync(path,end(2))
  }})
  assert.deepEqual([second.added_events,second.held,row().status],[2,0,'partial'])
  assert.equal(checkpoint(binding,id).count,2)
  assert.equal(checkpoint(binding,id).parser.finished,false)
  assert.equal((await runSync(binding,{now})).added_events,2)
  assert.equal(checkpoint(binding,id).count,4)
})

test('scope, host, pause, revoke, manifest drift and concurrent rotation block publication',async t=>{
  const {binding,path,file,seed,manifest,save,enable,cli}=setup(t)
  await assert.rejects(save(),{code:'SYNC_DISABLED'})
  enable()
  assert.notEqual(cli('--dry-run').status,0)
  await assert.rejects(checkpointSource(binding,'claude',path),{code:'UNSUPPORTED_SOURCE'})
  await assert.rejects(checkpointSource(binding,'codex',file('outside.jsonl',seed)),{code:'OUT_OF_SCOPE'})
  await assert.rejects(save({beforeCommit:()=>pauseSync(binding)}),{code:'SYNC_PAUSED'})
  await assert.rejects(save({onRead:()=>assert.fail()}),{code:'SYNC_PAUSED'})
  enable()
  await assert.rejects(save({beforeCommit:()=>disableSync(binding)}),{code:'SYNC_DISABLED'})
  enable()
  await assert.rejects(save({beforeCommit:()=>{renameSync(path,path+'.old');writeFileSync(path,seed)}}),
    {code:'SOURCE_CHANGED'})
  await assert.rejects(save({beforeCommit:()=>appendFileSync(manifest,' ')}),{code:'SCOPE_CHANGED'})
  assert.deepEqual(sessionStatus(binding).sessions,[])
})

test('a shorter replay, changed stored evidence, replacement and deletion cannot advance or rewind',async t=>{
  const {binding,id,path,seed,start,end,save,enable}=setup(t)
  enable()
  const done=seed+start(2,'second')+end(2)
  const live=done+start(3,'open')
  writeFileSync(path,live)
  await save()
  const saved=checkpoint(binding,id)
  const sync=loadSyncState(binding)
  writeFileSync(path,seed)
  await assert.rejects(save(),{code:'SOURCE_CHANGED'})
  writeFileSync(path,live.replace('second','change'))
  await assert.rejects(save(),{code:'SOURCE_CHANGED'})
  renameSync(path,path+'.old')
  writeFileSync(path,live)
  await assert.rejects(save(),{code:'SOURCE_CHANGED'})
  assert.deepEqual(checkpoint(binding,id),saved)
  assert.deepEqual(loadSyncState(binding),sync)
  renameSync(path,path+'.new')
  renameSync(path+'.old',path)
  deleteSession(binding,id,deleteSession(binding,id).digest)
  await assert.rejects(save({onRead:()=>assert.fail()}),{code:'EXCLUDED'})
  assert.equal(checkpoint(binding,id).excluded,true)
})

test('a synced archive cannot close the open live file during fast path or restart',async t=>{
  const {binding,path,file,seed,start,save,enable}=setup(t,'codex',true)
  const ev=check(binding,'sample',[],[process.execPath,'-e','process.exit(0)'],undefined,'archive-test')
  const done=seed.replace('first','evidence '+ev.evidence_id)
  file('archive/copy.jsonl',done)
  writeFileSync(path,done)
  enable()
  await assert.rejects(runSync(binding,{now},'manual',{onStage:s=>{
    if (s==='before_collection_state_save') throw Error('stop')
  }}),/stop/)
  appendFileSync(path,start(2,'pending'))
  await save()
  for (let i=0;i<2;i++) assert.equal((await runSync(binding,{now})).boundaries.events.length,0)
  assert.equal(reconcileBoundaries(binding,{now}).events.length,0)
})

test('interrupted after L0 publication, stale sync cursor reconciles without a false end',async t=>{
  const {binding,id,save,path,start,end,enable}=setup(t)
  enable()
  await runSync(binding,{now})
  const original=loadSyncState(binding)
  const ev=check(binding,'sample',[],[process.execPath,'-e','process.exit(0)'],undefined,'interruption')
  appendFileSync(path,start(2,'verified '+ev.evidence_id)+end(2)+start(3,'still open'))
  await assert.rejects(save({beforeStateSave:()=>{throw Error('interrupted')}}),/interrupted/)
  assert.deepEqual(loadSyncState(binding),original)
  assert.equal(checkpoint(binding,id).count,4)
  assert.equal(reconcileBoundaries(binding,{now}).events.length,0)
  const pending=await runSync(binding,{now})
  assert.equal(pending.metrics.full_reads,1)
  assert.equal(pending.boundaries.events.length,0)
  appendFileSync(path,end(3))
  const live=await runSync(binding,{now})
  assert.equal(live.added_events,2)
  assert.equal(live.boundaries.recovered,1)
  assert.equal(checkpoint(binding,id).count,6)
})

test('same tail and size cannot conceal a conflicting first event, and truncation cannot signal end',async t=>{
  const {binding,id,save,path,seed,start,end,enable}=setup(t)
  enable()
  const done=seed+start(2,'padded '.repeat(1000))+end(2)
  const live=done+start(3,'open')
  writeFileSync(path,live)
  await save()
  const saved=checkpoint(binding,id)
  writeFileSync(path,live.replace('first','other'))
  await assert.rejects(save(),{code:'CONFLICT'})
  writeFileSync(path,done)
  await assert.rejects(save(),{code:'SOURCE_CHANGED'})
  assert.deepEqual(checkpoint(binding,id),saved)
  assert.equal((await runSync(binding,{now})).boundaries.events.length,0)
  assert.equal(checkpoint(binding,id).parser.finished,false)
})

test('an exact terminal file is idempotent, tracks identity and never starts a scope-wide run',async t=>{
  const {binding,save,path,seed,enable}=setup(t,'claude')
  enable()
  assert.equal((await save()).added,2)
  const saved=loadSyncState(binding)
  assert.equal(saved.last_success_at,undefined)
  assert.equal((await save()).added,0)
  assert.deepEqual(loadSyncState(binding),saved)
  renameSync(path,path+'.old')
  writeFileSync(path,seed)
  await assert.rejects(save(),{code:'SOURCE_CHANGED'})
})

for (const prior of [false,true]) {
  for (const kind of ['duplicate','quote','summary','history','tool_result','tool block','large replay']) {
    test('Claude unconfirmed end_turn '+kind+' prior='+prior,async t=>{
      const {binding,id,seed,path,start,end,enable,save}=setup(t,'claude')
      enable()
      if (prior) await runSync(binding,{now})
      const ev=check(binding,'sample',[],[process.execPath,'-e','process.exit(0)'],undefined,'end-test')
      const extra=kind==='large replay'?Array.from({length:256},(_,i)=>start(10+i,'text')+end(10+i)).join(''):''
      const prefix=seed+extra+start(2,'evidence '+ev.evidence_id)+end(2)
      const row=JSON.parse(end(1))
      if (kind==='tool block') {
        row.uuid='tool'
        row.message.content=[{type:'tool_result',tool_use_id:'call'}]
      } else if (kind!=='duplicate' && kind!=='large replay') {
        row.uuid='other'
        row.provenance=kind
      }
      writeFileSync(path,prefix+start(3,'pending text')+lines([row]))
      assert.equal((await save()).status,'partial')
      assert.equal((await readSource(binding,'claude',path)).report.terminal_turn,false)
      const before=checkpoint(binding,id)
      assert.equal(before.cursor.position,Buffer.byteLength(prefix))
      for (let i=0;i<2;i++) {
        const live=await runSync(binding,{now})
        assert.equal(live.added_events,0)
        assert.equal(live.deferred,1)
        assert.equal(live.boundaries.events.length,0)
        assert.deepEqual(checkpoint(binding,id),before)
        const tracked=Object.values(loadSyncState(binding).files)[0]
        assert.equal(tracked.status,'partial')
        assert.deepEqual(tracked.cursor,before.cursor)
      }
      assert.equal(reconcileBoundaries(binding,{now}).events.length,0)
      appendFileSync(path,end(3))
      const finished=await runSync(binding,{now})
      assert.equal(finished.boundaries.recovered,1)
      assert.equal(checkpoint(binding,id).parser.finished,true)
      const tail=showSession(binding,id,before.count).events
      const intermediate={quote:'quote',summary:'summary',history:'resume','tool block':'tool'}[kind]
      assert.deepEqual(tail.map(e=>e.role),['user',...(intermediate?[intermediate]:[]),'assistant'])
      assert.deepEqual(tail.filter(e=>['user','assistant'].includes(e.role)).map(e=>e.body),['pending text','reply 3'])
      assert.equal((await runSync(binding,{now})).added_events,0)
    })
  }
}

test('a Codex turn the user interrupted is closed, and only by its own signal',async t=>{
  const {binding,id,path,enable}=setup(t)
  const marker=(type,turn_id)=>({type:'event_msg',payload:{type,turn_id,...(type==='turn_aborted' && {reason:'interrupted'})}})
  const say=(turn_id,message)=>({type:'event_msg',payload:{type:'user_message',turn_id,id:'u'+turn_id,message}})
  const notice={type:'response_item',payload:{type:'message',role:'user',
    content:[{type:'input_text',text:'<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>'}]}}
  writeFileSync(path,lines([meta(binding.root),marker('task_started','A'),say('A','question A'),marker('turn_aborted','B')]))
  enable()
  assert.equal((await runSync(binding,{now})).added_events,0)
  appendFileSync(path,lines([marker('turn_aborted','A'),notice]))
  assert.equal((await runSync(binding,{now})).added_events,1)
  appendFileSync(path,lines([marker('task_started','C'),say('C','question C'),notice,marker('turn_aborted','C')]))
  assert.equal((await runSync(binding,{now})).added_events,1)
  assert.deepEqual(showSession(binding,id).events.map(e=>[e.role,e.body]),[['user','question A'],['user','question C']])
})

for (const prior of [false,true]) test('Codex replayed task_complete(A) cannot close B, prior='+prior,async t=>{
  const {binding,id,path,enable,save}=setup(t)
  const marker=(type,turn_id)=>({type:'event_msg',payload:{type,turn_id}})
  const message=(type,turn_id,body)=>({type:'event_msg',task_id:'sample',
    payload:{type,turn_id,id:type+turn_id,message:body}})
  const a=lines([meta(binding.root),marker('task_started','A'),message('user_message','A','question A'),
    message('agent_message','A','reply A'),marker('task_complete','A')])
  writeFileSync(path,a)
  enable()
  if (prior) assert.equal((await runSync(binding,{now})).added_events,2)
  const ev=check(binding,'sample',[],[process.execPath,'-e','process.exit(0)'],undefined,'turn-check')
  const question='question B '+ev.evidence_id
  appendFileSync(path,lines([marker('task_started','B'),message('user_message','B',question),
    marker('task_complete','A')]))
  assert.equal((await readSource(binding,'codex',path)).report.terminal_turn,false)
  const saved=await save()
  assert.equal(saved.status,'partial')
  assert.equal(saved.added,prior?0:2)
  const before=checkpoint(binding,id)
  assert.equal(before.cursor.position,Buffer.byteLength(a))
  assert.equal(before.parser.finished,false)
  assert.deepEqual(showSession(binding,id).events.map(e=>e.body),['question A','reply A'])
  for (let i=0;i<2;i++) {
    const live=await runSync(binding,{now})
    assert.equal(live.metrics.incremental_reads,1)
    assert.equal(live.added_events,0)
    assert.equal(live.deferred,1)
    assert.equal(live.boundaries.events.length,0)
    assert.deepEqual(checkpoint(binding,id),before)
    const tracked=Object.values(loadSyncState(binding).files)[0]
    assert.equal(tracked.status,'partial')
    assert.deepEqual(tracked.cursor,before.cursor)
  }
  assert.equal(reconcileBoundaries(binding,{now}).events.length,0)
  appendFileSync(path,lines([message('agent_message','B','reply B'),marker('task_complete','B')]))
  const finished=await runSync(binding,{now})
  assert.equal(finished.added_events,2)
  assert.equal(finished.boundaries.recovered,1)
  assert.equal(checkpoint(binding,id).parser.finished,true)
  assert.deepEqual(showSession(binding,id,2).events.map(e=>e.body),[question,'reply B'])
  assert.equal((await runSync(binding,{now})).added_events,0)
})

for (const prior of [false,true]) for (const named of [true,false]) {
  test('Codex incomplete B blocks C and later completions, prior='+prior+' named='+named,async t=>{
    const {binding,id,path,enable,save,seed}=setup(t)
    enable()
    if (prior) await runSync(binding,{now})
    const ev=check(binding,'sample',[],[process.execPath,'-e','process.exit(0)'],undefined,'gap')
    const marker=(type,turn)=>({type:'event_msg',payload:{type,...(named?{turn_id:turn}:{})}})
    const speech=(type,turn,message)=>({type:'event_msg',task_id:'sample',
      payload:{type,message,id:type+turn,...(named?{turn_id:turn}:{})}})
    const open=turn=>lines([marker('task_started',turn),
      speech('user_message',turn,turn==='A'?'evidence '+ev.evidence_id:'question '+turn)])
    const close=turn=>lines([speech('agent_message',turn,'reply '+turn),marker('task_complete',turn)])
    const prefix=(prior?seed:lines([meta(binding.root)]))+open('A')+close('A')
    writeFileSync(path,prefix+open('B')+open('C')+close('C'))
    const full=await readSource(binding,'codex',path)
    assert.equal(full.report.events,prior?7:5)
    assert.equal(full.report.terminal_turn,false)
    const first=await runSync(binding,{now})
    assert.equal(first.added_events,2)
    assert.equal(first.deferred,1)
    assert.equal(first.boundaries.events.length,0)
    assert.equal(checkpoint(binding,id)?.cursor?.position,Buffer.byteLength(prefix))
    const saved=await save()
    assert.equal(saved.status,'partial')
    assert.equal(saved.added,0)
    const before=checkpoint(binding,id)
    assert.equal(before.cursor.position,Buffer.byteLength(prefix))
    assert.equal(before.parser.finished,false)
    assert.equal(before.count,prior?4:2)
    transaction(binding,true,rebuildSessions)
    for (const suffix of ['',lines([marker('task_complete','B')])+open('D')+close('D')]) {
      if (suffix) appendFileSync(path,suffix)
      const live=await runSync(binding,{now})
      assert.equal(live.metrics.incremental_reads,1)
      assert.equal(live.added_events,0)
      assert.equal(live.deferred,1)
      assert.equal(live.boundaries.events.length,0)
      assert.equal(reconcileBoundaries(binding,{now}).events.length,0)
      assert.deepEqual(checkpoint(binding,id),before)
      const tracked=Object.values(loadSyncState(binding).files)[0]
      assert.equal(tracked.status,'partial')
      assert.deepEqual(tracked.cursor,before.cursor)
      assert.equal((await save()).added,0)
      assert.deepEqual(checkpoint(binding,id),before)
    }
    // Only a contiguous, verified transcript can resume past A.
    writeFileSync(path,prefix+open('B')+close('B')+open('C')+close('C'))
    const fixed=await runSync(binding,{now})
    assert.equal(fixed.added_events,4)
    assert.equal(fixed.boundaries.recovered,1)
    assert.deepEqual(showSession(binding,id,before.count).events.map(e=>e.body),
      ['question B','reply B','question C','reply C'])
    assert.equal((await runSync(binding,{now})).added_events,0)
  })
}
