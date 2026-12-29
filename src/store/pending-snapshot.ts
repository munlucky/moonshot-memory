import type { DatabaseSync } from 'node:sqlite'

// Only the SQLite portion is constant during the read transaction. In particular,
// the rejection file is a separate source and is read again before grouping.
type Member = [role: 'candidate' | 'member' | 'evidence' | 'wiki', id: string, task: string, claim: string]
export type PendingSnapshot = Member[]

export function readPendingSnapshot(db: DatabaseSync, full: boolean, taskId?: string): PendingSnapshot {
  // Test proposal digests once. Drive the lookups from the distinct unapproved
  // pairs, so no candidate means no traversal of unrelated references or wikis.
  const stmt = db.prepare(`WITH unapproved AS MATERIALIZED (
      SELECT n.id, n.task_id, n.claim_hash FROM note_meta n
      JOIN docs d ON d.id=n.id
      WHERE ${taskId === undefined ? '' : 'n.task_id=? AND '}NOT EXISTS (SELECT 1 FROM refs r
        WHERE r.dst=n.id AND r.relation='proposal' AND r.expected_digest=d.digest)
    ), pairs AS MATERIALIZED (
      SELECT DISTINCT task_id, claim_hash FROM unapproved
    ), cluster_notes AS MATERIALIZED (
      SELECT n.id, n.task_id, n.claim_hash FROM pairs u
      CROSS JOIN note_meta n ON n.task_id=u.task_id AND n.claim_hash=u.claim_hash
    )
    SELECT 'candidate', id, task_id, claim_hash FROM unapproved
    UNION ALL
    SELECT 'member', id, task_id, claim_hash FROM cluster_notes
    UNION ALL
    SELECT 'member', r.src, n.task_id, n.claim_hash FROM cluster_notes n
      CROSS JOIN refs r ON r.dst=n.id AND r.relation='proposal'
    UNION ALL
    SELECT 'evidence', r.dst, n.task_id, n.claim_hash FROM cluster_notes n
      CROSS JOIN refs r ON r.src=n.id AND r.relation='evidence'
    ${full ? `UNION ALL
    SELECT 'wiki', w.id, w.task_id, w.claim_hash FROM pairs u
      CROSS JOIN wiki_claims w ON w.task_id=u.task_id AND w.claim_hash=u.claim_hash` : ''}`)
  stmt.setReturnArrays(true)
  return (taskId === undefined ? stmt.all() : stmt.all(taskId)) as unknown as PendingSnapshot
}

// The source batch includes evidence. Review uses same-claim wikis instead and
// verifies references and targets separately through Project.lookup.
export function selectPendingIds(rows: PendingSnapshot, rejected: Set<string>, scope: 'sources' | 'review') {
  const ids = new Set<string>()
  const active = new Set<string>()
  for (const [role, id, task, claim] of rows) {
    if (role !== 'candidate' || rejected.has(id)) continue
    ids.add(id)
    active.add(task + '\0' + claim)
  }
  if (!ids.size) return ids
  const extra = scope === 'sources' ? 'evidence' : 'wiki'
  for (const [role, id, task, claim] of rows) {
    if ((role === 'member' || role === extra) && active.has(task + '\0' + claim)) ids.add(id)
  }
  return ids
}
