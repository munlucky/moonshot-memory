import { boundaryCache } from './boundary-cache.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Fault, requireThat } from '../../domain/records.js'
import { clearText, safeMetadata, task, type SessionEvent } from '../../domain/session.js'
import { home, type Binding } from '../../store/bindings.js'
import { derive, extractDecisionClaims } from '../../store/episodes.js'
import { loadLinkCatalog, type LinkCatalogFilter, type ProjectLinkCatalog } from './boundary-catalog.js'
import type { Project } from '../../store/project.js'
import {
  count, load, sessionIds, state, transaction, valid,
  type BoundaryEntry, type State
} from '../../store/session-index.js'
import { confirmBoundary, recordPendingBoundary, sameBoundaryKey } from './boundary-state.js'
export { confirmBoundary, recordPendingBoundary } from './boundary-state.js'
import { episodeId, linksBySession, sessionLinksSummary, type SessionLinkRecord } from '../../store/session-links.js'
import { resolveTerminalHint, TERMINAL_CONFIRMED_REASON } from './decision.js'
import { loadSyncState, type SyncState } from './sync-state.js'

export const DEFAULT_IDLE_MS = 30 * 60 * 1000

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g
const TASK_TAG_RE = /\btask_id\s*[:=]\s*([\p{L}\p{N}_.:-]{1,128})/gu
const RUN_TAG_RE = /\brun_id\s*[:=]\s*([A-Za-z0-9_.:-]{1,128})/g

import type {
  BoundaryKind, BoundaryOptions, BoundaryStage, BoundaryRecoveryReport, HeldRange, RecoveredBoundaryEvent,
  SessionTerminalHint, BoundaryFailure
} from './boundary-types.js'
export type * from './boundary-types.js'

type SeqEvidence = { seq: number, evidence_ids: string[] }

type DetectedBoundary = {
  boundary: BoundaryKind
  task_id: string
  first_seq: number
  last_seq: number
  evidence_ids: string[]
  perSeq?: SeqEvidence[]
  fromPending?: boolean
}

type SessionScan = {
  session_key: string
  pending: BoundaryEntry[]
  held: HeldRange[]
  detected: DetectedBoundary[]
  skipped_no_evidence: number
  existingLinks: SessionLinkRecord[]
}

function readAllSessionEvents(p: Project, s: State): SessionEvent[] {
  if (!s.count) return []
  const locations = p.db.prepare(
    `SELECT e.seq, e.event_key, e.segment_id, e.byte_start, e.byte_length, e.task_id, s.digest
     FROM session_events e JOIN session_segments s
       ON e.segment_id = s.segment_id AND e.session_key = s.session_key AND e.host = s.host
     WHERE e.host = ? AND e.session_key = ?
     ORDER BY e.seq`
  ).all(s.host, s.session_key)
  valid(locations.length === s.count)
  let currentId: string | undefined
  let rowMap = new Map<number, ReturnType<typeof load>['rows'][number]>()
  return locations.map((loc, i) => {
    const segId = String(loc.segment_id)
    if (currentId !== segId) {
      const part = load(p, s.session_key, segId, String(loc.digest))
      rowMap = new Map(part.rows.map(r => [r.offset, r]))
      currentId = segId
    }
    const row = rowMap.get(Number(loc.byte_start))
    valid(row && row.length === Number(loc.byte_length) && row.event.seq === i &&
      row.event.event_key === String(loc.event_key))
    return row.event
  })
}

function nearestEventIndex(events: SessionEvent[], atMs: number, idleMs: number): number | undefined {
  if (!events.length || !Number.isFinite(atMs)) return undefined
  let bestIdx: number | undefined
  for (let i = 0; i < events.length; i++) {
    const t = Date.parse(events[i]!.observed_at)
    if (t <= atMs) bestIdx = i
    else break
  }
  if (bestIdx !== undefined) {
    const diff = atMs - Date.parse(events[bestIdx]!.observed_at)
    return diff < idleMs ? bestIdx : undefined
  }
  const firstDiff = Date.parse(events[0]!.observed_at) - atMs
  return firstDiff >= 0 && firstDiff < idleMs ? 0 : undefined
}

type EventAnchor = {
  tasks: Set<string>
  evidenceByTask: Map<string, Set<string>>
}

function addAnchor(anchor: EventAnchor, taskId: string, evidenceIds: string[] = []) {
  if (!task.safeParse(taskId).success || !clearText(taskId)) return
  anchor.tasks.add(taskId)
  if (evidenceIds.length) {
    const set = anchor.evidenceByTask.get(taskId) ?? new Set<string>()
    for (const id of evidenceIds) set.add(id)
    anchor.evidenceByTask.set(taskId, set)
  }
}

type Turn = {
  first_seq: number
  last_seq: number
  first_at: number
  last_at: number
  gapBefore: boolean
  task: string | 'ambiguous' | undefined
  evidenceByTask: Map<string, Set<string>>
  perSeqByTask: Map<string, SeqEvidence[]>
}

// Only what these sessions name can link them. Every other record stays unread.
function collectCatalogFilter(items: Array<{ session_key: string, events: SessionEvent[] }>): LinkCatalogFilter {
  const ids = new Set<string>()
  const runIds = new Set<string>()
  const sessionKeys = new Set<string>()
  for (const item of items) {
    sessionKeys.add(item.session_key)
    for (const e of item.events) {
      if (e.evidence_id) ids.add(e.evidence_id)
      if (e.masking === 'clear' && e.body && (e.role === 'user' || e.role === 'assistant')) {
        for (const match of e.body.matchAll(UUID_RE)) ids.add(match[0]!)
        for (const match of e.body.matchAll(RUN_TAG_RE)) runIds.add(match[1]!)
      }
    }
  }
  return { ids, runIds, sessionKeys }
}

function detectSessionBoundaries(
  events: SessionEvent[],
  sessionKey: string,
  catalog: ProjectLinkCatalog,
  hint: SessionTerminalHint,
  idleMs: number,
  now: number
) {
  const held: HeldRange[] = []
  const isDecision = (e: SessionEvent) => e.role === 'user' && e.masking === 'clear' &&
    !e.parent_session_key && e.body && extractDecisionClaims(e.body).length > 0
  if (!events.length) return { held, detected: [], skipped_no_evidence: 0 }

  // Plain assistant task tags can expose conflicts but cannot establish user attribution alone.
  const attributable = new Set<number>()
  const anchors: EventAnchor[] = events.map(() => ({ tasks: new Set(), evidenceByTask: new Map() }))
  const indexByEventKey = new Map<string, number>()
  for (let i = 0; i < events.length; i++) {
    indexByEventKey.set(events[i]!.event_key, i)
  }

  // 1. Per-event explicit metadata and clear-body verified UUID / structured references.
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    const anchor = anchors[i]!
    if (e.task_id) addAnchor(anchor, e.task_id)
    if (e.evidence_id) {
      const ev = catalog.evidenceById.get(e.evidence_id)
      if (ev) addAnchor(anchor, ev.task_id, [ev.id])
    }
    if (e.masking === 'clear' && e.body && (e.role === 'user' || e.role === 'assistant')) {
      for (const match of e.body.matchAll(UUID_RE)) {
        const id = match[0]!
        const h = catalog.handoffsById.get(id)
        if (h) { addAnchor(anchor, h.task_id, h.evidence_ids); continue }
        const ev = catalog.evidenceById.get(id)
        if (ev) { addAnchor(anchor, ev.task_id, [ev.id]); continue }
        const rs = catalog.relayById.get(id)
        if (rs) addAnchor(anchor, rs.task_id, rs.evidence_ids)
      }
      for (const match of e.body.matchAll(RUN_TAG_RE)) {
        const runId = match[1]!
        const runs = catalog.relayByRunId.get(runId)
        if (!runs || !runs.length) continue
        const distinctTasks = new Set(runs.map(r => r.task_id))
        if (distinctTasks.size !== 1) continue
        const latest = [...runs].sort((a, b) => b.as_of.localeCompare(a.as_of))[0]!
        const allEv = [...new Set(runs.flatMap(r => r.evidence_ids))]
        addAnchor(anchor, latest.task_id, allEv)
      }
      if (anchor.tasks.size) attributable.add(i)
      for (const match of e.body.matchAll(TASK_TAG_RE)) {
        const candidate = match[1]!
        if (task.safeParse(candidate).success && safeMetadata(candidate)) addAnchor(anchor, candidate)
      }
    }
    if (e.task_id || (e.role === 'user' && anchor.tasks.size)) attributable.add(i)
  }

  // 2. Host-event-linked verified checks matching (host, session_key).
  for (const ev of catalog.evidenceBySession.get(sessionKey) ?? []) {
    const exact = ev.event ? indexByEventKey.get(ev.event.event_key) : undefined
    const targetIdx = exact ?? nearestEventIndex(events, Date.parse(ev.observed_at), idleMs)
    if (targetIdx !== undefined) addAnchor(anchors[targetIdx]!, ev.task_id, [ev.id])
  }

  // 3. Host-event-linked explicit handoffs matching (host, session_key).
  for (const h of catalog.handoffsBySession.get(sessionKey) ?? []) {
    const exact = h.event ? indexByEventKey.get(h.event.event_key) : undefined
    const targetIdx = exact ?? nearestEventIndex(events, Date.parse(h.recorded_at), idleMs)
    if (targetIdx !== undefined) {
      if (exact !== undefined) attributable.add(targetIdx)
      addAnchor(anchors[targetIdx]!, h.task_id, h.evidence_ids)
    }
  }

  const eventTask = (i: number): string | 'ambiguous' | undefined => {
    const t = anchors[i]!.tasks
    if (t.size === 0) return undefined
    if (t.size === 1) return [...t][0]!
    return 'ambiguous'
  }

  // 4. Partition into turns, splitting on idle gaps, explicit task transitions, or new user prompts after responses.
  const turns: Turn[] = []
  let curStart = 0
  let curHasNonUser = events[0]!.role !== 'user'
  let curTask: string | 'ambiguous' | undefined = eventTask(0)
  let curGapBefore = false

  const finalizeTurn = (start: number, end: number, gapBefore: boolean): Turn => {
    const distinct = new Set<string>()
    let ambiguous = false
    const evidenceByTask = new Map<string, Set<string>>()
    const perSeqByTask = new Map<string, SeqEvidence[]>()
    for (let k = start; k <= end; k++) {
      const a = anchors[k]!
      if (a.tasks.size > 1) ambiguous = true
      for (const tid of a.tasks) distinct.add(tid)
      for (const [tid, ids] of a.evidenceByTask) {
        const set = evidenceByTask.get(tid) ?? new Set<string>()
        for (const id of ids) set.add(id)
        evidenceByTask.set(tid, set)
        const list = perSeqByTask.get(tid) ?? []
        list.push({ seq: events[k]!.seq, evidence_ids: [...ids].sort() })
        perSeqByTask.set(tid, list)
      }
    }
    const resolved: Turn['task'] = ambiguous || distinct.size > 1
      ? 'ambiguous'
      : distinct.size === 1 ? [...distinct][0]! : undefined
    return {
      first_seq: events[start]!.seq,
      last_seq: events[end]!.seq,
      first_at: Date.parse(events[start]!.observed_at),
      last_at: Date.parse(events[end]!.observed_at),
      gapBefore,
      task: resolved,
      evidenceByTask,
      perSeqByTask
    }
  }

  for (let i = 1; i < events.length; i++) {
    const prevAt = Date.parse(events[i - 1]!.observed_at)
    const curAt = Date.parse(events[i]!.observed_at)
    const gap = curAt - prevAt >= idleMs
    const et = eventTask(i)
    const taskSwitch = et !== undefined && et !== 'ambiguous' &&
      curTask !== undefined && curTask !== 'ambiguous' && et !== curTask
    const newUserTurn = events[i]!.role === 'user' && (curHasNonUser || taskSwitch)
    if (gap || taskSwitch || newUserTurn) {
      turns.push(finalizeTurn(curStart, i - 1, curGapBefore))
      curStart = i
      curHasNonUser = events[i]!.role !== 'user'
      curTask = et
      curGapBefore = gap
    } else {
      if (events[i]!.role !== 'user') curHasNonUser = true
      if (et === 'ambiguous') curTask = 'ambiguous'
      else if (et !== undefined) {
        if (curTask === undefined) curTask = et
        else if (curTask !== et) curTask = 'ambiguous'
      }
    }
  }
  turns.push(finalizeTurn(curStart, events.length - 1, curGapBefore))

  // 5. Bridge unanchored intermediate turns ONLY when strictly bounded by the SAME task with no idle gap.
  for (let i = 0; i < turns.length; i++) {
    if (turns[i]!.task !== undefined) continue
    let j = i
    while (j + 1 < turns.length && turns[j + 1]!.task === undefined && !turns[j + 1]!.gapBefore) j++
    const before = i > 0 ? turns[i - 1]! : undefined
    const after = j + 1 < turns.length ? turns[j + 1]! : undefined
    const noGap = !turns[i]!.gapBefore && (!after || !after.gapBefore)
    if (before && after && noGap &&
        before.task !== undefined && before.task !== 'ambiguous' && before.task === after.task) {
      for (let k = i; k <= j; k++) turns[k]!.task = before.task
    }
    i = j
  }

  // 6. Merge contiguous same-task turns (without idle gaps) into spans and classify boundaries.
  type Span = {
    task_id: string
    first_seq: number
    last_seq: number
    last_at: number
    endTurnIdx: number
    evidence_ids: string[]
    perSeq: SeqEvidence[]
  }
  const spans: Span[] = []
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!
    if (t.task === undefined || t.task === 'ambiguous') {
      if (t.task === 'ambiguous' || events.slice(t.first_seq, t.last_seq + 1).some(isDecision)) {
        held.push({ session_key: sessionKey, first_seq: t.first_seq, last_seq: t.last_seq,
          reason: t.task === 'ambiguous' ? 'AMBIGUOUS_TASK' : 'MISSING_TASK' })
      }
      continue
    }
    const evSet = new Set<string>(t.evidenceByTask.get(t.task) ?? [])
    const perSeq: SeqEvidence[] = [...(t.perSeqByTask.get(t.task) ?? [])]
    let endIdx = i
    while (endIdx + 1 < turns.length &&
        turns[endIdx + 1]!.task === t.task &&
        !turns[endIdx + 1]!.gapBefore) {
      endIdx++
      for (const id of turns[endIdx]!.evidenceByTask.get(t.task) ?? []) evSet.add(id)
      perSeq.push(...(turns[endIdx]!.perSeqByTask.get(t.task) ?? []))
    }
    spans.push({
      task_id: t.task,
      first_seq: t.first_seq,
      last_seq: turns[endIdx]!.last_seq,
      last_at: turns[endIdx]!.last_at,
      endTurnIdx: endIdx,
      evidence_ids: [...evSet].sort(),
      perSeq
    })
    i = endIdx
  }

  const detected: DetectedBoundary[] = []
  let skipped_no_evidence = 0

  for (const span of spans) {
    const nextTurn = span.endTurnIdx + 1 < turns.length ? turns[span.endTurnIdx + 1]! : undefined
    let boundary: BoundaryKind | undefined
    if (nextTurn) {
      if (nextTurn.gapBefore) {
        boundary = 'idle'
      } else {
        const laterDifferentTask = turns.slice(span.endTurnIdx + 1)
          .some(t => t.task !== undefined && t.task !== 'ambiguous' && t.task !== span.task_id)
        if (laterDifferentTask) boundary = 'switch'
        else if (hint.archived) boundary = 'end'
        else if (now - span.last_at >= idleMs) boundary = 'idle'
        else if (hint.terminal) boundary = 'end'
      }
    } else {
      if (hint.archived) boundary = 'end'
      else if (now - span.last_at >= idleMs) boundary = 'idle'
      else if (hint.terminal) boundary = 'end'
    }

    if (!boundary) continue
    if (!span.evidence_ids.length) {
      skipped_no_evidence++
      const rows = events.slice(span.first_seq, span.last_seq + 1)
      if (!rows.some(isDecision)) continue
      if (!rows.some(e => attributable.has(e.seq) && anchors[e.seq]!.tasks.has(span.task_id))) {
        held.push({ session_key: sessionKey, first_seq: span.first_seq, last_seq: span.last_seq, reason: 'MISSING_TASK' })
        continue
      }
    }
    detected.push({
      boundary,
      task_id: span.task_id,
      first_seq: span.first_seq,
      last_seq: span.last_seq,
      evidence_ids: span.evidence_ids,
      perSeq: span.perSeq
    })
  }

  return { held, detected, skipped_no_evidence }
}

function subtractIntervals(
  range: { first_seq: number, last_seq: number },
  covered: Array<{ first_seq: number, last_seq: number }>
): Array<{ first_seq: number, last_seq: number }> {
  const sorted = covered
    .filter(c => c.last_seq >= range.first_seq && c.first_seq <= range.last_seq)
    .sort((a, b) => a.first_seq - b.first_seq || a.last_seq - b.last_seq)
  const remaining: Array<{ first_seq: number, last_seq: number }> = []
  let cursor = range.first_seq
  for (const c of sorted) {
    if (c.first_seq > cursor) {
      remaining.push({ first_seq: cursor, last_seq: Math.min(range.last_seq, c.first_seq - 1) })
    }
    cursor = Math.max(cursor, c.last_seq + 1)
    if (cursor > range.last_seq) break
  }
  if (cursor <= range.last_seq) remaining.push({ first_seq: cursor, last_seq: range.last_seq })
  return remaining
}

function evidenceInRange(b: DetectedBoundary, firstSeq: number, lastSeq: number, fallbackAll: boolean): string[] {
  if (!b.perSeq) return fallbackAll ? b.evidence_ids : []
  const set = new Set<string>()
  for (const item of b.perSeq) {
    if (item.seq >= firstSeq && item.seq <= lastSeq) {
      for (const id of item.evidence_ids) set.add(id)
    }
  }
  if (!set.size && fallbackAll) return b.evidence_ids
  return [...set].sort()
}

const APPROVAL_ABORT_CODES = new Set([
  'SYNC_PAUSED',
  'SYNC_DISABLED',
  'SYNC_STATE_CHANGED',
  'SCOPE_CHANGED',
  'UNBOUND',
  'SCHEDULE_DISABLED'
])

function shouldAbortBoundary(error: unknown, abortOnBusy: boolean): boolean {
  if (!(error instanceof Fault)) return false
  if (APPROVAL_ABORT_CODES.has(error.code)) return true
  return abortOnBusy && error.code === 'BUSY'
}

function applyDeriveChunked(
  binding: Binding,
  taskId: string,
  ranges: Array<{ session_key: string, first_seq: number, last_seq: number }>,
  evidenceIds: string[],
  options?: { checkApproval?: () => void, busyTimeoutMs?: number, beforeCommit?: () => void }
) {
  let totalProcessed = 0
  let episode_id: string | undefined
  const readOpts = options?.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : undefined
  if (!ranges.length) {
    const preview = derive(binding, taskId, {}, undefined, readOpts)
    const res = derive(binding, taskId, {}, preview.digest, options)
    return { processed: res.processed, episode_id: res.episode_id }
  }
  const uniqueIds = [...new Set(evidenceIds)].sort()
  for (let i = 0; i < uniqueIds.length; i += 12) {
    const chunk = uniqueIds.slice(i, i + 12)
    const input = { ranges, evidence_ids: chunk }
    const preview = derive(binding, taskId, input, undefined, readOpts)
    const res = derive(binding, taskId, input, preview.digest, options)
    totalProcessed += res.processed
    episode_id = res.episode_id
  }
  return { processed: totalProcessed, episode_id }
}

// Reconcile per-session confirmed boundary state against authoritative session-links.
// Recovers missed end signals, post-L0 commit crashes, and L2 derivation failures exactly once.
export function reconcileBoundaries(binding: Binding, options: BoundaryOptions = {}): BoundaryRecoveryReport {
  return reconcile(binding, options, false)!
}
// The report when every session is known to be settled. Otherwise undefined, and nothing was done.
export function settledBoundaries(binding: Binding, options: BoundaryOptions): BoundaryRecoveryReport | undefined {
  return reconcile(binding, options, true)
}
function reconcile(binding: Binding, options: BoundaryOptions, settledOnly: boolean): BoundaryRecoveryReport | undefined {
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS
  requireThat(Number.isFinite(idleMs) && idleMs > 0)
  const now = options.now ?? Date.now()
  const dryRun = !!options.dryRun
  const busyTimeoutMs = options.busyTimeoutMs ?? 2000
  const abortOnBusy = !!options.abortOnBusy
  const checkApproval = options.checkApproval
  const onStage = options.onStage

  const report: BoundaryRecoveryReport = {
    recovered: 0,
    already_confirmed: 0,
    skipped_no_evidence: 0,
    conflicts: 0,
    proposal_ids: [],
    held: [],
    failed: [],
    events: []
  }

  const dbPath = join(home(), 'projects', binding.project_id, 'index.sqlite')
  if (!existsSync(dbPath)) return report

  let cache:ReturnType<typeof boundaryCache>|undefined
  const rawScans = transaction(binding, false, p => {
    const hasSessionTables = !!p.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_events'").get()
    const items: (Pick<SessionScan,'session_key'|'existingLinks'|'pending'> &
      {events:SessionEvent[],hint:SessionTerminalHint})[] = []
    if (!hasSessionTables) return { catalog: undefined, items }
    // The snapshot is open. Without a commit since the first look it is the one that was looked at.
    const seen = options.proof?.current() ? options.proof.looks : undefined
    if (options.incremental && !dryRun && !options.sessionKeys) cache=boundaryCache(p,idleMs,now,seen)
    let links:ReturnType<typeof linksBySession>|undefined
    const allIds = options.sessionKeys ? [...new Set(options.sessionKeys)] : [...sessionIds(p)].sort()

    let syncStateLoaded = false
    let syncState: SyncState | undefined
    const readSyncedTerminalReason = (sk: string, s: State): string | undefined => {
      if (!syncStateLoaded) {
        syncStateLoaded = true
        try { syncState = loadSyncState(binding) } catch { syncState = undefined }
      }
      if (!syncState) return undefined
      for (const tf of Object.values(syncState.files)) {
        if (tf.session_key !== sk || tf.status !== 'synced' || tf.reason !== TERMINAL_CONFIRMED_REASON) continue
        if (tf.cursor && s.cursor &&
            (tf.cursor.position !== s.cursor.position || tf.cursor.fingerprint !== s.cursor.fingerprint)) {
          continue
        }
        return TERMINAL_CONFIRMED_REASON
      }
      return undefined
    }

    for (const sk of allIds) {
      const remember=cache?.candidate(sk,options.terminalBySession?.get(sk))
      if (cache && !remember) continue
      if (settledOnly) return undefined
      const s = state(p, sk)
      if (!s || s.excluded || s.dirty || !s.count) continue
      if (count(p, sk) !== s.count) continue
      const events = readAllSessionEvents(p, s)
      links ??= linksBySession(p)
      const existingLinks = sessionLinksSummary(p,sk,links.get(sk) ?? [])
      const child = s.parser?.child ?? events.some(e => Boolean(e.parent_session_key) || e.role === 'subagent')
      // An older synced copy (including a zero-read archive) cannot close an open prefix.
      const open = !child && (s.host==='codex'||s.host==='claude') &&
        (s.parser?.finished===false || (!s.parser && !s.last_batch))
      const hint = open ? {terminal:false,archived:false} : options.terminalBySession?.get(sk) ?? resolveTerminalHint({
        host: s.host,
        child,
        parser: s.parser,
        archived: s.cursor?.format === 'zstd',
        reason: s.host === 'claude' && child && !s.parser ? readSyncedTerminalReason(sk, s) : undefined
      })
      const pending = (s.boundaries ?? []).filter(b => b.status === 'pending')
      if (!pending.length && !existingLinks.some(l=>!l.indexed || !l.episode_valid))
        remember?.(events.reduce((last,e)=>Math.max(last,Date.parse(e.observed_at)),0))
      items.push({ session_key: sk, events, existingLinks, hint, pending })
    }
    return { catalog:items.length ? loadLinkCatalog(p,collectCatalogFilter(items)) : undefined, items }
  }, busyTimeoutMs)
  if (!rawScans) return undefined

  const scans: SessionScan[] = rawScans.catalog
    ? rawScans.items.map(item => {
        const { held, detected, skipped_no_evidence } = detectSessionBoundaries(
          item.events, item.session_key, rawScans.catalog!, item.hint, idleMs, now
        )
        return {
          session_key: item.session_key,
          pending: item.pending,
          held,
          detected,
          skipped_no_evidence,
          existingLinks: item.existingLinks
        }
      })
    : []

  // Revisit committed links even if a previous process stopped after L2 publication.
  const linked = new Map<string, RecoveredBoundaryEvent>()
  const decisions: RecoveredBoundaryEvent[] = []
  for (const scan of scans) {
    report.held.push(...scan.held)
    report.skipped_no_evidence += scan.skipped_no_evidence
    const desired: DetectedBoundary[] = []

    // Pending entries from an interrupted manual or automatic boundary pass go first.
    for (const p of scan.pending) {
      desired.push({
        boundary: p.boundary,
        task_id: p.task_id,
        first_seq: p.first_seq,
        last_seq: p.last_seq,
        evidence_ids: [...p.evidence_ids],
        fromPending: true
      })
    }

    // Merge detected completed boundaries without duplicating identical (task_id, first_seq, last_seq).
    for (const d of scan.detected) {
      const match = desired.find(x => sameBoundaryKey(x, d))
      if (match) {
        match.evidence_ids = [...new Set([...match.evidence_ids, ...d.evidence_ids])].sort()
        match.perSeq = d.perSeq
      } else {
        desired.push(d)
      }
    }

    // Repair any already-linked session-links entry whose L2 episode or SQLite index is missing/stale.
    const repairedTasks = new Set<string>()
    for (const link of scan.existingLinks) {
      if (!link.evidence_ids.length) continue
      if (link.episode_valid && link.indexed) {
        linked.set(link.task_id, { session_key: scan.session_key, task_id: link.task_id, boundary: 'end',
          first_seq: link.first_seq, last_seq: link.last_seq, processed: 0 })
        continue
      }
      if (repairedTasks.has(link.task_id)) continue
      const alreadyTargeted = desired.some(d => d.task_id === link.task_id)
      if (alreadyTargeted) continue
      repairedTasks.add(link.task_id)
      if (dryRun) {
        report.recovered++
        report.events.push({
          session_key: scan.session_key,
          task_id: link.task_id,
          episode_id: link.episode_id,
          boundary: 'end',
          first_seq: link.first_seq,
          last_seq: link.last_seq,
          processed: 0
        })
        continue
      }
      try {
        const res = applyDeriveChunked(binding, link.task_id, [], [], {
          checkApproval,
          busyTimeoutMs,
          beforeCommit: () => onStage?.('before_episode_commit')
        })
        report.recovered++
        report.events.push({
          session_key: scan.session_key,
          task_id: link.task_id,
          episode_id: res.episode_id,
          boundary: 'end',
          first_seq: link.first_seq,
          last_seq: link.last_seq,
          processed: res.processed
        })
      } catch (error) {
        if (shouldAbortBoundary(error, abortOnBusy)) throw error
        report.failed.push({
          session_key: scan.session_key,
          task_id: link.task_id,
          boundary: 'end',
          first_seq: link.first_seq,
          last_seq: link.last_seq,
          code: error instanceof Fault ? error.code : 'DERIVE_FAILED'
        })
      }
    }

    // Reconcile each desired boundary against authoritative session-links.
    for (const b of desired) {
      const currentLinks = transaction(binding, false, p => ({
        episodeId: episodeId(p, b.task_id),
        links: sessionLinksSummary(p, scan.session_key)
      }), busyTimeoutMs)

      // Cross-task overlap check: never overwrite or merge into another task's range.
      const foreignOverlap = currentLinks.links.some(
        l => l.task_id !== b.task_id && l.last_seq >= b.first_seq && l.first_seq <= b.last_seq
      )
      if (foreignOverlap) {
        report.conflicts++
        report.held.push({ session_key: scan.session_key, first_seq: b.first_seq, last_seq: b.last_seq, reason: 'TASK_MISMATCH' })
        continue
      }

      if (!b.evidence_ids.length) {
        decisions.push({ session_key: scan.session_key, task_id: b.task_id, boundary: b.boundary,
          first_seq: b.first_seq, last_seq: b.last_seq, processed: 0 })
        continue
      }

      const sameTaskLinks = currentLinks.links.filter(l => l.task_id === b.task_id && l.evidence_ids.length > 0)
      const overlappingSame = sameTaskLinks.filter(l => l.last_seq >= b.first_seq && l.first_seq <= b.last_seq)
      const uncovered = subtractIntervals(b, sameTaskLinks)

      // Only attach newly observed evidence to an already-linked range if it belongs to that exact range (or pending manual entry).
      const linkUpdates: Array<{ link: SessionLinkRecord, missing: string[] }> = []
      for (const l of overlappingSame) {
        const expectedIds = b.fromPending
          ? b.evidence_ids
          : evidenceInRange(b, l.first_seq, l.last_seq, false)
        const missing = expectedIds.filter(id => !l.evidence_ids.includes(id))
        if (missing.length) linkUpdates.push({ link: l, missing })
      }
      const needsEpisodeRepair = sameTaskLinks.length > 0 && sameTaskLinks.some(l => !l.episode_valid || !l.indexed)

      if (!uncovered.length && !linkUpdates.length && !needsEpisodeRepair) {
        report.already_confirmed++
        if (!dryRun && b.fromPending) {
          confirmBoundary(binding, scan.session_key, {
            boundary: b.boundary,
            task_id: b.task_id,
            first_seq: b.first_seq,
            last_seq: b.last_seq,
            evidence_ids: b.evidence_ids,
            episode_id: currentLinks.episodeId
          }, {
            checkApproval,
            busyTimeoutMs,
            beforeCommit: () => onStage?.('before_boundary_confirm')
          })
        }
        continue
      }

      const targetFirst = uncovered[0]?.first_seq ?? linkUpdates[0]?.link.first_seq ?? b.first_seq
      const targetLast = uncovered.at(-1)?.last_seq ?? linkUpdates.at(-1)?.link.last_seq ?? b.last_seq

      if (dryRun) {
        report.recovered++
        report.events.push({
          session_key: scan.session_key,
          task_id: b.task_id,
          episode_id: currentLinks.episodeId,
          boundary: b.boundary,
          first_seq: targetFirst,
          last_seq: targetLast,
          processed: uncovered.length + linkUpdates.length
        })
        continue
      }

      const pendingEntry = {
        boundary: b.boundary,
        task_id: b.task_id,
        first_seq: b.fromPending ? b.first_seq : targetFirst,
        last_seq: b.fromPending ? b.last_seq : targetLast,
        evidence_ids: b.fromPending ? b.evidence_ids : evidenceInRange(b, targetFirst, targetLast, true)
      }
      recordPendingBoundary(binding, scan.session_key, pendingEntry, {
        checkApproval,
        busyTimeoutMs,
        beforeCommit: () => onStage?.('before_boundary_pending')
      })

      try {
        let processed = 0
        let derivedEpisodeId: string | undefined = currentLinks.episodeId
        const deriveOpts = {
          checkApproval,
          busyTimeoutMs,
          beforeCommit: () => onStage?.('before_episode_commit')
        }
        for (const r of uncovered) {
          const evIds = evidenceInRange(b, r.first_seq, r.last_seq, true)
          if (!evIds.length) continue
          const res = applyDeriveChunked(binding, b.task_id, [{
            session_key: scan.session_key,
            first_seq: r.first_seq,
            last_seq: r.last_seq
          }], evIds, deriveOpts)
          processed += res.processed
          derivedEpisodeId = res.episode_id ?? derivedEpisodeId
        }
        for (const { link, missing } of linkUpdates) {
          const res = applyDeriveChunked(binding, b.task_id, [{
            session_key: scan.session_key,
            first_seq: link.first_seq,
            last_seq: link.last_seq
          }], missing, deriveOpts)
          processed += res.processed
          derivedEpisodeId = res.episode_id ?? derivedEpisodeId
        }
        if (!uncovered.length && !linkUpdates.length && needsEpisodeRepair) {
          const res = applyDeriveChunked(binding, b.task_id, [], [], deriveOpts)
          processed += res.processed
          derivedEpisodeId = res.episode_id ?? derivedEpisodeId
        }
        confirmBoundary(binding, scan.session_key, {
          ...pendingEntry,
          episode_id: derivedEpisodeId
        }, {
          checkApproval,
          busyTimeoutMs,
          beforeCommit: () => onStage?.('before_boundary_confirm')
        })
        report.recovered++
        report.events.push({
          session_key: scan.session_key,
          task_id: b.task_id,
          episode_id: derivedEpisodeId,
          boundary: b.boundary,
          first_seq: targetFirst,
          last_seq: targetLast,
          processed
        })
      } catch (error) {
        if (shouldAbortBoundary(error, abortOnBusy)) throw error
        report.failed.push({
          session_key: scan.session_key,
          task_id: b.task_id,
          boundary: b.boundary,
          first_seq: targetFirst,
          last_seq: targetLast,
          code: error instanceof Fault ? error.code : 'DERIVE_FAILED'
        })
      }
    }
  }

  if (dryRun) return report
  for (const event of report.events) linked.set(event.task_id, event)
  for (const failure of report.failed) linked.delete(failure.task_id)
  function discover(event: RecoveredBoundaryEvent, linkedTask: boolean) {
    const { session_key, task_id, first_seq, last_seq, boundary } = event
    const ranges = linkedTask ? [] : [{ session_key, first_seq, last_seq }]
    const input = { discover: true, ranges }
    try {
      const preview = derive(binding, task_id, input, undefined, { busyTimeoutMs })
      if (!preview.proposal_ids?.length) return
      const result = derive(binding, task_id, input, preview.digest, {
        checkApproval,
        busyTimeoutMs,
        beforeCommit: () => onStage?.('before_proposal_commit')
      })
      report.proposal_ids.push(...(result.proposal_ids ?? []))
    } catch (error) {
      if (shouldAbortBoundary(error, abortOnBusy)) throw error
      report.failed.push({ session_key, task_id, first_seq, last_seq, boundary,
        code: error instanceof Fault ? error.code : 'DISCOVERY_FAILED' })
    }
  }
  for (const event of linked.values()) discover(event, true)
  for (const event of decisions) discover(event, false)
  if (!report.failed.length && !report.conflicts) cache?.finish()
  return report
}
