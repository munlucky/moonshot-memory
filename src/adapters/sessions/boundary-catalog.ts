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

export function loadLinkCatalog(p: Project): ProjectLinkCatalog {
  const evidenceById = new Map<string, EvidenceInfo>()
  const evidenceBySession = new Map<string, EvidenceInfo[]>()
  const handoffsById = new Map<string, HandoffInfo>()
  const handoffsBySession = new Map<string, HandoffInfo[]>()
  const relayById = new Map<string, RelayInfo>()
  const relayByRunId = new Map<string, RelayInfo[]>()

  const rows = p.db.prepare(
    `SELECT id, kind, relative_path, digest FROM docs
     WHERE kind IN ('evidence', 'handoff', 'relay_snapshot')
     ORDER BY kind, recorded_at, id`
  ).all()

  const rawHandoffs: Array<{ record: Extract<ReturnType<typeof verifySource>['record'], { kind: 'handoff' }> }> = []
  const rawRelays: Array<{ record: Extract<ReturnType<typeof verifySource>['record'], { kind: 'relay_snapshot' }> }> = []

  for (const row of rows) {
    let verified: ReturnType<typeof verifySource>
    try {
      verified = verifySource(p.root, p.binding.project_id, String(row.relative_path), String(row.digest))
    } catch {
      continue
    }
    const r = verified.record
    if (r.id !== String(row.id)) continue
    if (r.kind === 'evidence') {
      if (r.producer !== 'moonmem' || (r.source !== 'check' && r.source !== 'relay')) continue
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
      if (event) {
        const list = evidenceBySession.get(event.session_key) ?? []
        list.push(info)
        evidenceBySession.set(event.session_key, list)
      }
    } else if (r.kind === 'handoff') {
      rawHandoffs.push({ record: r })
    } else if (r.kind === 'relay_snapshot') {
      rawRelays.push({ record: r })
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
