import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../domain/z.js'
import { inputDigest, requireThat, uuid } from '../domain/records.js'
import { replaceFile, stage } from './files.js'

const key = z.string().regex(/^[a-f0-9]{64}$/)
const categorySchema = z.enum(['lesson', 'decision', 'preference', 'correction'])

const rejectedEntrySchema = z.strictObject({
  proposal_id: uuid,
  proposal_ids: z.array(uuid).min(1),
  project_id: uuid,
  task_id: z.string().min(1).max(128),
  category: categorySchema,
  target_id: uuid.optional(),
  claim: z.string().min(1).max(1600),
  normalized_claim: z.string().min(1).max(1600),
  decision_fingerprint: key,
  evidence_ids: z.array(uuid),
  source_keys: z.array(z.string().min(1)),
  evidence_fingerprint: key,
  reason: z.string().min(1).max(500).optional(),
  rejected_at: z.iso.datetime({ precision: 3 })
})

const rejectedStoreSchema = z.strictObject({
  schema_version: z.literal(1),
  project_id: uuid,
  entries: z.array(rejectedEntrySchema)
})

export type RejectedEntry = z.infer<typeof rejectedEntrySchema>
export type RejectedStore = z.infer<typeof rejectedStoreSchema>

export type SourcePart = {
  session_key: string
  first_seq: number
  last_seq: number
  segment_id: string
  expected_digest: string
}

export type DecisionIdentity = {
  project_id: string
  task_id: string
  category: RejectedEntry['category']
  target_id?: string
  claim: string
}

export type CandidateFingerprintInput = DecisionIdentity & {
  evidence_ids: string[]
  source_keys?: Array<SourcePart | string>
}

export function rejectedPath(projectRoot: string): string {
  return join(projectRoot, 'collection', 'rejected-proposals.json')
}

// Preserves polarity and negation verbatim while normalizing NFKC and whitespace.
export function normalizeDecisionClaim(claim: string): string {
  return claim.normalize('NFKC').trim().replace(/\s+/g, ' ')
}

export function decisionFingerprint(input: DecisionIdentity): string {
  return inputDigest('rejected decision', [
    input.project_id,
    input.task_id,
    input.category,
    input.target_id ?? null,
    normalizeDecisionClaim(input.claim)
  ])
}

export function sourcePartKey(part: SourcePart): string {
  return `${part.session_key}:${part.segment_id}:${part.first_seq}:${part.last_seq}:${part.expected_digest}`
}

export function normalizeEvidenceIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort()
}

export function normalizeSourceKeys(sources: Iterable<SourcePart | string>): string[] {
  const keys: string[] = []
  for (const s of sources) {
    keys.push(typeof s === 'string' ? s : sourcePartKey(s))
  }
  return [...new Set(keys)].sort()
}

export function evidenceFingerprint(
  evidenceIds: Iterable<string>,
  sourceKeys: Iterable<SourcePart | string> = []
): string {
  return inputDigest('rejected evidence', [
    normalizeEvidenceIds(evidenceIds),
    normalizeSourceKeys(sourceKeys)
  ])
}

export function loadRejected(projectRoot: string, projectId: string): RejectedStore {
  const parent = lstatSync(join(projectRoot, 'collection'), { throwIfNoEntry: false })
  requireThat(!parent || parent.isDirectory(), 'INVALID_STORE', 4)
  const path = rejectedPath(projectRoot)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) {
    return { schema_version: 1, project_id: projectId, entries: [] }
  }
  requireThat(stat.isFile() && stat.nlink === 1, 'INVALID_STORE', 4)
  let parsed: RejectedStore
  try {
    parsed = rejectedStoreSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    requireThat(false, 'INVALID_STORE', 4)
  }
  requireThat(parsed.project_id === projectId, 'INVALID_STORE', 4)
  return parsed
}

export function loadRejectedIds(projectRoot: string, projectId: string): Set<string> {
  const store = loadRejected(projectRoot, projectId)
  const ids = new Set<string>()
  for (const entry of store.entries) {
    ids.add(entry.proposal_id)
    for (const id of entry.proposal_ids) ids.add(id)
  }
  return ids
}

export function rejectedSignature(projectRoot: string, projectId: string): string {
  const store = loadRejected(projectRoot, projectId)
  if (!store.entries.length) return ''
  return inputDigest('rejected store', store.entries.map(e => [
    e.proposal_id,
    e.proposal_ids,
    e.decision_fingerprint,
    e.evidence_fingerprint
  ]))
}

export function saveRejected(projectRoot: string, store: RejectedStore): RejectedStore {
  const validated = rejectedStoreSchema.parse(store)
  const dir = join(projectRoot, 'collection')
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    mkdirSync(dir, { mode: 0o700 })
  }
  requireThat(lstatSync(dir).isDirectory(), 'INVALID_STORE', 4)
  const path = rejectedPath(projectRoot)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  requireThat(!stat || (stat.isFile() && stat.nlink === 1), 'INVALID_STORE', 4)
  const payload = JSON.stringify(validated) + '\n'
  replaceFile(stage(path, payload), path)
  return validated
}

export function addRejectedEntry(
  projectRoot: string,
  projectId: string,
  input: Omit<RejectedEntry, 'normalized_claim' | 'decision_fingerprint' | 'evidence_fingerprint' | 'rejected_at'> & {
    rejected_at?: string
  }
): RejectedEntry {
  const store = loadRejected(projectRoot, projectId)
  const existing = store.entries.find(
    e => e.proposal_id === input.proposal_id || e.proposal_ids.includes(input.proposal_id)
  )
  if (existing) return existing

  const normalized_claim = normalizeDecisionClaim(input.claim)
  const evidence_ids = normalizeEvidenceIds(input.evidence_ids)
  const source_keys = normalizeSourceKeys(input.source_keys)
  const proposal_ids = [...new Set([input.proposal_id, ...input.proposal_ids])].sort()
  const entry: RejectedEntry = {
    proposal_id: input.proposal_id,
    proposal_ids,
    project_id: projectId,
    task_id: input.task_id,
    category: input.category,
    ...(input.target_id !== undefined ? { target_id: input.target_id } : {}),
    claim: input.claim,
    normalized_claim,
    decision_fingerprint: decisionFingerprint({
      project_id: projectId,
      task_id: input.task_id,
      category: input.category,
      target_id: input.target_id,
      claim: input.claim
    }),
    evidence_ids,
    source_keys,
    evidence_fingerprint: evidenceFingerprint(evidence_ids, source_keys),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    rejected_at: input.rejected_at ?? new Date().toISOString()
  }
  saveRejected(projectRoot, {
    ...store,
    entries: [...store.entries, entry]
  })
  return entry
}

export function removeRejectedEntry(
  projectRoot: string,
  projectId: string,
  proposalId: string
): RejectedEntry[] {
  const store = loadRejected(projectRoot, projectId)
  const removed: RejectedEntry[] = []
  const kept: RejectedEntry[] = []
  for (const entry of store.entries) {
    if (entry.proposal_id === proposalId || entry.proposal_ids.includes(proposalId)) {
      removed.push(entry)
    } else {
      kept.push(entry)
    }
  }
  if (!removed.length) return []
  saveRejected(projectRoot, { ...store, entries: kept })
  return removed
}

export function findRejectedByDecision(
  store: RejectedStore,
  identity: DecisionIdentity
): RejectedEntry[] {
  const fp = decisionFingerprint(identity)
  return store.entries.filter(e => e.decision_fingerprint === fp)
}

// Suppresses automatic re-proposal ONLY when decision identity matches AND no substantively
// new verified evidence_ids exist compared to prior rejection(s) of the same decision.
export function matchRejected(
  store: RejectedStore,
  candidate: CandidateFingerprintInput
): RejectedEntry | undefined {
  const matching = findRejectedByDecision(store, candidate)
  if (!matching.length) return undefined
  const candEvidence = normalizeEvidenceIds(candidate.evidence_ids)
  const rejectedEvidence = new Set<string>()
  for (const entry of matching) {
    for (const id of entry.evidence_ids) rejectedEvidence.add(id)
  }
  const hasNewVerifiedEvidence = candEvidence.some(id => !rejectedEvidence.has(id))
  if (hasNewVerifiedEvidence) return undefined
  return matching[matching.length - 1]
}
