import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {appendFileSync,mkdirSync,readFileSync,readdirSync,unlinkSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fixture,lines,meta,stop,timestamp} from './fixtures/session-adapters.mjs'
import {bind} from '../dist/store/bindings.js'
import {localKey} from '../dist/domain/session.js'
import {checkpoint,sessionStatus} from '../dist/store/sessions.js'
import {checkpointSource} from '../dist/adapters/sessions/checkpoint.js'
import {enableSync,pauseSync,runSync} from '../dist/adapters/sessions/sync.js'
import {loadSyncState} from '../dist/adapters/sessions/sync-state.js'

const entry=resolve('dist/cli/main.js')
const now=Date.parse(timestamp)+1000
const question='  완료 🌙 e\u0301\r\n나중에 다시 읽기  '
const answer='답변을 그대로 보존합니다.'
const pending='진행 중 PENDING_ONLY'
const lost='LOST_BEFORE_READ'
const fake='example@example.invalid'
function input(host,cwd) {
  const event=(type,message,id)=>({type:'event_msg',payload:{type,message,id}})
  const row=(type,content,uuid)=>({type,cwd,sessionId:'session',uuid,
    message:{role:type,content,...(type==='assistant'?{stop_reason:'end_turn'}:{})}})
  const open=(id,body)=>host==='codex'?[event('task_started'),event('user_message',body,id)]:[row('user',body,id)]
  const close=(id,body)=>host==='codex'?[event('agent_message',body,id),stop]:[row('assistant',body,id)]
  const header=host==='codex'?[meta(cwd)]:[]
  const done=(id,body,reply)=>[...open('u'+id,body),...close('a'+id,reply)]
  return {header:lines(header),seed:lines(done(0,'earlier','reply')),done:lines(done(1,question,answer)),
    open:lines(open('u2',pending)),close:lines(close('a2','마침')),lost:lines(done(3,lost,'gone')),
    masked:lines(done(4,'contact '+fake,'password: synthetic9'))}
}
function cli(root,...args) {
  const r=spawnSync(process.execPath,[entry,'session',...args],{cwd:root,encoding:'utf8',timeout:15000})
  assert.equal(r.status,0,r.stdout)
  assert.equal(r.stderr,'')
  return JSON.parse(r.stdout)
}
function approve(binding,manifest) {
  enableSync(binding,manifest,enableSync(binding,manifest).digest)
}
function inspect(root,id,bodies) {
  const status=cli(root,'status')
  assert.equal(status.sessions.length,bodies.length?1:0)
  if (!bodies.length) return
  const {events,more}=cli(root,'show',id)
  assert.equal(more,false)
  assert.deepEqual(events.map(e=>e.body),bodies)
  assert.equal(new Set(events.map(e=>e.event_key)).size,bodies.length)
  assert.deepEqual(events.map(e=>e.seq),bodies.map((_,i)=>i))
}

for (const host of ['codex','claude']) for (const prior of [false,true]) {
  for (const loss of [true,false]) test(host+' prior='+prior+' '+(loss?'source loss':'split and append'),async t=>{
    const {temp,root,file}=fixture(t)
    const data=input(host,root)
    const path=join(temp,'live.jsonl')
    const manifest=file('scope.json',JSON.stringify([{source:host,root:path}]))
    const leading=data.header+(prior?data.seed:'')
    const completed=leading+data.done
    const suffix=Buffer.from(data.open)
    const cut=loss?suffix.length:suffix.indexOf('진')+1
    const source=Buffer.concat([Buffer.from(completed),suffix.subarray(0,cut)])
    const initial=prior?['earlier','reply']:[]
    const done=[...initial,question,answer]
    // Both arms use the very same path and bytes, but separate bindings and databases.
    for (const explicit of [false,true]) {
      const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,explicit?'explicit':'control')
      const binding=bind(root)
      const id=localKey(binding.project_id,host,'session')
      writeFileSync(path,data.header+data.lost)
      unlinkSync(path)
      writeFileSync(path,prior?leading:source)
      approve(binding,manifest)
      if (prior) {
        assert.equal((await runSync(binding,{now})).added_events,2)
        appendFileSync(path,source.subarray(Buffer.byteLength(leading)))
      }
      assert.deepEqual(readFileSync(path),source)
      const baseline=await runSync(binding,{now,dryRun:explicit})
      assert.equal(baseline.deferred,1)
      assert.equal(baseline.added_events,2)
      assert.equal(baseline.boundaries.events.length,0)
      const expected=done
      if (explicit) {
        const start=performance.now()
        const result=cli(root,'checkpoint','--host',host,'--source',path)
        const ms=Math.round(performance.now()-start)
        assert.equal(result.status,'partial')
        assert.equal(result.terminal_turn,false)
        assert.equal(result.added,2)
        assert.equal(result.read_bytes,source.length+Buffer.byteLength(completed)+(prior?Buffer.byteLength(leading):0))
        assert.equal(checkpoint(binding,id).cursor.position,Buffer.byteLength(completed))
        assert.equal(checkpoint(binding,id).parser.finished,false)
        t.diagnostic(JSON.stringify({bytes:source.length,baseline:baseline.metrics.read_bytes,
          extra:result.read_bytes,ms}))
      }
      if (loss) unlinkSync(path)
      inspect(root,id,expected)
      assert.equal(cli(root,'reindex').events,expected.length)
      inspect(root,id,expected)
      for (const name of readdirSync(home,{recursive:true,withFileTypes:true})) {
        if (!name.isFile()) continue
        const bytes=readFileSync(join(name.parentPath,name.name))
        for (const marker of [lost,'PENDING_ONLY']) assert.equal(bytes.includes(marker),false)
      }
      if (loss) {
        assert.equal((await runSync(binding,{now})).boundaries.events.length,0)
        inspect(root,id,expected)
      } else {
        appendFileSync(path,suffix.subarray(cut))
        const open=await runSync(binding,{now})
        assert.equal(open.deferred,1)
        assert.equal(open.added_events,0)
        assert.equal(open.boundaries.events.length,0)
        inspect(root,id,expected)
        appendFileSync(path,data.close)
        const finished=await runSync(binding,{now})
        assert.equal(finished.added_events,2)
        assert.equal(checkpoint(binding,id).parser.finished,true)
        assert.equal((await runSync(binding,{now})).added_events,0)
        inspect(root,id,[...done,pending,'마침'])
      }
    }
  })
}

for (const host of ['codex','claude']) {
  test(host+' temporary SQLite contention is retryable and only masked data survives',async t=>{
    const {binding,home,root,file}=fixture(t)
    const data=input(host,root)
    const path=file('masked.jsonl',data.header+data.masked+data.open)
    approve(binding,file('scope.json',JSON.stringify([{source:host,root:path}])))
    const before=loadSyncState(binding)
    const lock=new DatabaseSync(join(home,'projects',binding.project_id,'index.sqlite'))
    try {
      lock.exec('BEGIN IMMEDIATE')
      await assert.rejects(checkpointSource(binding,host,path,{busyTimeoutMs:20}),{code:'BUSY'})
    } finally { lock.close() }
    assert.deepEqual(loadSyncState(binding),before)
    assert.deepEqual(sessionStatus(binding).sessions,[])
    const saved=cli(root,'checkpoint','--host',host,'--source',path)
    assert.equal(saved.held,0)
    assert.equal(saved.masked,2)
    assert.equal(saved.added,2)
    assert.doesNotMatch(JSON.stringify(saved),/example|password|PENDING_ONLY|jsonl/)
    const id=localKey(binding.project_id,host,'session')
    const {events}=cli(root,'show',id)
    assert.deepEqual(events.map(e=>e.masking),['masked','masked'])
    assert.deepEqual(events.map(e=>e.body),['contact [email 1]','password: [password 1]'])
    assert.equal((await checkpointSource(binding,host,path)).added,0)
  })

  test(host+' sibling checkpoint uses project consent until the sibling has its own slot',async t=>{
    const {temp,file}=fixture(t)
    const cwd=join(temp,'one','same')
    const peer=join(temp,'two','same')
    mkdirSync(cwd,{recursive:true})
    mkdirSync(join(temp,'two'))
    const git=(...args)=>execFileSync('git',['-C',cwd,...args],{stdio:'pipe'})
    git('init','-q')
    git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','fixture')
    git('worktree','add','--detach',peer)
    const a=bind(cwd),b=bind(peer)
    assert.equal(a.project_id,b.project_id)
    assert.notEqual(a.binding_id,b.binding_id)
    const data=input(host,peer)
    const path=file('peer.jsonl',data.header+data.done+data.open)
    const scope=file('scope.json',JSON.stringify([{source:host,root:path}]))
    approve(a,scope)
    assert.equal((await checkpointSource(a,host,path)).added,2)
    await assert.rejects(checkpointSource(b,host,path),{code:'SYNC_DISABLED'})
    approve(b,scope)
    pauseSync(b)
    appendFileSync(path,data.close)
    await assert.rejects(checkpointSource(a,host,path),{code:'CWD_SIBLING_WORKTREE_UNAPPROVED'})
    assert.equal((await runSync(a)).added_events,0)
    assert.equal(sessionStatus(a).sessions.length,1)
  })
}
