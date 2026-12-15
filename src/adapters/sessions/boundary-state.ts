import { existsSync, lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { Fault } from '../../domain/records.js'
import { home, type Binding } from '../../store/bindings.js'
import { stage } from '../../store/files.js'
import { save, serializeState, state, transaction, type BoundaryEntry, type State } from '../../store/session-index.js'

export function sameBoundaryKey(a: Pick<BoundaryEntry, 'task_id' | 'first_seq' | 'last_seq'>,
  b: Pick<BoundaryEntry, 'task_id' | 'first_seq' | 'last_seq'>) {
  return a.task_id === b.task_id && a.first_seq === b.first_seq && a.last_seq === b.last_seq
}

function sameStringArray(a: string[], b: string[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export type BoundaryStateOptions = {
  checkApproval?: () => void
  busyTimeoutMs?: number
  beforeCommit?: () => void
}

function updateBoundaryState(
  binding: Binding,
  sessionKey: string,
  computeNext: (s: State) => State | undefined,
  options?: BoundaryStateOptions
) {
  const root = join(home(), 'projects', binding.project_id)
  let expectedJson: string | undefined
  let stagedTemp: string | undefined
  try {
    if (existsSync(join(root, 'index.sqlite')) && lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
      let current: State | undefined
      try {
        current = transaction(binding, false, p => state(p, sessionKey), options?.busyTimeoutMs)
      } catch (error) {
        if (error instanceof Fault && error.code === 'BUSY') throw error
      }
      if (current && !current.excluded && !current.dirty) {
        const next = computeNext(current)
        if (next) {
          expectedJson = JSON.stringify(current)
          stagedTemp = stage(join(root, '.boundary-' + sessionKey), serializeState(next))
        }
      }
    }
    options?.beforeCommit?.()
    transaction(binding, true, p => {
      options?.checkApproval?.()
      const s = state(p, sessionKey)
      if (!s || s.excluded || s.dirty) return
      const next = computeNext(s)
      if (!next) return
      const temp = stagedTemp && JSON.stringify(s) === expectedJson ? stagedTemp : undefined
      save(p, next, temp)
      if (temp) stagedTemp = undefined
    }, options?.busyTimeoutMs)
  } finally {
    if (stagedTemp) {
      try { unlinkSync(stagedTemp) } catch { /* already moved or removed */ }
    }
  }
}

export function recordPendingBoundary(
  binding: Binding,
  sessionKey: string,
  entry: Omit<BoundaryEntry, 'status'>,
  options?: BoundaryStateOptions
) {
  const sortedIds = [...new Set(entry.evidence_ids)].sort().slice(0, 12)
  updateBoundaryState(binding, sessionKey, s => {
    const list = [...(s.boundaries ?? [])]
    const idx = list.findIndex(b => sameBoundaryKey(b, entry))
    if (idx >= 0) {
      const existing = list[idx]!
      if (existing.status === 'confirmed' && sameStringArray(existing.evidence_ids, sortedIds)) return undefined
      list[idx] = { ...entry, evidence_ids: sortedIds, status: 'pending' }
    } else {
      list.push({ ...entry, evidence_ids: sortedIds, status: 'pending' })
    }
    return { ...s, boundaries: list }
  }, options)
}

export function confirmBoundary(
  binding: Binding,
  sessionKey: string,
  entry: Omit<BoundaryEntry, 'status'> & { episode_id?: string },
  options?: BoundaryStateOptions
) {
  const sortedIds = [...new Set(entry.evidence_ids)].sort().slice(0, 12)
  updateBoundaryState(binding, sessionKey, s => {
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
        return undefined
      }
      list[idx] = next
    } else {
      list.push(next)
    }
    return { ...s, boundaries: list }
  }, options)
}
