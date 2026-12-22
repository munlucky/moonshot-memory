import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve,join } from 'node:path'
import { mkdtempSync,mkdirSync,rmSync,readdirSync,readFileSync,writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { importStatus } from '../dist/adapters/relay/import.js'
import { resume,handoff } from '../dist/domain/handoffs.js'
import { recall,read } from '../dist/retrieval/query.js'
import { catalog } from '../dist/domain/records.js'

const validate = new Ajv2020({strict:false}).compile(catalog.find(t=>t.name==='memory_resume').outputSchema)
const timestamp = '2026-12-12T01:02:03.000Z'
const sha = 'a'.repeat(40)
function fixture(t) {
  const dir = mkdtempSync(resolve('p1-'))
  const prev = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = dir
  t.after(()=>{
    if (prev === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = prev
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  const b = bind(dir)
  const run = (action,rebuild=false)=>withProject(b,action,rebuild)
  const get = (args={}) => run(p=>{
    const result = resume(p,args)
    assert.ok(validate(result),JSON.stringify(validate.errors))
    return result
  })
  const save = (raw,task='T1') => {
    const pending = importStatus(b,raw.runId,task,raw)
    if (pending.status !== 'confirmation_required') return pending
    assert.equal(pending.worktreePath,raw.worktreePath)
    return importStatus(b,raw.runId,task,raw,pending.digest)
  }
  return {b,run,get,save,dir}
}
function verification(id,extra={}) {
  return {id,eventType:'verification',timestamp,invocationId:'invoke',details:{
    commandIndex:0,sliceId:'S1',attemptId:'A1',phase:'slice',passed:true,exitCode:0,
    timedOut:false,processSettled:true,command:'DO_NOT_COPY',stdoutLogPath:'DO_NOT_COPY',...extra}}
}
function status(runId='R1',value='paused_blocked') {
  return {runId,agent:'codex',status:value,executionPhase:'final_gate',landed:false,
    activeSliceId:'S2',worktreePath:'DO_NOT_COPY',startBaselineSha:sha,verifiedCheckpointSha:sha,
    lastJevReport:'DO_NOT_COPY',slices:[{sliceId:'S1',status:'completed',verifiedCommitSha:sha}],
    timeline:[
      {id:'A1',timestamp,eventType:'attempt',details:{sliceId:'S1',turnSettled:true,
        restoreAction:'restore_checkpoint',restoredToSha:sha,workerSignal:'DO_NOT_COPY'}},
      {id:'A2',timestamp,eventType:'preserved_changes',details:{sliceId:'S1',turnSettled:true,
        restoreAction:'keep',attemptCommitSha:sha,changedPaths:['DO_NOT_COPY']}},
      verification('E1',{passed:false,exitCode:1}),verification('E2',{attemptId:'A3'}),
      verification('E3',{phase:'final_gate',attemptId:'A4',passed:false,exitCode:2}),
      {id:'C1',timestamp,eventType:'decision_call',details:{role:'jev',trigger:'final_acceptance_review',
        action:'approve_completion',endedAt:timestamp,errorMessage:'DO_NOT_COPY'}},
      {id:'C2',timestamp,eventType:'decision_call',details:{role:'advisor',endedAt:null}},
      {id:'I',timestamp,eventType:'invocation_end',details:{endStatus:'completed',observedError:'DO_NOT_COPY'}}
    ]}
}

test('CLI invokes only status with separate arguments and retains as_of on failure',t=>{
  const {dir,get} = fixture(t)
  const runtime = join(dir,'relay-home')
  const bin = join(runtime,'dist','src','cli')
  mkdirSync(bin,{recursive:true})
  const entry = join(bin,'relay.js')
  const raw = status('R one')
  writeFileSync(entry,`
    if (JSON.stringify(process.argv.slice(2)) !== '["status","--run-id","R one","--timeline","--json"]')
      process.exit(3)
    console.log(JSON.stringify(${JSON.stringify(raw)}))
  `)
  function invoke(extra=[],exit=0) {
    const r = spawnSync(process.execPath,[resolve('dist/cli/main.js'),'relay','import',
      '--run','R one','--task','T1','--json',...extra],{cwd:dir,encoding:'utf8',timeout:10000,
      env:{...process.env,MOONSHOT_RELAY_HOME:runtime}})
    assert.equal(r.status,exit,r.stdout)
    return JSON.parse(r.stdout)
  }
  const preview = invoke()
  assert.equal(preview.status,'confirmation_required')
  const first = invoke(['--confirm',preview.digest])
  assert.equal(first.new_checks,3)
  assert.equal(invoke().created,false)
  writeFileSync(entry,"console.error('DO_NOT_COPY');process.exit(1)")
  assert.equal(invoke([],4).code,'RELAY_UNAVAILABLE')
  assert.equal(get().relay.as_of,first.as_of)
})

test('confirmation binds run, task, project, worktree and baseline before writing',t=>{
  const {b,dir,save,get} = fixture(t)
  const raw = status()
  const preview = importStatus(b,'R1','T1',raw)
  assert.equal(preview.status,'confirmation_required')
  assert.equal(get().status,'none')
  assert.throws(()=>importStatus(b,'R1','T1',{...raw,startBaselineSha:'b'.repeat(40)},preview.digest),/CONFLICT/)
  assert.throws(()=>importStatus(b,'R9','T1',raw),/CONFLICT/)
  save(raw)
  assert.throws(()=>save(raw,'T2'),/CONFLICT/)
  assert.throws(()=>save({...raw,worktreePath:'elsewhere'}),/CONFLICT/)
  const other = join(dir,'another')
  mkdirSync(other)
  assert.throws(()=>importStatus(bind(other),'R1','T1',raw),/CONFLICT/)
  assert.throws(()=>get({task_id:'T2',run_id:'R1'}),/INVALID_REFERENCE/)
  assert.equal(get({run_id:'missing'}).status,'none')
})

test('R03 R04 R08–R13 snapshot status, allowlist, conflicts, dedup and landing',async t=>{
  const {b,dir,save,get,run} = fixture(t)
  const raw = status()
  assert.equal(save(raw).new_checks,3)
  const first = get()
  assert.equal(first.relay.status,'paused_blocked')
  assert.deepEqual(first.checks.map(c=>[c.phase,c.attempt_id,c.observed,c.comparison]),[
    ['slice','A1','failed','unknown'],['slice','A3','passed','unknown'],['final_gate','A4','failed','unknown']])
  assert.equal(save(raw).created,false)
  assert.deepEqual(get(),first)
  const changed = structuredClone(raw)
  changed.timeline[2].details.exitCode = 7
  assert.throws(()=>save(changed),/CONFLICT/)
  assert.deepEqual(get(),first)
  const path = join(dir,'projects',b.project_id)
  const snapshot = JSON.parse(readFileSync(join(path,'relay',readdirSync(join(path,'relay'))[0])))
  assert.equal(snapshot.attempts[0].restoredToSha,sha)
  assert.equal(snapshot.attempts[1].eventType,'preserved_changes')
  assert.equal(snapshot.decisions.length,1)
  for (const folder of ['relay','evidence']) {
    for (const name of readdirSync(join(path,folder))) {
      assert.doesNotMatch(readFileSync(join(path,folder,name),'utf8'),/DO_NOT_COPY|invocationId|lastJevReport/)
    }
  }
  const done = {...raw,status:'completed',finalCommitSha:sha}
  assert.equal(save(done).new_checks,0)
  assert.equal(get().status,'none')
  assert.equal(get({run_id:'R1'}).relay.landed,false)
  await new Promise(resolve=>setTimeout(resolve,5))
  assert.equal(save({...done,landed:true}).new_checks,0)
  run(()=>{},true)
  assert.equal(get({run_id:'R1'}).relay.landed,true)
  assert.equal(readdirSync(join(path,'relay')).length,3)
  assert.equal(readdirSync(join(path,'evidence')).length,3)
  const result = run(p=>recall(p,{query:'Relay',run_id:'R1'}))
  assert.equal(result.evidence.length,3)
  assert.equal(run(p=>recall(p,{query:'Relay',run_id:'other'})).evidence.length,0)
  const batch = run(p=>read(p,{ids:[result.evidence[0].id],window:2}))
  assert.equal(batch.records.length,3)
  assert.ok(batch.records.every(r=>r.run_id==='R1' && r.comparison==='unknown'))
})

test('R01 R02 R05–R07 running, paused, unsettled and mixed independent selection',t=>{
  const {save,get,run} = fixture(t)
  const running = status('R1','running')
  running.timeline.push(verification('pending',{processSettled:false}))
  assert.equal(save(running).new_checks,3)
  assert.equal(get().checks.at(-1).phase,'final_gate')
  assert.equal(get().checks.at(-1).observed,'failed')
  assert.equal(get().relay.status,'running')
  for (const state of ['paused_clarification','paused_judge_unavailable','paused_blocked','halted_budget','halted_unsettled']) {
    const raw = status(state,state)
    raw.timeline = [verification('X',{processSettled:false,timedOut:true}),verification('Y',{timedOut:true})]
    save(raw)
    const result = get({run_id:state})
    assert.equal(result.relay.status,state)
    assert.deepEqual(result.checks.map(c=>c.observed),['unsettled','timed_out'])
  }
  assert.equal(get().status,'choose_run')
  const h = run(p=>handoff(p,{task_id:'T1',request_id:'h',progress:'p',next_action:'n',evidence_ids:[]}))
  assert.equal(get().handoffs[0].id,h.handoff_id)
  assert.equal(get({handoff_id:h.handoff_id}).run_ids.length,0)
  assert.equal(get({run_id:'R1'}).handoffs.length,0)
  save(status('R2'),'T2')
  assert.equal(get().status,'choose_task')
})
