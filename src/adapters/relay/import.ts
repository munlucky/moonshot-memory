import { executable } from '../executable.js'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from '../../domain/z.js'
import { connectRun, type Binding } from '../../store/bindings.js'
import { withProject, type Project } from '../../store/project.js'
import { base, Fault, hash, inputDigest, requestId, requireThat, schema,
  type Snapshot, type RelayCheck } from '../../domain/records.js'
import { attempt, decision, state, timestamp, verification } from '../../domain/relay.js'

const id = z.string().min(1).max(128)
const wire = state.extend({
  runId:id,worktreePath:z.string().min(1),
  timeline:z.array(z.object({id,eventType:id,invocationId:id.nullish(),timestamp,
    details:z.record(z.string(),z.unknown())}))
})

function projectTimeline(binding: Binding, run: string, task: string, raw: unknown) {
  const {timeline,runId,worktreePath,executionPhase, ...fields} = wire.parse(raw)
  requireThat(runId === run,'CONFLICT',3)
  const target = {run_id:run,task_id:task,worktreePath,startBaselineSha:fields.startBaselineSha}
  const attempts: Snapshot['attempts'] = []
  const decisions: Snapshot['decisions'] = []
  const events = new Map<string,RelayCheck>()
  const project = binding.project_id
  for (const event of timeline) {
    const {id:event_id,eventType,details,timestamp:at,invocationId} = event
    if (eventType === 'attempt' || eventType === 'preserved_changes') {
      attempts.push({id:event_id,eventType,timestamp:at,...attempt.parse(details)})
    } else if (eventType === 'decision_call' && timestamp.safeParse(details.endedAt).success) {
      decisions.push({id:event_id,...decision.parse(details)})
    } else if (eventType === 'verification') {
      const v = verification.parse(details)
      // A running snapshot can already have settled final-gate checks (cases.json R1).
      if (fields.status === 'running' && !v.processSettled) continue
      const observed = !v.processSettled ? 'unsettled' : v.timedOut ? 'timed_out' : v.passed ? 'passed' : 'failed'
      const key = requestId(project,'relay',JSON.stringify([run,eventType,event_id]))
      const record: RelayCheck = {
        ...base(project,task,'Relay ' + v.phase + ' ' + observed,key), recorded_at:at,
        kind:'evidence',source:'relay',run_id:run,event_id,label:'Relay verification',
        observed,observed_at:at,phase:v.phase,attempt_id:v.attemptId,slice_id:v.sliceId,
        command_index:v.commandIndex,exit_code:v.exitCode,passed:v.passed,timed_out:v.timedOut,
        process_settled:v.processSettled,refs:[],
        session_id:invocationId ? inputDigest('relay session',[run,invocationId]) : undefined
      }
      const prior = events.get(key)
      requireThat(!prior || inputDigest('event',prior) === inputDigest('event',record),'CONFLICT',3)
      events.set(key,record)
    }
  }
  const refs = [...events.values()].map(r => ({relation:'evidence' as const,dst:r.id,
    expected_digest:hash(JSON.stringify(r) + '\n')}))
  const content = {...fields,run_id:run,phase:executionPhase,attempts,decisions,refs}
  const key = requestId(project,'relay_snapshot',inputDigest(task,content))
  const header = base(project,task,'Relay ' + fields.status,key)
  const snapshot: Snapshot = {...header,kind:'relay_snapshot',as_of:header.recorded_at,...content}
  schema.parse(snapshot)
  for (const r of events.values()) schema.parse(r)
  return {snapshot,target,events}
}

function save(p: Project, {snapshot,events}: ReturnType<typeof projectTimeline>) {
  const missing = []
  for (const ref of snapshot.refs) {
    const prior = p.entries.get(ref.dst)
    if (prior) requireThat(prior.digest === ref.expected_digest,'CONFLICT',3)
    else missing.push(events.get(ref.dst)!)
  }
  const existing = p.entries.get(snapshot.id)?.record
  const previous = [...p.entries.values()].map(e=>e.record)
    .filter((r): r is Snapshot => r.kind === 'relay_snapshot' && r.run_id === snapshot.run_id)
    .sort((a,b)=>b.as_of.localeCompare(a.as_of))[0]
  if (existing) requireThat(existing.kind === 'relay_snapshot' && previous?.id === existing.id,'CONFLICT',3)
  else requireThat(!previous || previous.as_of < snapshot.as_of,'CONFLICT',3)
  for (const record of missing) p.save(record)
  if (!existing) p.save(snapshot)
  return {snapshot_id:snapshot.id,as_of:existing?.as_of ?? snapshot.as_of,created:!existing,
    new_checks:missing.length}
}

export function importStatus(binding: Binding, run: string, task: string, raw: unknown, confirm?: string) {
  let projection
  try {
    projection = projectTimeline(binding,run,task,raw)
  } catch (error) {
    if (error instanceof Fault) throw error
    throw new Fault('INVALID_RELAY_STATUS',3)
  }
  const preview = connectRun(binding,projection.target,confirm)
  if (preview) return preview
  return withProject(binding,p=>save(p,projection))
}

export function importRun(binding: Binding, run: string, task: string, confirm?: string) {
  requireThat(id.safeParse(run).success && !run.startsWith('-') && id.safeParse(task).success)
  const runtime = join(process.env.MOONSHOT_RELAY_HOME || join(homedir(),'.moonshot-relay'),'dist','src','cli','relay.js')
  const args = ['status','--run-id',run,'--timeline','--json']
  const local = existsSync(runtime)
  const [command,...prefix]=local ? [process.execPath,runtime] : executable('relay')
  requireThat(command,'RELAY_UNAVAILABLE',4)
  const result = spawnSync(command,[...prefix,...args],
    {cwd:binding.root,encoding:'utf8',shell:false,timeout:30000,maxBuffer:32*1024*1024})
  requireThat(result.status === 0 && !result.error,'RELAY_UNAVAILABLE',4)
  let raw
  try { raw = JSON.parse(result.stdout) }
  catch { throw new Fault('INVALID_RELAY_STATUS',3) }
  return importStatus(binding,run,task,raw,confirm)
}
