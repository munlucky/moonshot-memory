import type { Binding } from '../../store/bindings.js'
import { save, state, transaction, type BoundaryEntry } from '../../store/session-index.js'

export function sameBoundaryKey(a: Pick<BoundaryEntry, 'task_id' | 'first_seq' | 'last_seq'>,
  b: Pick<BoundaryEntry, 'task_id' | 'first_seq' | 'last_seq'>) {
  return a.task_id === b.task_id && a.first_seq === b.first_seq && a.last_seq === b.last_seq
}

function sameStringArray(a: string[], b: string[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export function recordPendingBoundary(binding: Binding, sessionKey: string, entry: Omit<BoundaryEntry, 'status'>) {
  const sortedIds = [...new Set(entry.evidence_ids)].sort().slice(0, 12)
  transaction(binding, true, p => {
    const s = state(p, sessionKey)
    if (!s || s.excluded || s.dirty) return
    const list = [...(s.boundaries ?? [])]
    const idx = list.findIndex(b => sameBoundaryKey(b, entry))
    if (idx >= 0) {
      const existing = list[idx]!
      if (existing.status === 'confirmed' && sameStringArray(existing.evidence_ids, sortedIds)) return
      list[idx] = { ...entry, evidence_ids: sortedIds, status: 'pending' }
    } else {
      list.push({ ...entry, evidence_ids: sortedIds, status: 'pending' })
    }
    s.boundaries = list
    save(p, s)
  })
}

export function confirmBoundary(
  binding: Binding,
  sessionKey: string,
  entry: Omit<BoundaryEntry, 'status'> & { episode_id?: string }
) {
  const sortedIds = [...new Set(entry.evidence_ids)].sort().slice(0, 12)
  transaction(binding, true, p => {
    const s = state(p, sessionKey)
    if (!s || s.excluded || s.dirty) return
    const list = [...(s.boundaries ?? [])]
    const idx = list.findIndex(b => sameBoundaryKey(b, entry))
    const next: BoundaryEntry = {
      boundary: entry.boundary,
      task_id: entry.task_id,
      first_seq: entry.first_seq,
      last_seq: entry.last_seq,
      evidence_ids: sortedIds,
      ...(entry.episode_id ? { episode_id: entry.episode_id } : {}),
      status: 'confirmed'
    }
    if (idx >= 0) {
      const prev = list[idx]!
      if (prev.status === 'confirmed' && prev.episode_id === next.episode_id &&
          prev.boundary === next.boundary && sameStringArray(prev.evidence_ids, next.evidence_ids)) {
        return
      }
      list[idx] = next
    } else {
      list.push(next)
    }
    s.boundaries = list
    save(p, s)
  })
}
