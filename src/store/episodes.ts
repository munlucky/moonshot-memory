import { lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../domain/z.js'
import { normalizeClaim, propose } from '../domain/knowledge.js'
import { Fault, hash, inputDigest, requireThat } from '../domain/records.js'
import { clearText, task, type SessionEvent } from '../domain/session.js'
import { home, type Binding } from './bindings.js'
import { stage } from './files.js'
import { isSqliteBusy, Project, sessionDDL, verifySource } from './project.js'
import { load, state, transaction, valid } from './session-index.js'
import {
  episodeId, indexEpisode, indexLinks, localFile, readLinks, selection,
  type Links, type Part
} from './session-links.js'
import { rejectedSignature } from './rejected.js'
import {
  request, record, summarize, evidence, loadKnowledgeEntries, proposal, discoverForTask,
  partKey, json, type GroundedItem, type Input
} from './episode-discovery.js'
export { evidence, extractDecisionClaims, type DiscoveredCandidate } from './episode-discovery.js'

const version = '2'
function events(p: Project, r: Part, name: string) {
  const s = state(p, r.session_key)
  valid(s && !s.excluded && !s.dirty && r.last_seq < s.count)
  const rows = load(p, r.session_key, r.segment_id, r.expected_digest).rows.map(row => row.event)
    .filter(e => e.seq >= r.first_seq && e.seq <= r.last_seq)
  valid(rows.length === r.last_seq - r.first_seq + 1 && rows.every((e, i) => e.seq === r.first_seq + i))
  requireThat(rows.every(e => !e.task_id || e.task_id === name), 'TASK_MISMATCH', 3)
  return rows
}

function parts(p: Project, r: z.infer<typeof selection>) {
  requireThat(r.first_seq <= r.last_seq)
  const rows = p.db.prepare(`SELECT e.segment_id,min(seq) first,max(seq) last,s.digest
    FROM session_events e JOIN session_segments s USING(segment_id,session_key,host)
    WHERE e.session_key=? AND seq BETWEEN ? AND ? GROUP BY e.segment_id ORDER BY first`)
    .all(r.session_key, r.first_seq, r.last_seq)
  let next = r.first_seq
  const result = rows.map(row => {
    valid(next === row.first)
    next = Number(row.last) + 1
    // Match the persisted link schema so a rebuild reproduces the original bytes.
    return {
      session_key: r.session_key, first_seq: Number(row.first), last_seq: Number(row.last),
      segment_id: String(row.segment_id), expected_digest: String(row.digest)
    }
  })
  valid(next === r.last_seq + 1)
  return result
}

function cached(p: Project, item: Links) {
  const id = item.episode_id
  const raw = localFile(p, 'episodes', id)
  if (!raw || hash(raw) !== item.episode_digest) return
  const row = p.db.prepare('SELECT digest FROM episodes WHERE episode_id=?').get(id)
  if (!row || row.digest !== hash(raw)) return
  return JSON.parse(raw)
}

function build(p: Project, item: Links, selected: Map<string, SessionEvent[]>) {
  const { episode_id, project_id, task_id, links } = item
  const old = cached(p, item)
  const checks = new Map<string, { id: string, digest: string, observed: string, at: string, source_refs: Array<{ segment_id: string, first_seq: number, last_seq: number }> }>()
  let processed = 0
  const episodeLinks = links.filter(r => r.evidence.length > 0)
  const sources = episodeLinks.map(({ notes, evidence: refs, ...part }) => {
    for (const ref of refs) {
      const existing = checks.get(ref.id)
      const check = existing ?? (() => {
        const loaded = evidence(p, task_id, ref.id)
        requireThat(loaded.digest === ref.digest, 'CONFLICT', 3)
        return { id: loaded.id, digest: loaded.digest, observed: loaded.observed, at: loaded.at, source_refs: [] }
      })()
      if (!check.source_refs.some(s => s.segment_id === part.segment_id && s.first_seq === part.first_seq && s.last_seq === part.last_seq)) {
        check.source_refs.push({ segment_id: part.segment_id, first_seq: part.first_seq, last_seq: part.last_seq })
      }
      checks.set(ref.id, check)
    }
    const source = { ...part, evidence: refs }
    const input_digest = inputDigest('episode range', [version, source])
    const previous = old?.sources?.find((r: { input_digest: string }) => r.input_digest === input_digest)
    if (previous) {
      valid(p.db.prepare('SELECT digest FROM session_segments WHERE segment_id=? AND session_key=?')
        .get(part.segment_id, part.session_key)?.digest === part.expected_digest)
      return previous
    }
    processed++
    const rows = selected.get(partKey(part)) ?? events(p, part, task_id)
    return { ...source, input_digest, ...summarize(rows) }
  })

  const attempts = [...checks.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))

  // Aggregate top-level grounded fields with segment/seq provenance (leave unconfirmed fields empty/null).
  let goal: GroundedItem | null = null
  const changes: GroundedItem[] = []
  const remaining: GroundedItem[] = []
  const seenChanges = new Set<string>()
  const seenRemaining = new Set<string>()
  for (const s of sources) {
    const prov = s.provenance as { goal: GroundedItem | null, changes: GroundedItem[], remaining: GroundedItem[] } | undefined
    if (!goal && prov?.goal) goal = prov.goal
    for (const c of prov?.changes ?? []) {
      const norm = normalizeClaim(c.text)
      if (!seenChanges.has(norm) && changes.length < 24) {
        seenChanges.add(norm)
        changes.push(c)
      }
    }
    for (const r of prov?.remaining ?? []) {
      const norm = normalizeClaim(r.text)
      if (!seenRemaining.has(norm) && remaining.length < 24) {
        seenRemaining.add(norm)
        remaining.push(r)
      }
    }
  }

  const input_digest = inputDigest('episode inputs', [version, sources.map(r => r.input_digest)])
  const data = {
    schema_version: 1,
    project_id,
    episode_id,
    task_id,
    extractor_version: version,
    input_digest,
    goal,
    changes,
    remaining,
    sources,
    evidence_ids: attempts.map(e => e.id),
    attempts,
    failures: attempts.filter(e => e.observed === 'failed' || e.observed === 'timed_out'),
    result: attempts.at(-1)?.observed ?? null
  }
  return { data, processed, changed: old?.input_digest !== input_digest }
}

type PlanSnapshot = {
  ranges: Array<{ segment_id: string, first_seq: number, last_seq: number }>
  sessions: Map<string, { count: number, last_digest: string | undefined }>
  segments: Array<{ session_key: string, segment_id: string, expected_digest: string }>
  checks: Map<string, string>
  knowledgeFingerprint?: string
  neededDocIds: Set<string>
}

function knowledgeSignature(p: Project): string {
  const docs = p.db.prepare("SELECT id, digest FROM docs WHERE kind IN ('note','wiki') ORDER BY id").all()
    .map(r => `${String(r.id)}:${String(r.digest)}`).join('|')
  const superseded = p.db.prepare("SELECT dst FROM refs WHERE relation='supersedes' ORDER BY dst").all()
    .map(r => String(r.dst)).join('|')
  const rejected = rejectedSignature(p.root, p.binding.project_id)
  return `${docs}#${superseded}#${rejected}`
}

function computePlan(p: Project, name: string, input: Input) {
  requireThat(!(input.candidate && input.discover))
  const episode_id = episodeId(p, name)
  const prior = readLinks(p, episode_id)
  const before = json(prior ?? null)
  const item: Links = prior ?? { schema_version: 1, episode_id, project_id: p.binding.project_id, task_id: name, links: [] }
  const selected = new Map<string, SessionEvent[]>()
  const selectedParts = new Map<string, Part>()
  const verifiedChecks = new Map<string, ReturnType<typeof evidence>>()
  const checkedRanges: Array<{ segment_id: string, first_seq: number, last_seq: number }> = []

  requireThat(input.ranges.length || (prior && !input.candidate && !input.evidence_ids.length))

  for (const id of input.evidence_ids) {
    verifiedChecks.set(id, evidence(p, name, id))
  }

  for (const part of input.ranges.flatMap(range => parts(p, range))) {
    const rows = events(p, part, name)
    const other = p.db.prepare(`SELECT 1 FROM session_refs WHERE owner_kind='episode' AND owner_id<>?
      AND segment_id=? AND last_seq>=? AND first_seq<=?`).get(episode_id, part.segment_id, part.first_seq, part.last_seq)
    requireThat(!other, 'TASK_MISMATCH', 3)
    checkedRanges.push({ segment_id: part.segment_id, first_seq: part.first_seq, last_seq: part.last_seq })
    const key = partKey(part)
    selected.set(key, rows)
    selectedParts.set(key, part)

    const rangeEvidenceIds = new Set([...input.evidence_ids, ...rows.flatMap(e => e.evidence_id ? [e.evidence_id] : [])])
    for (const id of rangeEvidenceIds) {
      if (!verifiedChecks.has(id)) verifiedChecks.set(id, evidence(p, name, id))
    }

    // For discover mode without evidence on this range, defer adding range links until decision turns are anchored.
    if (input.discover && !rangeEvidenceIds.size) continue

    let link = item.links.find(r => partKey(r) === key)
    if (!link) {
      link = { ...part, evidence: [], notes: [] }
      item.links.push(link)
    }
    valid(link.expected_digest === part.expected_digest)
    for (const id of rangeEvidenceIds) {
      const { digest } = verifiedChecks.get(id)!
      if (!link.evidence.some(e => e.id === id)) link.evidence.push({ id, digest })
    }
  }

  // When discover: true is run with ranges: [] on an existing linked task, scan its linked ranges & checks.
  if (input.discover && !input.ranges.length && prior) {
    for (const link of item.links) {
      const part: Part = {
        session_key: link.session_key,
        first_seq: link.first_seq,
        last_seq: link.last_seq,
        segment_id: link.segment_id,
        expected_digest: link.expected_digest
      }
      const key = partKey(part)
      selectedParts.set(key, part)
      selected.set(key, events(p, part, name))
      for (const ref of link.evidence) {
        if (!verifiedChecks.has(ref.id)) verifiedChecks.set(ref.id, evidence(p, name, ref.id))
      }
    }
  }

  const existingEntries = (input.candidate || input.discover) ? loadKnowledgeEntries(p) : []
  const manualCandidate = proposal(p, item, input, selected, existingEntries)
  const discovery = input.discover
    ? discoverForTask(p, item, selected, selectedParts, verifiedChecks, existingEntries)
    : undefined

  const hasEvidence = item.links.some(r => r.evidence.length)
  requireThat(hasEvidence || input.candidate?.kind === 'decision' || input.discover || !input.ranges.length, 'INVALID_REFERENCE')
  const result = hasEvidence ? build(p, item, selected) : undefined
  if (result?.changed) item.episode_digest = hash(json(result.data))

  const target = input.candidate?.target_id
  const discoveredTargets = discovery
    ? [...new Set(discovery.planned.map(x => x.data.target_id).filter((x): x is string => !!x))].sort()
        .map(id => [id, record(p, id).digest])
    : undefined

  const digest = inputDigest('derive', [
    p.root, p.binding.binding_id, input, before, item,
    manualCandidate, discovery?.planned, result?.data,
    target && record(p, target).digest, discoveredTargets
  ])

  const allProposals = manualCandidate?.data
    ? [manualCandidate.id!]
    : discovery ? discovery.planned.map(x => x.id) : []
  const allConflicts = manualCandidate
    ? manualCandidate.conflicts
    : discovery ? discovery.discovered.flatMap(d => d.conflicts) : []

  const report = {
    digest,
    project_id: item.project_id,
    task_id: name,
    episode_id: result?.data.episode_id,
    processed: result?.processed ?? 0,
    evidence_ids: result?.data.evidence_ids,
    proposal_id: manualCandidate?.id ?? allProposals[0],
    ...(discovery ? {
      proposal_ids: allProposals,
      discovered: discovery.discovered,
      skipped_duplicates: discovery.skippedDuplicates,
      skipped_rejected: discovery.skippedRejected
    } : {}),
    ...(allConflicts.length ? { conflicts: allConflicts } : {}),
    duplicate: manualCandidate?.duplicate
  }

  const sessions = new Map<string, { count: number, last_digest: string | undefined }>()
  const segSeen = new Set<string>()
  const segList: Array<{ session_key: string, segment_id: string, expected_digest: string }> = []
  const trackPart = (part: Pick<Part, 'session_key' | 'segment_id' | 'expected_digest'>) => {
    if (!sessions.has(part.session_key)) {
      const s = state(p, part.session_key)
      if (s) sessions.set(part.session_key, { count: s.count, last_digest: s.last_digest })
    }
    const segKey = `${part.session_key}:${part.segment_id}`
    if (!segSeen.has(segKey)) {
      segSeen.add(segKey)
      segList.push({ session_key: part.session_key, segment_id: part.segment_id, expected_digest: part.expected_digest })
    }
  }
  for (const part of selectedParts.values()) trackPart(part)
  for (const link of item.links) trackPart(link)

  const checks = new Map<string, string>()
  for (const [evId, ev] of verifiedChecks) checks.set(evId, ev.digest)
  for (const link of item.links) {
    for (const ref of link.evidence) {
      if (!checks.has(ref.id)) checks.set(ref.id, ref.digest)
    }
  }

  const neededDocIds = new Set<string>()
  if (manualCandidate?.data) {
    if (manualCandidate.id) neededDocIds.add(manualCandidate.id)
    if (manualCandidate.data.target_id) neededDocIds.add(manualCandidate.data.target_id)
    for (const evId of manualCandidate.data.evidence_ids) neededDocIds.add(evId)
  }
  if (discovery) {
    for (const itemProposal of discovery.planned) {
      neededDocIds.add(itemProposal.id)
      if (itemProposal.data.target_id) neededDocIds.add(itemProposal.data.target_id)
      for (const evId of itemProposal.data.evidence_ids) neededDocIds.add(evId)
    }
  }

  const snapshot: PlanSnapshot = {
    ranges: checkedRanges,
    sessions,
    segments: segList,
    checks,
    ...((input.candidate || input.discover) ? { knowledgeFingerprint: knowledgeSignature(p) } : {}),
    neededDocIds
  }

  return { episode_id, before, item, result, manualCandidate, discovery, digest, report, snapshot }
}

type ComputedPlan = ReturnType<typeof computePlan>

function verifyPlanSnapshot(p: Project, computed: ComputedPlan): boolean {
  if (json(readLinks(p, computed.episode_id) ?? null) !== computed.before) return false
  for (const [sk, expected] of computed.snapshot.sessions) {
    const s = state(p, sk)
    if (!s || s.excluded || s.dirty || s.count !== expected.count || s.last_digest !== expected.last_digest) return false
  }
  const segStmt = p.db.prepare('SELECT digest FROM session_segments WHERE segment_id=? AND session_key=?')
  for (const seg of computed.snapshot.segments) {
    const row = segStmt.get(seg.segment_id, seg.session_key)
    if (!row || String(row.digest) !== seg.expected_digest) return false
  }
  const overlapStmt = p.db.prepare(`SELECT 1 FROM session_refs WHERE owner_kind='episode' AND owner_id<>?
    AND segment_id=? AND last_seq>=? AND first_seq<=?`)
  for (const r of computed.snapshot.ranges) {
    if (overlapStmt.get(computed.episode_id, r.segment_id, r.first_seq, r.last_seq)) return false
  }
  const checkStmt = p.db.prepare("SELECT digest FROM docs WHERE kind='evidence' AND id=?")
  for (const [evId, expectedDigest] of computed.snapshot.checks) {
    const row = checkStmt.get(evId)
    if (!row || String(row.digest) !== expectedDigest) return false
  }
  if (computed.snapshot.knowledgeFingerprint !== undefined) {
    if (knowledgeSignature(p) !== computed.snapshot.knowledgeFingerprint) return false
  }
  return true
}

function commitPlan(p: Project, computed: ComputedPlan, staged?: { links?: string, episode?: string }) {
  const { episode_id, before, item, result, manualCandidate, discovery, report } = computed
  if (before !== json(item)) {
    const temp = staged?.links
    localFile(p, 'session-links', episode_id, json(item), temp)
    if (staged && temp) staged.links = undefined
  }
  if (item.links.length) indexLinks(p, item)
  if (result?.changed) {
    const raw = json(result.data)
    const temp = staged?.episode
    localFile(p, 'episodes', episode_id, raw, temp)
    if (staged && temp) staged.episode = undefined
    indexEpisode(p, item, raw)
  }
  if (manualCandidate?.data) propose(p, manualCandidate.data, 'moonmem-session')
  if (discovery) {
    for (const itemProposal of discovery.planned) {
      propose(p, itemProposal.data, 'moonmem-session')
    }
  }
  const status = (manualCandidate?.data || (discovery && discovery.planned.length > 0))
    ? 'pending_review'
    : result ? 'derived' : 'no_candidates'
  return { status, ...report }
}

function plan(p: Project, name: string, input: Input, apply?: string) {
  const computed = computePlan(p, name, input)
  if (apply === undefined) return { status: 'preview', ...computed.report }
  requireThat(apply === computed.digest, 'CONFLICT', 3)
  return commitPlan(p, computed)
}

export type DeriveOptions = {
  checkApproval?: () => void
  busyTimeoutMs?: number
  beforeCommit?: () => void
}

export function derive(binding: Binding, name: string, data: unknown, apply?: string, options?: DeriveOptions) {
  const parsed = request.safeParse(data)
  requireThat(task.safeParse(name).success && clearText(name) && parsed.success)
  const input = parsed.data
  input.evidence_ids = [...new Set(input.evidence_ids)].sort()
  const busyTimeoutMs = options?.busyTimeoutMs ?? 2000
  if (apply === undefined) return transaction(binding, false, p => plan(p, name, input), busyTimeoutMs)

  let computed: ComputedPlan | undefined
  try {
    computed = transaction(binding, false, p => computePlan(p, name, input), busyTimeoutMs)
  } catch (error) {
    if (error instanceof Fault && error.code === 'BUSY') throw error
    if (!options?.checkApproval) throw error
  }
  if (computed && !options?.checkApproval) {
    requireThat(apply === computed.digest, 'CONFLICT', 3)
  }

  const staged: { links?: string, episode?: string } = {}
  const cleanupStaged = () => {
    for (const tmp of [staged.links, staged.episode]) {
      if (!tmp) continue
      try { unlinkSync(tmp) } catch { /* already moved or removed */ }
    }
    staged.links = undefined
    staged.episode = undefined
  }
  try {
    const root = join(home(), 'projects', binding.project_id)
    if (computed && lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      if (computed.before !== json(computed.item)) {
        staged.links = stage(join(root, '.links-' + computed.episode_id), json(computed.item))
      }
      if (computed.result?.changed) {
        staged.episode = stage(join(root, '.episode-' + computed.episode_id), json(computed.result.data))
      }
    }
    options?.beforeCommit?.()

    if (!input.candidate && !input.discover) {
      return transaction(binding, true, p => {
        options?.checkApproval?.()
        if (computed && verifyPlanSnapshot(p, computed)) {
          requireThat(apply === computed.digest, 'CONFLICT', 3)
          return commitPlan(p, computed, staged)
        }
        return plan(p, name, input, apply)
      }, busyTimeoutMs)
    }

    let project: Project | undefined
    try {
      project = new Project(binding)
      const clean = project.syncFast(computed ? computed.snapshot.neededDocIds : [], busyTimeoutMs)
      project.db.exec(sessionDDL)
      options?.checkApproval?.()
      let res: ReturnType<typeof plan>
      if (computed && verifyPlanSnapshot(project, computed)) {
        requireThat(apply === computed.digest, 'CONFLICT', 3)
        res = commitPlan(project, computed, staged)
      } else {
        if (clean) project.rescan(false)
        res = plan(project, name, input, apply)
      }
      project.commit()
      return res
    } catch (error) {
      if (project?.published) throw new Fault('INDEX_PENDING', 4, project.published)
      if (error instanceof Fault) throw error
      if (isSqliteBusy(error)) throw new Fault('BUSY', 4)
      throw new Fault('STORE_ERROR', 4)
    } finally {
      project?.db.close()
    }
  } finally {
    cleanupStaged()
  }
}

export function discoverCandidates(binding: Binding, name: string, data: Omit<Partial<Input>, 'candidate' | 'discover'> = {}) {
  return derive(binding, name, { ...data, discover: true })
}

export function episode(p: Project, name: string) {
  const id = episodeId(p, name)
  const item = readLinks(p, id)
  const data = item && cached(p, item)
  requireThat(data && data.task_id === name && data.project_id === p.binding.project_id, 'INVALID_REFERENCE')
  for (const source of data.sources) {
    events(p, source, name)
    for (const ref of source.evidence) valid(evidence(p, name, ref.id).digest === ref.digest)
  }
  return data
}

export function resolveEpisodeTask(p: Project, recordIds: string[]): string {
  requireThat(recordIds.length >= 1 && recordIds.length <= 5 && new Set(recordIds).size === recordIds.length)
  const tasks = new Set<string>()
  for (const id of recordIds) {
    const row = p.db.prepare('SELECT relative_path,digest,review FROM docs WHERE id=?').get(id)
    requireThat(row, 'INVALID_REFERENCE')
    const verified = verifySource(p.root, p.binding.project_id, String(row.relative_path), String(row.digest))
    valid(verified.record.id === id)
    const r = verified.record
    if (r.kind === 'evidence') {
      tasks.add(r.task_id)
    } else if (r.kind === 'wiki') {
      const superseded = p.db.prepare("SELECT 1 FROM refs WHERE relation='supersedes' AND dst=?").get(id)
      requireThat(row.review === 'approved' && !superseded, 'INVALID_REFERENCE')
      tasks.add(r.task_id)
    } else if (r.kind === 'handoff') {
      const inactive = p.db.prepare(`SELECT 1 FROM refs r JOIN docs d ON d.id=r.src
        WHERE r.dst=? AND (r.relation='previous' OR (r.relation='closes' AND d.task_id=?))`).get(id, r.task_id)
      requireThat(!inactive, 'INVALID_REFERENCE')
      tasks.add(r.task_id)
    } else {
      requireThat(false, 'INVALID_REFERENCE')
    }
  }
  requireThat(tasks.size === 1, 'CONFLICT', 3)
  return [...tasks][0]!
}

// A task with checks but no session links has no derived episode. Report its own
// latest checks instead of refusing a valid single-task reference.
function checkSummary(p: Project, name: string, id: string) {
  const rows = p.db.prepare(`SELECT id FROM docs WHERE kind='evidence' AND task_id=?
    ORDER BY recorded_at, id`).all(name)
  const checks = rows.map(row => evidence(p, name, String(row.id)))
  requireThat(checks.length > 0, 'INVALID_REFERENCE')
  const latest = checks.slice(-3).map(({ id, observed }) => ({ id, observed }))
  return {
    schema_version: 1, episode_id: id, task_id: name, result: latest.at(-1)!.observed, checks: latest,
    source_ids: [] as string[], truncated: checks.length > 3
  }
}

export function episodeSummary(p: Project, name: string) {
  const id = episodeId(p, name)
  const item = readLinks(p, id)
  if (!item) return checkSummary(p, name, id)
  const data = item && cached(p, item)
  requireThat(item && data && data.task_id === name && data.project_id === p.binding.project_id &&
    data.extractor_version === version, 'INVALID_REFERENCE')
  const latest: { id: string, observed: string, digest: string }[] = data.attempts.slice(-3)
  const checks = latest.map(({ id, digest, observed }) => {
    const check = evidence(p, name, id)
    valid(check.digest === digest && check.observed === observed)
    return { id, observed }
  })
  const evidenceLinks = item.links.filter(r => r.evidence.length > 0)
  const source_ids = new Set<string>()
  for (const check of checks) {
    const link = evidenceLinks.find(r => r.evidence.some(e => e.id === check.id))
    valid(link)
    events(p, link, name)
    source_ids.add(link.segment_id)
  }
  valid(checks.length && checks.at(-1)?.observed === data.result)
  return {
    schema_version: 1, episode_id: id, task_id: name, result: data.result, checks,
    source_ids: [...source_ids], truncated: data.attempts.length > 3 || evidenceLinks.length > source_ids.size
  }
}

export function episodeSummaryByRecords(p: Project, recordIds: string[]) {
  return episodeSummary(p, resolveEpisodeTask(p, recordIds))
}
