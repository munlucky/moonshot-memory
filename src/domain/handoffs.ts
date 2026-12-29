import { metadata, type Context, base, inputDigest, requestId, requireThat, validator, type Handoff, type RecordV1, type Snapshot } from './records.js'
import { compare } from './check.js'
import { safeAll, safeText } from './screen.js'
import type { RecallView } from '../store/recall-index.js'
import type { Project } from '../store/project.js'

const validate = validator<Context & {
  request_id:string, task_id:string, progress:string, next_action:string, goal?: string, plan?: string[],
  previous_id?:string, evidence_ids:string[], failed_attempts?:string[]
}>('memory_handoff')
const selection = validator<{task_id?:string, handoff_id?:string, run_id?:string}>('memory_resume')

// A closure ends only handoffs of its own task.
function closed(p: Project, task: string) {
  const ids = new Set<string>()
  for (const row of p.db.prepare("SELECT id FROM docs WHERE kind='closure' AND task_id=?").all(task)) {
    const record = p.lookup(String(row.id))?.record
    if (record?.kind !== 'closure') continue
    let ref:Handoff['refs'][number]|undefined = record.refs[0]
    while (ref && !ids.has(ref.dst)) {
      const entry = p.lookup(ref.dst)
      const h:RecordV1|undefined = entry?.record
      if (!ref.expected_digest || entry?.digest!==ref.expected_digest || h?.kind!=='handoff' || h.task_id!==record.task_id) break
      ids.add(h.id)
      ref = h.refs.find(r=>r.relation==='previous')
    }
  }
  return ids
}
export function heads(p: RecallView, task_id?: string, handoff_id?: string) {
  return headIds(p,task_id,handoff_id).map(id=>p.lookup(id)?.record).filter((r):r is Handoff=>r?.kind==='handoff')
}
export function headIds(p: RecallView, task_id?: string, handoff_id?: string) {
  // Every ancestor of a closed head already has an incoming previous edge.
  return p.db.prepare(`SELECT h.id FROM docs h
    WHERE h.kind='handoff' AND (? IS NULL OR h.task_id=?) AND (? IS NULL OR h.id=?)
    AND NOT EXISTS (SELECT 1 FROM refs r JOIN docs d ON d.id=r.src
      WHERE r.dst=h.id AND d.task_id=h.task_id AND r.expected_digest=h.digest AND r.relation IN ('previous','closes'))
    ORDER BY h.recorded_at DESC,h.id`).all(task_id??null,task_id??null,handoff_id??null,handoff_id??null)
    .map(row=>String(row.id))
}

export function handoff(p: Project, data: unknown) {
  const given = {failed_attempts: [], ...validate(data)}
  const {progress, next_action, failed_attempts, goal, plan} = given
  const input = {...given, ...safeAll({progress, next_action, failed_attempts,
    ...(goal !== undefined && {goal}), ...(plan !== undefined && {plan})})}
  validate(input)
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
        !closed(p,input.task_id).has(input.previous_id), 'INVALID_REFERENCE')
      refs.push({relation:'previous', dst:input.previous_id, expected_digest:parent.digest})
    }
    for (const dst of input.evidence_ids) {
      const source = p.lookup(dst)
      requireThat(source?.record.kind === 'evidence', 'INVALID_REFERENCE')
      refs.push({relation:'evidence', dst, expected_digest:source.digest})
    }
    const {task_id, request_id, progress, next_action, failed_attempts, goal, plan} = input
    p.save({...base(p.binding.project_id, task_id, progress, id), kind:'handoff',...metadata(input),
      request_id, input_digest:digest, progress, next_action, failed_attempts,
      ...(goal !== undefined && {goal}), ...(plan !== undefined && {plan}), refs})
  }
  return {handoff_id:id, status:'saved'}
}

export function close(p: Project, task: string, head?: string) {
  const lazy = !p.whole
  let choices = heads(p,task,head)
  // A damaged handoff brought the full scan. An earlier one may be open again.
  if (lazy && p.whole) choices = heads(p,task,head)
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
  const observations = new Map<string,string>()
  for (const ref of r.refs) {
    const entry = p.lookup(ref.dst)
    const e = entry?.record
    requireThat(e?.kind === 'evidence' && e.source === 'relay' && e.run_id === r.run_id &&
      e.task_id === r.task_id && entry?.digest === ref.expected_digest,'INVALID_REFERENCE')
    checks.push({id:e.id,kind:e.kind,summary:e.summary,observed:e.observed,
      recorded_at:e.recorded_at,review:'not_applicable',source_ids:[],...compare(e,p.binding.root,undefined,observations)})
  }
  const relay = {run_id:r.run_id,phase:r.phase,status:r.status,as_of:r.as_of,landed:r.landed,
    ...(r.activeSliceId && {slice_id:r.activeSliceId}),
    ...(r.verifiedCheckpointSha && {checkpoint_sha:r.verifiedCheckpointSha}),
    ...(r.finalCommitSha && {final_commit_sha:r.finalCommitSha})}
  return {status:'ready',task_ids:[r.task_id],run_ids:[r.run_id],handoffs:[],relay,
    checks:checks.slice(-12),truncated:checks.length>12}
}

// An update that repeats neither goal nor plan keeps the latest ones of the same task.
function aim(p: RecallView, head: Handoff) {
  let goal = head.goal, plan = head.plan, at: Handoff|undefined = head
  for (let hops=0; at && (goal===undefined || plan===undefined) && hops<200; hops++) {
    const previous:Handoff['refs'][number]|undefined = at.refs.find(r=>r.relation==='previous')
    if (!previous) break
    const parent = p.lookup(previous.dst)
    if (!parent || !previous.expected_digest || parent.digest!==previous.expected_digest || parent.record.kind!=='handoff' || parent.record.task_id!==head.task_id) break
    at = parent.record
    goal ??= at?.goal
    plan ??= at?.plan
  }
  return {goal,plan}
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
    // In full, however long: the start of a session shows only what fits.
    ...(status === 'ready' && safeAll(aim(p,h))),
    failed_attempts:h.failed_attempts, recorded_at:h.recorded_at, review:'not_applicable',
    comparison:'not_applicable', reason:'작업 기록',
    source_ids:h.refs.filter(r => r.relation === 'evidence').map(r => r.dst)
  }))
  const checks = []
  if (status === 'ready') {
    const observations = new Map<string,string>()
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
          ...compare(e, p.binding.root, environment, observations)})
      }
    }
  }
  return {status, task_ids:tasks.slice(0,12), handoffs, checks,
    run_ids:status === 'choose_run' ? runs.slice(0,12).map(r=>r.run_id) : [],
    truncated:tasks.length > 12 || (tasks.length === 1 && (candidates.length > 12 || runs.length > 12))}
}

// Codex loads tool descriptions only on demand, so it never learned to save a goal. Say it at the start.
export const KEEP_GOALS = 'Moonshot Memory keeps the goal and plan of each piece of work across sessions. When the user sets or changes a goal or a plan, ' +
  'call memory_handoff before you answer, with goal in their words, plan as steps, and one task_id for that piece of work. ' +
  'Update it when a step is finished. Do not do this for a request that is done in this session. ' +
  'When the user says that a rule listed below holds in all their projects, run: moonmem everywhere ID. ' +
  'When the user says that this memory got something wrong or was no help, run: moonmem auto note "their words"'

const OPEN_WORK = 'Open work in this project, one block per task. When the user\'s request continues one of these tasks, treat its goal and plan ' +
  'as the top context and continue from its next step. When the request is about something else, ignore this section. What the user says now ' +
  'always comes first. Only the user changes a goal: when they do, save it with memory_handoff under the same task_id.'
const RECENT_MS = 14*86400_000

// Goals belong to a task, not to the project. Closing the task removes the block.
// Qwen's memory_resume takes no arguments, so there the command reads one task.
export function openWork(p: RecallView, limit = 2500, now = Date.now(), byCommand = false, expires?:(at:number)=>void) {
  const how = byCommand ? 'moonmem resume --task and the name after ##' : 'memory_resume and this task_id'
  const blocks: string[] = []
  const shown = new Set<string>()
  let hidden = false
  let left = limit-Buffer.byteLength(OPEN_WORK)
  const open=heads(p), counts=new Map<string,number>()
  for (const head of open) {
    counts.set(head.task_id,(counts.get(head.task_id) ?? 0)+1)
    expires?.(Date.parse(head.recorded_at)+RECENT_MS+1)
  }
  for (const head of open) {
    if (shown.has(head.task_id) || now-Date.parse(head.recorded_at)>RECENT_MS) continue
    shown.add(head.task_id)
    if (counts.get(head.task_id)!>1) {
      const block=safeText('## '+head.task_id+'\nMultiple branches. Use '+how+' and choose a handoff before continuing.')
      const size=Buffer.byteLength(block)+2
      if (blocks.length===3 || size>left) { hidden=true; continue }
      blocks.push(block)
      left-=size
      continue
    }
    const {goal,plan} = aim(p,head)
    if (goal===undefined) continue
    if (blocks.length===3) { hidden = true; break }
    const write = (steps:string[]) => safeText([`## ${head.task_id} (${head.recorded_at.slice(0,10)})`,'Goal: '+goal,...steps,'Next: '+head.next_action].join('\n'))
    // A plan that does not fit is named, not cut: half a plan looks like a whole one. A long task must not hide the others.
    const block = [write((plan ?? []).map((step,i)=>`${i+1}. ${step}`)),
      ...(plan?.length ? [write([`Plan: ${plan.length} steps, not shown. Read them with ${how}.`])] : [])]
      .find(text=>Buffer.byteLength(text)+2<=left)
    if (!block) { hidden = true; continue }
    left -= Buffer.byteLength(block)+2
    blocks.push(block)
  }
  if (hidden) {
    const footer='More open tasks are not shown. Find them with memory_resume.'+(byCommand ? ' Read one with: moonmem resume --task ID' : '')
    const size=Buffer.byteLength(footer)+2
    while (blocks.length && size>left) left+=Buffer.byteLength(blocks.pop()!)+2
    if (size<=left) blocks.push(footer)
  }
  return blocks.length ? [OPEN_WORK,...blocks].join('\n\n') : ''
}
