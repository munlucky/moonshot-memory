import { hostEventKey, localKey } from '../../domain/session.js'
import { verifySource, type Project } from '../../store/project.js'

type EvidenceInfo = {
  id: string
  digest: string
  task_id: string
  source: 'check' | 'relay'
  observed: string
  observed_at: string
  event?: { host: string, session_key: string, event_key: string }
}

type HandoffInfo = {
  id: string
  task_id: string
  recorded_at: string
  evidence_ids: string[]
  event?: { host: string, session_key: string, event_key: string }
}

type RelayInfo = {
  id: string
  run_id: string
  task_id: string
  as_of: string
  evidence_ids: string[]
}

export type ProjectLinkCatalog = {
  evidenceById: Map<string, EvidenceInfo>
  evidenceBySession: Map<string, EvidenceInfo[]>
  handoffsById: Map<string, HandoffInfo>
  handoffsBySession: Map<string, HandoffInfo[]>
  relayById: Map<string, RelayInfo>
  relayByRunId: Map<string, RelayInfo[]>
}

export type LinkCatalogFilter = {
  ids: Set<string>
  runIds: Set<string>
  sessionKeys: Set<string>
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function queryCandidateDocs(p: Project, filter?: LinkCatalogFilter): Record<string, unknown>[] {
  if (!filter) {
    return p.db.prepare(
      `SELECT id, kind, relative_path, digest, recorded_at, session_id FROM docs
       WHERE kind IN ('evidence', 'handoff', 'relay_snapshot')
       ORDER BY kind, recorded_at, id`
    ).all()
  }

  const byId = new Map<string, Record<string, unknown>>()
  const idList = [...filter.ids]
  for (let i = 0; i < idList.length; i += 400) {
    const chunk = idList.slice(i, i + 400)
    const ph = chunk.map(() => '?').join(',')
    const found = p.db.prepare(
      `SELECT id, kind, relative_path, digest, recorded_at, session_id FROM docs
       WHERE kind IN ('evidence', 'handoff', 'relay_snapshot') AND id IN (${ph})`
    ).all(...chunk)
    for (const row of found) byId.set(String(row.id), row)
  }

  const runList = [...filter.runIds]
  for (let i = 0; i < runList.length; i += 400) {
    const chunk = runList.slice(i, i + 400)
    const ph = chunk.map(() => '?').join(',')
    const found = p.db.prepare(
      `SELECT id, kind, relative_path, digest, recorded_at, session_id FROM docs
       WHERE kind = 'relay_snapshot' AND run_id IN (${ph})`
    ).all(...chunk)
    for (const row of found) byId.set(String(row.id), row)
  }

  if (filter.sessionKeys.size > 0) {
    const found = p.db.prepare(
      `SELECT id, kind, relative_path, digest, recorded_at, session_id FROM docs
       WHERE kind IN ('evidence', 'handoff') AND session_id IS NOT NULL`
    ).all()
    for (const row of found) {
      const id = String(row.id)
      if (byId.has(id)) continue
      const rawSession = row.session_id
      if (typeof rawSession === 'string') {
        try {
          const parsed = JSON.parse(rawSession)
          if (Array.isArray(parsed) && parsed.length === 2 &&
              typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
            const sk = localKey(p.binding.project_id, parsed[0], parsed[1])
            if (!filter.sessionKeys.has(sk)) continue
          }
        } catch { /* fall through and verify source */ }
      }
      byId.set(id, row)
    }
  }

  return [...byId.values()].sort((a, b) =>
    compareText(String(a.kind), String(b.kind)) ||
    compareText(String(a.recorded_at), String(b.recorded_at)) ||
    compareText(String(a.id), String(b.id))
  )
}

export function loadLinkCatalog(p: Project, filter?: LinkCatalogFilter): ProjectLinkCatalog {
  const evidenceById = new Map<string, EvidenceInfo>()
  const evidenceBySession = new Map<string, EvidenceInfo[]>()
  const handoffsById = new Map<string, HandoffInfo>()
  const handoffsBySession = new Map<string, HandoffInfo[]>()
  const relayById = new Map<string, RelayInfo>()
  const relayByRunId = new Map<string, RelayInfo[]>()

  const rows = queryCandidateDocs(p, filter)

  const rawHandoffs: Array<{ record: Extract<ReturnType<typeof verifySource>['record'], { kind: 'handoff' }> }> = []
  const rawRelays: Array<{ record: Extract<ReturnType<typeof verifySource>['record'], { kind: 'relay_snapshot' }> }> = []

  const addEvidenceRow = (row: Record<string, unknown>, includeSession: boolean) => {
    const rowId = String(row.id)
    if (evidenceById.has(rowId)) return
    let verified: ReturnType<typeof verifySource>
    try {
      verified = verifySource(p.root, p.binding.project_id, String(row.relative_path), String(row.digest))
    } catch {
      return
    }
    const r = verified.record
    if (r.id !== rowId || r.kind !== 'evidence') return
    if (r.producer !== 'moonmem' || (r.source !== 'check' && r.source !== 'relay')) return
    let event: EvidenceInfo['event']
    if (r.source === 'check' && r.event) {
      const sk = localKey(p.binding.project_id, r.event.host, r.event.session_id)
      event = { host: r.event.host, session_key: sk, event_key: hostEventKey(sk, r.event.event_id) }
    }
    const info: EvidenceInfo = {
      id: r.id,
      digest: verified.digest,
      task_id: r.task_id,
      source: r.source,
      observed: r.observed,
      observed_at: r.observed_at,
      ...(event ? { event } : {})
    }
    evidenceById.set(r.id, info)
    if (event && includeSession) {
      const list = evidenceBySession.get(event.session_key) ?? []
      list.push(info)
      evidenceBySession.set(event.session_key, list)
    }
  }

  for (const row of rows) {
    if (String(row.kind) === 'evidence') {
      addEvidenceRow(row, true)
      continue
    }
    let verified: ReturnType<typeof verifySource>
    try {
      verified = verifySource(p.root, p.binding.project_id, String(row.relative_path), String(row.digest))
    } catch {
      continue
    }
    const r = verified.record
    if (r.id !== String(row.id)) continue
    if (r.kind === 'handoff') {
      rawHandoffs.push({ record: r })
    } else if (r.kind === 'relay_snapshot') {
      rawRelays.push({ record: r })
    }
  }

  if (filter && (rawHandoffs.length || rawRelays.length)) {
    const missingEvidenceIds = new Set<string>()
    for (const { record: r } of rawHandoffs) {
      for (const ref of r.refs) {
        if (ref.relation === 'evidence' && !evidenceById.has(ref.dst)) missingEvidenceIds.add(ref.dst)
      }
    }
    for (const { record: r } of rawRelays) {
      for (const ref of r.refs) {
        if (ref.relation === 'evidence' && !evidenceById.has(ref.dst)) missingEvidenceIds.add(ref.dst)
      }
    }
    const missingList = [...missingEvidenceIds]
    for (let i = 0; i < missingList.length; i += 400) {
      const chunk = missingList.slice(i, i + 400)
      const ph = chunk.map(() => '?').join(',')
      const extra = p.db.prepare(
        `SELECT id, kind, relative_path, digest FROM docs
         WHERE kind = 'evidence' AND id IN (${ph})
         ORDER BY recorded_at, id`
      ).all(...chunk)
      for (const row of extra) addEvidenceRow(row, false)
    }
  }

  for (const { record: r } of rawHandoffs) {
    const evidence_ids: string[] = []
    for (const ref of r.refs) {
      if (ref.relation !== 'evidence') continue
      const ev = evidenceById.get(ref.dst)
      if (!ev || ev.task_id !== r.task_id) continue
      if (ref.expected_digest && ref.expected_digest !== ev.digest) continue
      if (!evidence_ids.includes(ev.id)) evidence_ids.push(ev.id)
    }
    let event: HandoffInfo['event']
    if (r.event) {
      const sk = localKey(p.binding.project_id, r.event.host, r.event.session_id)
      event = { host: r.event.host, session_key: sk, event_key: hostEventKey(sk, r.event.event_id) }
    }
    const info: HandoffInfo = {
      id: r.id,
      task_id: r.task_id,
      recorded_at: r.recorded_at,
      evidence_ids,
      ...(event ? { event } : {})
    }
    handoffsById.set(r.id, info)
    if (event) {
      const list = handoffsBySession.get(event.session_key) ?? []
      list.push(info)
      handoffsBySession.set(event.session_key, list)
    }
  }

  for (const { record: r } of rawRelays) {
    const evidence_ids: string[] = []
    for (const ref of r.refs) {
      if (ref.relation !== 'evidence') continue
      const ev = evidenceById.get(ref.dst)
      if (!ev || ev.source !== 'relay' || ev.task_id !== r.task_id) continue
      if (ref.expected_digest && ref.expected_digest !== ev.digest) continue
      if (!evidence_ids.includes(ev.id)) evidence_ids.push(ev.id)
    }
    const info: RelayInfo = {
      id: r.id,
      run_id: r.run_id,
      task_id: r.task_id,
      as_of: r.as_of,
      evidence_ids
    }
    relayById.set(r.id, info)
    const list = relayByRunId.get(r.run_id) ?? []
    list.push(info)
    relayByRunId.set(r.run_id, list)
  }

  return { evidenceById, evidenceBySession, handoffsById, handoffsBySession, relayById, relayByRunId }
}
