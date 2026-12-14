import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { check } from '../dist/domain/check.js'
import { localKey } from '../dist/domain/session.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { episode } from '../dist/store/episodes.js'
import { transaction } from '../dist/store/session-index.js'
import { batchSources } from '../dist/adapters/sessions/batch.js'
import { migrateSource, scanSource } from '../dist/adapters/sessions/read.js'
import { enableSync, reconcileBoundaries, runSync } from '../dist/adapters/sessions/sync.js'
import { agyScope } from './fixtures/agy-scope.mjs'
import { conversationId } from './fixtures/agy.mjs'

const jsonl=rows=>rows.map((row,step_index)=>JSON.stringify({...row,step_index,
  created_at:new Date(Date.UTC(2026,0,1,0,0,step_index)).toISOString()})+'\n').join('')

function fixture(t,source) {
  const f=agyScope(t)
  const {binding,manifest,root,temp,home,save}=f
  const a=f.copy(source)
  const [user,reply]=a.cases.pair.trim().split('\n').map(line=>JSON.parse(line))
  const rows=[user,{...reply,content:'progress'},...a.cases.excluded,reply]
  const approve=()=>{
    save([a.entry])
    const plan=enableSync(binding,manifest)
    enableSync(binding,manifest,plan.digest)
    return plan
  }
  const cli=(...args)=>{
    const env={...process.env,HOME:temp,USERPROFILE:temp,MOONSHOT_MEMORY_HOME:home}
    delete env.MOONSHOT_MEMORY_BINDING
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session',...args],
      {env,cwd:root,encoding:'utf8',timeout:10000})
    assert.equal(r.status,0,r.stdout+r.stderr)
    assert.doesNotMatch(r.stdout+r.stderr,/EXCLUDED|USER_REQUEST|progress|transcript\.jsonl/)
    return JSON.parse(r.stdout)
  }
  return {...f,...a,user,reply,rows,approve,cli}
}

for (const source of ['agy_cli','agy_app']) {
  test(source+' holds embedded metadata before L0 writes and resumes on clean input',async t=>{
    const {binding,key,home,approve,review,user,reply,cases}=fixture(t,source)
    approve()
    assert.equal((await runSync(binding)).added_events,2)
    const before=checkpoint(binding,key)
    const saved=showSession(binding,key)
    const folder=join(home,'projects',binding.project_id,'sessions',key)
    const segments=()=>readdirSync(folder).sort().map(name=>readFileSync(join(folder,name),'utf8'))
    const original=segments()
    assert.ok(original.length)
    const metadata='<ADDITIONAL_METADATA>PRIVATE_SENTINEL</ADDITIONAL_METADATA>'
    const prefix=[user,reply,user]
    for (const content of ['ok'+metadata,'ok<ADDITIONAL_METADATA>PRIVATE_SENTINEL',
      'PRIVATE_SENTINEL</ADDITIONAL_METADATA>']) {
      review(jsonl([...prefix,{...reply,content}]))
      const run=await runSync(binding)
      assert.equal(run.held,1)
      assert.equal(run.sources[source].last_error,'INVALID_ROW')
      assert.equal(run.added_events,0)
      assert.deepEqual(checkpoint(binding,key),before)
      assert.deepEqual(showSession(binding,key),saved)
      assert.deepEqual(segments(),original)
      assert.doesNotMatch(JSON.stringify(run),/PRIVATE_SENTINEL|ADDITIONAL_METADATA/)
    }
    review(jsonl([...prefix,{...cases.privateRows.tool,content:metadata},{...reply,content:'ok'}]))
    assert.equal((await runSync(binding)).added_events,2)
    assert.equal(showSession(binding,key).events.at(-1).body,'ok')
    assert.doesNotMatch(segments().join(''),/PRIVATE_SENTINEL|ADDITIONAL_METADATA/)
    assert.equal((await runSync(binding)).added_events,0)
  })

  for (const route of ['import','batch','sync']) {
    test(source+' isolated public sequence via '+route,async t=>{
      const {binding,home,key,manifest,path,save,entry,review,user,reply,cases,approve}=fixture(t,source)
      const request='task_id: agy-claim'
      const claim='All checks passed'
      review(jsonl([{...user,content:user.content.replace('다음 확인 항목은 무엇인가요?',request),truncated_fields:[]},
        {...reply,content:'progress',truncated_fields:[]},...cases.excluded,{...reply,content:claim}]))
      save([entry])
      const scan=await scanSource(binding,'agy',path,manifest)
      assert.deepEqual(scan.roles,{user:1,assistant:2})
      assert.equal(scan.terminal_turn,false)
      assert.deepEqual(readdirSync(home),['bindings.json'])
      const options={now:Date.UTC(2026,0,1,0,0,30),idleMs:60000}
      if (route==='sync') approve()
      async function apply() {
        if (route==='sync') return (await runSync(binding,options)).added_events
        if (route==='import') {
          const migrate=digest=>migrateSource(binding,'agy',path,digest,manifest)
          return (await migrate((await migrate()).digest)).added
        }
        const batch=digest=>batchSources(binding,manifest,undefined,digest)
        const plan=await batch()
        assert.equal((await batch(plan.digest)).stored,Number(plan.totals.new_events>0))
        return plan.totals.new_events
      }
      assert.equal(await apply(),3)
      const saved=showSession(binding,key)
      assert.deepEqual(saved.events.map(e=>[e.seq,e.role,e.body]),[
        [0,'user',request],[1,'assistant','progress'],[2,'assistant',claim]
      ])
      assert.equal(await apply(),0)
      assert.deepEqual(showSession(binding,key),saved)
      assert.equal(reconcileBoundaries(binding,options).recovered,0)
      transaction(binding,false,p=>{
        assert.equal(p.db.prepare('SELECT count(*) AS n FROM docs').get().n,0)
        assert.equal(p.db.prepare('SELECT count(*) AS n FROM episodes').get().n,0)
      })
    })
  }

  test(source+' distinguishes missing and empty conversation lists without reading bodies',async t=>{
    const {binding,entry,manifest,path,save,key}=fixture(t,source)
    const reason=source==='agy_cli'?'AGY_CLI_NO_READ_ONLY_EXPORT':'AGY_APP_NO_READ_ONLY_EXPORT'
    save([{source,root:entry.root}])
    const run=async()=>{
      enableSync(binding,manifest,enableSync(binding,manifest).digest)
      const result=await runSync(binding)
      assert.equal(result.metrics.read_bytes,0)
      assert.equal(result.added_events,0)
      assert.equal(checkpoint(binding,key),undefined)
      return result
    }
    assert.equal((await run()).blocked[source],reason)
    save([{...entry,conversations:[]}])
    assert.equal((await scanSource(binding,'agy',path,manifest)).reason,'PROJECT_UNKNOWN')
    assert.equal((await migrateSource(binding,'agy',path,undefined,manifest)).reason,'PROJECT_UNKNOWN')
    assert.equal((await batchSources(binding,manifest)).sessions[0].reason,'PROJECT_UNKNOWN')
    const empty=await run()
    assert.equal(empty.held,1)
    assert.equal(empty.sources[source].last_error,'PROJECT_UNKNOWN')
  })

  test(source+' one request and three public replies persist as four ordered events',async t=>{
    const {binding,key,approve,review,user,reply,cases}=fixture(t,source)
    const hidden=status=>Object.values(cases.privateRows).map(row=>({
      ...row,status,content:'PRIVATE_EXCLUDED',truncated_fields:['content'],error:'ERROR_EXCLUDED'
    }))
    const bytes=jsonl([
      user,...hidden('DONE'),{...reply,content:'first'},...hidden('RUNNING'),
      {...reply,content:'second'},...hidden('ERROR'),{...reply,content:'third'}
    ])
    review(bytes)
    approve()
    const run=await runSync(binding)
    assert.equal(run.added_events,4)
    assert.equal(run.metrics.read_bytes,Buffer.byteLength(bytes))
    assert.equal(run.held,0)
    assert.equal(run.boundaries.recovered,0)
    const saved=showSession(binding,key)
    assert.deepEqual(saved.events.map(e=>[e.seq,e.role,e.body]),[
      [0,'user','다음 확인 항목은 무엇인가요?'],[1,'assistant','first'],
      [2,'assistant','second'],[3,'assistant','third']
    ])
    assert.doesNotMatch(JSON.stringify([run,saved]),/EXCLUDED/)
    const replay=await runSync(binding)
    assert.equal(replay.metrics.read_bytes,Buffer.byteLength(bytes))
    assert.equal(replay.held,0)
    assert.equal(replay.added_events,0)
    assert.deepEqual(showSession(binding,key),saved)
  })

  test(source+' ten appended turns after one approval survive CLI restart and offline L4 rebuild',async t=>{
    const {binding,manifest,home,temp,entry,key,path,approve,cli,review,rows,user,reply}=fixture(t,source)
    review(jsonl(rows))
    const plan=approve()
    const scope=readFileSync(manifest,'utf8')
    const first=cli('sync','run')
    assert.equal(first.added_events,3)
    assert.equal(first.sources[source].synced_sessions,1)
    assert.equal(first.boundaries.recovered,0)
    for (let i=1;i<=10;i++) {
      rows.push(user,{...reply,content:'progress '+i},reply)
      const bytes=jsonl(rows)
      review(bytes)
      const run=await runSync(binding)
      assert.equal(run.scope_digest,plan.scope_digest)
      assert.equal(run.added_events,3)
      assert.equal(run.metrics.read_bytes,Buffer.byteLength(bytes))
      assert.equal(run.metrics.incremental_reads,0)
      assert.equal(run.boundaries.recovered,0)
    }
    assert.equal(readFileSync(manifest,'utf8'),scope)
    const before=showSession(binding,key,0,100)
    assert.equal(before.events.length,33)
    assert.deepEqual(before.events.map(e=>e.role),Array(11).fill(['user','assistant','assistant']).flat())
    assert.deepEqual(before.events.filter(e=>e.seq%3===1).map(e=>e.body),
      Array.from({length:11},(_,i)=>i?'progress '+i:'progress'))
    assert.doesNotMatch(JSON.stringify(before),/EXCLUDED|METADATA|thinking|tool_calls/)
    assert.equal(new Set(before.events.map(e=>e.event_key)).size,33)
    assert.equal(cli('sync','run').added_events,0)
    const offline=join(temp,'offline')
    renameSync(entry.root,offline)
    const db=join(home,'projects',binding.project_id,'index.sqlite')
    for (const suffix of ['','-shm','-wal'])
      if (existsSync(db+suffix)) renameSync(db+suffix,join(temp,'detached.sqlite'+suffix))
    assert.ok(!existsSync(path) && !existsSync(db))
    assert.deepEqual(cli('reindex'),{sessions:1,events:33})
    assert.deepEqual(showSession(binding,key,0,100),before)
    renameSync(offline,entry.root)
    assert.equal(cli('sync','run').added_events,0)
    assert.equal(readFileSync(path,'utf8'),jsonl(rows))
  })

  test(source+' scan import batch and sync agree on exclusions and whole-file holds',async t=>{
    const {binding,manifest,key,path,approve,review,rows,user,reply}=fixture(t,source)
    review(jsonl(rows))
    approve()
    const scan=()=>scanSource(binding,'agy',path,manifest)
    const migrate=digest=>migrateSource(binding,'agy',path,digest,manifest)
    const batch=digest=>batchSources(binding,manifest,undefined,digest)
    const report=await scan()
    assert.deepEqual(report.roles,{user:1,assistant:2})
    assert.equal(report.terminal_turn,false)
    assert.equal(report.ignored,rows.length-3)
    const plan=await migrate()
    assert.equal(plan.added,3)
    assert.equal((await batch()).totals.new_events,3)
    assert.equal((await runSync(binding,{dryRun:true})).added_events,3)
    assert.equal(checkpoint(binding,key),undefined)
    await migrate(plan.digest)
    const before=checkpoint(binding,key)
    const events=showSession(binding,key)
    assert.equal((await batch()).totals.new_events,0)
    assert.equal((await runSync(binding)).added_events,0)
    const suffix=[...rows,user,reply]
    const reordered=patch=>jsonl(suffix).trimEnd().split('\n').map((line,i)=>
      i===suffix.length-1?JSON.stringify({...JSON.parse(line),...patch}):line).join('\n')+'\n'
    for (const [bytes,reason] of [
      [reordered({step_index:suffix.length-2}),'AGY_STEP_ORDER'],
      [reordered({step_index:0}),'AGY_STEP_ORDER'],
      [reordered({created_at:'2025-12-31T23:59:59Z'}),'AGY_TIME_ORDER'],
      [jsonl([reply]),'AGY_MISSING_USER'],
      ...[user,reply].flatMap(row=>['ERROR','RUNNING'].map(status=>
        [jsonl([...suffix,{...row,status}]),'INVALID_ROW'])),
      [jsonl([...suffix,{...user,error:'PRIVATE_ERROR'}]),'INVALID_ROW'],
      [jsonl([...suffix,{...user,truncated_fields:['content']}]),'INVALID_ROW'],
      [jsonl([...suffix,{...reply,error:'PRIVATE_ERROR'}]),'INVALID_ROW'],
      [jsonl([...suffix,{...reply,content:'ok<ADDITIONAL_METADATA>PRIVATE_SENTINEL</ADDITIONAL_METADATA>'}]),'INVALID_ROW'],
      [jsonl([...suffix,{...reply,truncated_fields:['content']}]),'INVALID_ROW'],
      [jsonl([...suffix,{...user,content:'<USER_REQUEST>bad'}]),'INVALID_ROW'],
      [jsonl(suffix)+'{','AGY_INCOMPLETE_TURN'],
      [jsonl(suffix).slice(0,-1),'AGY_INCOMPLETE_TURN']
    ]) {
      review(bytes)
      for (const result of [await scan(),await migrate()]) {
        assert.equal(result.status,'held')
        assert.equal(result.reason,reason)
        assert.equal(result.digest,undefined)
      }
      const held=await batch()
      assert.equal(held.sessions[0].status,'held')
      assert.equal(held.sessions[0].reason,reason)
      assert.equal((await batch(held.digest)).stored,0)
      const run=await runSync(binding)
      assert.equal(run.sources[source].last_error,reason)
      assert.equal(run.held,1)
      assert.equal(run.added_events,0)
      assert.deepEqual(checkpoint(binding,key),before)
      assert.deepEqual(showSession(binding,key),events)
    }
    review(jsonl(suffix))
    const next=await batch()
    assert.equal((await batch(next.digest)).stored,1)
    assert.equal((await runSync(binding)).added_events,0)
    assert.equal((await migrate()).added,0)
    assert.equal(showSession(binding,key).events.length,5)
  })

  test(source+' unmapped conversation stays unread until explicit approval',async t=>{
    const {binding,manifest,path,entry,mapping,cases,approve,save}=fixture(t,source)
    const old=approve()
    const id=cases.conflictingProject
    const other=path.replace(conversationId,id)
    const key=localKey(binding.project_id,'agy',id)
    mkdirSync(dirname(other),{recursive:true})
    writeFileSync(other,cases.repeated)
    assert.equal((await scanSource(binding,'agy',other,manifest)).reason,'PROJECT_UNKNOWN')
    assert.equal((await migrateSource(binding,'agy',other,undefined,manifest)).reason,'PROJECT_UNKNOWN')
    const batch=await batchSources(binding,manifest)
    assert.equal(batch.sessions.find(s=>s.session_key===key).reason,'PROJECT_UNKNOWN')
    const run=await runSync(binding)
    assert.equal(run.metrics.read_bytes,Buffer.byteLength(cases.pair))
    assert.equal(run.sources[source].last_error,'PROJECT_UNKNOWN')
    assert.equal(run.held,1)
    assert.equal(run.added_events,2)
    assert.equal(checkpoint(binding,key),undefined)
    entry.conversations.push({...mapping,conversation_id:id})
    save([entry])
    await assert.rejects(runSync(binding),{code:'SCOPE_CHANGED'})
    assert.throws(()=>enableSync(binding,manifest,old.digest),{code:'CONFLICT'})
    assert.equal(approve().expansion.expanded,true)
    assert.equal((await runSync(binding)).added_events,4)
    assert.equal((await runSync(binding)).added_events,0)
    assert.equal(showSession(binding,key).events.length,4)
  })

  test(source+' switch and idle need independent evidence and never create end on replay',async t=>{
    const {binding,approve,user,reply,review,cli}=fixture(t,source)
    const task=n=>'agy-boundary-'+n
    const evidence=[1,2].map(n=>check(binding,task(n),[],[process.execPath,'-e','process.exit(0)'],
      undefined,'verify').evidence_id)
    const question=text=>({...user,content:user.content.replace('다음',text)})
    review(jsonl([question('task_id: agy-unverified'),reply,question(evidence[0]),reply,
      question(evidence[1]),reply]))
    approve()
    const options={now:Date.UTC(2026,0,1,0,0,6),idleMs:60000}
    const first=await runSync(binding,options)
    assert.ok(first.boundaries.skipped_no_evidence>0)
    assert.deepEqual(first.boundaries.events.map(e=>[e.boundary,e.task_id]),[['switch',task(1)]])
    const read=name=>transaction(binding,false,p=>episode(p,name))
    assert.throws(()=>read('agy-unverified'),{code:'INVALID_REFERENCE'})
    assert.throws(()=>read(task(2)),{code:'INVALID_REFERENCE'})
    assert.deepEqual(cli('reindex'),{sessions:1,events:6})
    assert.equal(reconcileBoundaries(binding,options).recovered,0)
    options.now+=60000
    const idle=reconcileBoundaries(binding,options)
    assert.deepEqual(idle.events.map(e=>[e.boundary,e.task_id]),[['idle',task(2)]])
    const prior=[read(task(1)),read(task(2))]
    assert.deepEqual(prior.map(e=>e.evidence_ids),evidence.map(id=>[id]))
    assert.equal((await runSync(binding,options)).boundaries.recovered,0)
    assert.deepEqual([read(task(1)),read(task(2))],prior)
  })
}
