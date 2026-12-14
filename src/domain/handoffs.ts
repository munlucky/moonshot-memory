import { metadata, type Context, base, inputDigest, requestId, requireThat, validator, type Handoff, type RecordV1, type Snapshot } from './records.js'
import { compare } from './check.js'
import type { RecallView } from '../store/recall-index.js'
import type { Project } from '../store/project.js'

const validate = validator<Context & {
  request_id:string, task_id:string, progress:string, next_action:string,
  previous_id?:string, evidence_ids:string[], failed_attempts?:string[]
}>('memory_handoff')
const selection = validator<{task_id?:string, handoff_id?:string, run_id?:string}>('memory_resume')

function closed(p: Project) {
  const ids = new Set<string>()
  for (const {record} of p.entries.values()) {
    if (record.kind !== 'closure') continue
    let id: string | undefined = record.refs[0]!.dst
    while (id && !ids.has(id)) {
      const h: RecordV1 | undefined = p.lookup(id)?.record
      if (h?.kind !== 'handoff' || h.task_id !== record.task_id) break
      ids.add(id)
      id = h.refs.find(r => r.relation === 'previous')?.dst
    }
  }
  return ids
}
export function heads(p: RecallView, task_id?: string, handoff_id?: string) {
  // Every ancestor of a closed head already has an incoming previous edge.
  return p.db.prepare(`SELECT h.id FROM docs h
    WHERE h.kind='handoff' AND (? IS NULL OR h.task_id=?) AND (? IS NULL OR h.id=?)
    AND NOT EXISTS (SELECT 1 FROM refs r JOIN docs d ON d.id=r.src
      WHERE r.dst=h.id AND (r.relation='previous' OR (r.relation='closes' AND d.task_id=h.task_id)))
    ORDER BY h.recorded_at DESC,h.id`).all(task_id??null,task_id??null,handoff_id??null,handoff_id??null)
    .map(row=>p.lookup(String(row.id))?.record).filter((r):r is Handoff=>r?.kind==='handoff')
}

export function handoff(p: Project, data: unknown) {
  const input = {failed_attempts: [], ...validate(data)}
  const tool = 'memory_handoff'
  const id = requestId(p.binding.project_id, tool, input.request_id)
  const digest = inputDigest(tool, input)
  const old = p.lookup(id)?.record
  if (old) {
    requireThat(old.kind === 'handoff' && old.input_digest === digest, 'CONFLICT', 3)
  } else {
    const refs: Handoff['refs'] = []
    if (input.previous_id !== undefined) {
      const parent = p.lookup(input.previous_id)
      requireThat(parent?.record.kind === 'handoff' && parent.record.task_id === input.task_id &&
        !closed(p).has(input.previous_id), 'INVALID_REFERENCE')
      refs.push({relation:'previous', dst:input.previous_id, expected_digest:parent.digest})
    }
    for (const dst of input.evidence_ids) {
      const source = p.lookup(dst)
      requireThat(source?.record.kind === 'evidence', 'INVALID_REFERENCE')
      refs.push({relation:'evidence', dst, expected_digest:source.digest})
    }
    const {task_id, request_id, progress, next_action, failed_attempts} = input
    p.save({...base(p.binding.project_id, task_id, progress, id), kind:'handoff',...metadata(input),
      request_id, input_digest:digest, progress, next_action, failed_attempts, refs})
  }
  return {handoff_id:id, status:'saved'}
}

export function close(p: Project, task: string, head?: string) {
  const choices = heads(p,task,head)
  requireThat(choices.length, 'INVALID_REFERENCE')
  requireThat(choices.length === 1, 'CONFLICT', 3)
  const id = choices[0]!.id
  const record = base(p.binding.project_id, task, '독립 인계 종료')
  p.save({...record, kind:'closure', refs:[{relation:'closes', dst:id,
    expected_digest:p.lookup(id)!.digest}]})
  return {closure_id:record.id, status:'closed'}
}

function latestRuns(p: RecallView, run?: string) {
  const latest = new Map<string, Snapshot>()
  const ids = run
    ? p.db.prepare("SELECT id FROM docs WHERE kind='relay_snapshot' AND run_id=?").all(run)
    : p.db.prepare("SELECT id FROM docs WHERE kind='relay_snapshot'").all()
  for (const {id} of ids) {
    const r = p.lookup(String(id))?.record
    if (r?.kind !== 'relay_snapshot') continue
    const prior = latest.get(r.run_id)
    requireThat(!prior || prior.as_of !== r.as_of,'CONFLICT',3)
    if (!prior || prior.as_of < r.as_of) latest.set(r.run_id,r)
  }
  return [...latest.values()].sort((a,b)=>b.as_of.localeCompare(a.as_of))
}

function snapshotResult(p: RecallView, r: Snapshot) {
  const checks = []
  for (const ref of r.refs) {
    const entry = p.lookup(ref.dst)
    const e = entry?.record
    requireThat(e?.kind === 'evidence' && e.source === 'relay' && e.run_id === r.run_id &&
      e.task_id === r.task_id && entry?.digest === ref.expected_digest,'INVALID_REFERENCE')
    checks.push({id:e.id,kind:e.kind,summary:e.summary,observed:e.observed,
      recorded_at:e.recorded_at,review:'not_applicable',source_ids:[],...compare(e,p.binding.root)})
  }
  const relay = {run_id:r.run_id,phase:r.phase,status:r.status,as_of:r.as_of,landed:r.landed,
    ...(r.activeSliceId && {slice_id:r.activeSliceId}),
    ...(r.verifiedCheckpointSha && {checkpoint_sha:r.verifiedCheckpointSha}),
    ...(r.finalCommitSha && {final_commit_sha:r.finalCommitSha})}
  return {status:'ready',task_ids:[r.task_id],run_ids:[r.run_id],handoffs:[],relay,
    checks:checks.slice(-12),truncated:checks.length>12}
}

export function resume(p: RecallView, data: unknown, environment?: string) {
  const {task_id, handoff_id, run_id} = selection(data)
  const candidates = run_id ? [] : heads(p,task_id,handoff_id)
  const runs = handoff_id ? [] : latestRuns(p,run_id).filter(r => {
    if (run_id && r.run_id === run_id) {
      requireThat(!task_id || task_id === r.task_id,'INVALID_REFERENCE')
      return true
    }
    return !run_id && (!task_id || task_id === r.task_id) && r.status !== 'completed'
  })
  if (runs.length === 1 && !candidates.length) return snapshotResult(p,runs[0]!)
  const tasks = [...new Set([...candidates,...runs].map(h => h.task_id))].sort()
  const status = !tasks.length ? 'none' : tasks.length > 1 ? 'choose_task'
    : runs.length ? 'choose_run' : candidates.length > 1 ? 'choose_handoff' : 'ready'
  const shown = tasks.length === 1 ? candidates.slice(0,12) : []
  const handoffs = shown.map(h => ({
    id:h.id, kind:h.kind, summary:h.summary, task_id:h.task_id, next_action:h.next_action,
    failed_attempts:h.failed_attempts, recorded_at:h.recorded_at, review:'not_applicable',
    comparison:'not_applicable', reason:'작업 기록',
    source_ids:h.refs.filter(r => r.relation === 'evidence').map(r => r.dst)
  }))
  const checks = []
  if (status === 'ready') {
    for (const ref of shown[0]!.refs) {
      if (ref.relation !== 'evidence') continue
      const entry = p.lookup(ref.dst)
      const e = entry?.record
      if (e?.kind !== 'evidence' || (ref.expected_digest && ref.expected_digest !== entry?.digest)) {
        // A missing check has no known recorded_at. Keep its ID on the handoff.
        handoffs[0]!.comparison = 'unknown'
        handoffs[0]!.reason = '근거 누락 또는 무결성 불일치'
      } else {
        checks.push({id:e.id, kind:e.kind, summary:e.summary, recorded_at:e.recorded_at,
          observed:e.observed, review:'not_applicable', source_ids:[],
          ...compare(e, p.binding.root, environment)})
      }
    }
  }
  return {status, task_ids:tasks.slice(0,12), handoffs, checks,
    run_ids:status === 'choose_run' ? runs.slice(0,12).map(r=>r.run_id) : [],
    truncated:tasks.length > 12 || (tasks.length === 1 && (candidates.length > 12 || runs.length > 12))}
}
