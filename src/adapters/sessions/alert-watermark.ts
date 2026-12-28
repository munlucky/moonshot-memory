import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../../domain/z.js'
import { inputDigest, requireThat, uuid } from '../../domain/records.js'
import { home, type Binding } from '../../store/bindings.js'
import { replaceFile, stage } from '../../store/files.js'
import type { IndexHealth } from '../../store/project.js'
import {
  HISTORICAL_QUARANTINE_REASONS,
  type SyncState,
  type SyncStatusReport,
  type SyncSummary,
  type SyncSummaryKind
} from './sync-state.js'

const indexStateSchema = z.enum(['empty', 'ready', 'stale', 'recovery_required'])

export const projectAlertWatermarkSchema = z.strictObject({
  delivered_candidate_ids: z.array(z.string().min(1)),
  index_state: indexStateSchema.optional(),
  index_alert_fingerprint: z.string().min(1).optional(),
  updated_at: z.string()
})
export type ProjectAlertWatermark = z.infer<typeof projectAlertWatermarkSchema>

export const bindingAlertWatermarkSchema = z.strictObject({
  held_items: z.array(z.string().min(1)),
  held_reasons: z.array(z.string().min(1)),
  held_fingerprint: z.string().min(1).optional(),
  collection_error_fingerprint: z.string().min(1).optional(),
  severity_rank: z.number().int().nonnegative().optional(),
  summary_kind: z.string().min(1).optional(),
  updated_at: z.string()
})
export type BindingAlertWatermark = z.infer<typeof bindingAlertWatermarkSchema>

export const alertWatermarkFileSchema = z.strictObject({
  schema_version: z.literal(1),
  project_id: uuid,
  project: projectAlertWatermarkSchema.optional(),
  bindings: z.record(uuid, bindingAlertWatermarkSchema)
})
export type AlertWatermarkFile = z.infer<typeof alertWatermarkFileSchema>

export type HeldFingerprint = {
  binding_id?: string
  project_id?: string
  fingerprint: string
  items: string[]
  reasons: string[]
  all_items?: string[]
  quarantine_count?: number
  actionable_count?: number
  candidate_ids?: string[]
  error_fingerprint?: string
}

export type AlertReason =
  | 'index_recovery_required'
  | 'index_stale'
  | 'approval_expired'
  | 'sync_failed'
  | 'held_added'
  | 'state_worsened'
  | 'new_candidates'

export type AlertDecision = {
  notify: boolean
  line: string | null
  reasons: AlertReason[]
  scopes: Array<'binding' | 'project'>
  binding_notify: boolean
  project_notify: boolean
  new_held_items: string[]
  new_held_reasons: string[]
  undelivered_candidate_ids: string[]
}

const KIND_SEVERITY: Record<SyncSummaryKind, number> = {
  disabled: 0,
  paused: 0,
  not_run: 0,
  idle: 0,
  partial: 1,
  pending_reviews: 2,
  held_only: 3,
  failed: 4,
  scope_check_required: 5,
  index_stale: 6,
  recovery_required: 7
}

export function alertWatermarkPath(projectId: string): string {
  return join(home(), 'projects', projectId, 'collection', 'alert-watermark.json')
}

export function emptyAlertWatermark(projectId: string): AlertWatermarkFile {
  return {
    schema_version: 1,
    project_id: projectId,
    bindings: {}
  }
}

// Pure read-only load; never creates directories or files.
export function loadAlertWatermark(projectId: string): AlertWatermarkFile {
  const path = alertWatermarkPath(projectId)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return emptyAlertWatermark(projectId)
  requireThat(stat.isFile() && stat.nlink === 1, 'INVALID_STORE', 4)
  let parsed: AlertWatermarkFile
  try {
    parsed = alertWatermarkFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    requireThat(false, 'INVALID_STORE', 4)
  }
  requireThat(parsed.project_id === projectId, 'INVALID_STORE', 4)
  return parsed
}

export function saveAlertWatermark(watermark: AlertWatermarkFile): AlertWatermarkFile {
  const validated = alertWatermarkFileSchema.parse(watermark)
  const projectDir = join(home(), 'projects', validated.project_id)
  if (!lstatSync(projectDir, { throwIfNoEntry: false })) {
    mkdirSync(projectDir, { recursive: true, mode: 0o700 })
  }
  const dir = join(projectDir, 'collection')
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    mkdirSync(dir, { mode: 0o700 })
  }
  requireThat(lstatSync(dir).isDirectory(), 'INVALID_STORE', 4)
  const path = alertWatermarkPath(validated.project_id)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  requireThat(!stat || (stat.isFile() && stat.nlink === 1), 'INVALID_STORE', 4)
  const payload = JSON.stringify(validated) + '\n'
  replaceFile(stage(path, payload), path)
  return validated
}

export function buildHeldFingerprint(
  binding: Pick<Binding, 'binding_id' | 'project_id'>,
  state?: SyncState,
  candidateIds?: readonly string[],
  report?: SyncStatusReport
): HeldFingerprint {
  const actionableItems: string[] = []
  const allItems: string[] = []
  const actionableReasons = new Set<string>()
  let quarantineCount = 0

  if (state) {
    for (const tf of Object.values(state.files)) {
      if (tf.status !== 'held') continue
      const reason = tf.reason ?? 'UNKNOWN'
      const itemId = `file:${tf.file_key}:${reason}`
      allItems.push(itemId)
      if (HISTORICAL_QUARANTINE_REASONS.has(reason)) {
        quarantineCount++
      } else {
        actionableItems.push(itemId)
        actionableReasons.add(reason)
      }
    }
    const derivHeld = state.derivation?.held ?? 0
    if (derivHeld > 0) {
      const derivReasons = [...new Set(state.derivation?.reasons ?? ['DERIVATION_HELD'])].sort()
      const itemId = `derivation:held:${derivHeld}:${derivReasons.join(',')}`
      actionableItems.push(itemId)
      allItems.push(itemId)
      for (const r of derivReasons) actionableReasons.add(r)
    }
  }

  const items = [...new Set(actionableItems)].sort()
  const all_items = [...new Set(allItems)].sort()
  const reasons = [...actionableReasons].sort()
  const sortedCandidates = candidateIds ? [...new Set(candidateIds)].sort() : undefined

  let error_fingerprint: string | undefined
  const approval = report?.approval ?? state?.status
  const collectionStatus = report?.collection.status ?? state?.collection?.status
  const derivation = report?.derivation ?? state?.derivation
  const blockedEntries = Object.entries(report?.blocked ?? {}).sort(([a], [b]) => a.localeCompare(b))
  if (approval === 'reapproval_required' || collectionStatus === 'blocked') {
    error_fingerprint = inputDigest('alert approval/blocked', [
      approval ?? null,
      collectionStatus ?? null,
      state?.scope_digest ?? null,
      blockedEntries
    ])
  } else if (derivation && (derivation.status === 'failed' || derivation.status === 'conflict' || derivation.status === 'pending')) {
    error_fingerprint = inputDigest('alert sync/derivation failure', [
      derivation.status,
      'failed' in derivation ? derivation.failed : 0,
      'conflicts' in derivation ? derivation.conflicts : 0,
      'reasons' in derivation ? [...derivation.reasons].sort() : [],
      state?.last_run_at ?? null
    ])
  }

  return {
    binding_id: binding.binding_id,
    project_id: binding.project_id,
    fingerprint: inputDigest('held fingerprint', [items, reasons]),
    items,
    reasons,
    all_items,
    quarantine_count: quarantineCount,
    actionable_count: items.length,
    ...(sortedCandidates !== undefined ? { candidate_ids: sortedCandidates } : {}),
    ...(error_fingerprint !== undefined ? { error_fingerprint } : {})
  }
}

export function decideAlert(
  summary: SyncSummary,
  heldFingerprint: HeldFingerprint,
  priorWatermark?: AlertWatermarkFile | null
): AlertDecision {
  const priorProject = priorWatermark?.project
  const priorBinding = heldFingerprint.binding_id
    ? priorWatermark?.bindings[heldFingerprint.binding_id]
    : undefined

  const reasons: AlertReason[] = []
  let projectNotify = false
  let bindingNotify = false
  let newHeldItems: string[] = []
  let newHeldReasons: string[] = []
  let undeliveredCandidates: string[] = []

  // 1. Project-scoped: index recovery / stale
  const isIndexBroken = summary.kind === 'recovery_required' || summary.kind === 'index_stale'
  if (isIndexBroken) {
    const currentIndexFp = summary.kind
    const worsened = priorProject?.index_state === 'stale' && summary.index_state === 'recovery_required'
    if (priorProject?.index_alert_fingerprint !== currentIndexFp || worsened) {
      projectNotify = true
      reasons.push(summary.kind === 'recovery_required' ? 'index_recovery_required' : 'index_stale')
    }
  }

  const syncPausedOrDisabled = summary.kind === 'disabled' || summary.kind === 'paused'

  // 2. Project-scoped: review candidates (tracked by stable IDs, not counts alone)
  if (!isIndexBroken && !syncPausedOrDisabled) {
    if (heldFingerprint.candidate_ids !== undefined) {
      const deliveredSet = new Set(priorProject?.delivered_candidate_ids ?? [])
      const currentCandidates = [...new Set(heldFingerprint.candidate_ids)].sort()
      undeliveredCandidates = currentCandidates.filter(id => !deliveredSet.has(id))
      if (undeliveredCandidates.length > 0) {
        projectNotify = true
        reasons.push('new_candidates')
      }
    } else if (summary.kind === 'pending_reviews' && (summary.recent_proposed === null || summary.recent_proposed > 0)) {
      projectNotify = true
      reasons.push('new_candidates')
    }
  }

  // 3. Binding-scoped: approval expiry, sync/derivation failure, actionable held additions, state worsening
  if (!isIndexBroken && !syncPausedOrDisabled) {
    if (summary.kind === 'scope_check_required') {
      const errFp = heldFingerprint.error_fingerprint ?? 'scope_check_required'
      if (priorBinding?.collection_error_fingerprint !== errFp) {
        bindingNotify = true
        reasons.push('approval_expired')
      }
    } else if (summary.kind === 'failed') {
      const errFp = heldFingerprint.error_fingerprint ?? 'failed'
      if (priorBinding?.collection_error_fingerprint !== errFp) {
        bindingNotify = true
        reasons.push('sync_failed')
      }
    }

    const priorItems = new Set(priorBinding?.held_items ?? [])
    const priorReasons = new Set(priorBinding?.held_reasons ?? [])
    newHeldItems = heldFingerprint.items.filter(item => !priorItems.has(item))
    newHeldReasons = heldFingerprint.reasons.filter(r => !priorReasons.has(r))
    if (newHeldItems.length > 0 || newHeldReasons.length > 0) {
      bindingNotify = true
      reasons.push('held_added')
    }

    const currentRank = KIND_SEVERITY[summary.kind]
    const priorRank = priorBinding?.severity_rank
    const hasActionableHeld = summary.has_actionable_held ?? heldFingerprint.items.length > 0
    const isActionableBindingAlert =
      summary.kind === 'failed' ||
      summary.kind === 'scope_check_required' ||
      (summary.kind === 'held_only' && hasActionableHeld)
    if (priorRank !== undefined && currentRank > priorRank && isActionableBindingAlert) {
      bindingNotify = true
      if (!reasons.includes('approval_expired') && !reasons.includes('sync_failed') && !reasons.includes('held_added')) {
        reasons.push('state_worsened')
      }
    }
  }

  const notify = bindingNotify || projectNotify
  const scopes: Array<'binding' | 'project'> = []
  if (bindingNotify) scopes.push('binding')
  if (projectNotify) scopes.push('project')

  let line: string | null = null
  if (notify) {
    if (summary.alert_line) {
      line = summary.alert_line
    } else if (undeliveredCandidates.length > 0) {
      const pendingCount = summary.pending_reviews ?? undeliveredCandidates.length
      line = `메모리 · 검토 대기 ${pendingCount}건 (신규 후보 ${undeliveredCandidates.length}건) · moonmem review 실행`
    } else {
      line = summary.status_line
    }
  }

  return {
    notify,
    line,
    reasons,
    scopes,
    binding_notify: bindingNotify,
    project_notify: projectNotify,
    new_held_items: newHeldItems,
    new_held_reasons: newHeldReasons,
    undelivered_candidate_ids: undeliveredCandidates
  }
}

// Explicit consumer recording: call ONLY after actual output/delivery succeeds.
// Preserves all other bindings and unrelated scopes inside the same alert-watermark.json file.
export function recordAlertDelivery(
  binding: Pick<Binding, 'binding_id' | 'project_id'>,
  decision: AlertDecision,
  heldFingerprint: HeldFingerprint,
  summary: SyncSummary,
  deliveredAt = new Date().toISOString()
): AlertWatermarkFile {
  const current = loadAlertWatermark(binding.project_id)
  const nextBindings: Record<string, BindingAlertWatermark> = { ...current.bindings }
  let nextProject: ProjectAlertWatermark | undefined = current.project

  if (decision.binding_notify) {
    const errFp =
      summary.kind === 'scope_check_required'
        ? (heldFingerprint.error_fingerprint ?? 'scope_check_required')
        : summary.kind === 'failed'
          ? (heldFingerprint.error_fingerprint ?? 'failed')
          : undefined
    nextBindings[binding.binding_id] = {
      held_items: [...new Set(heldFingerprint.items)].sort(),
      held_reasons: [...new Set(heldFingerprint.reasons)].sort(),
      held_fingerprint: heldFingerprint.fingerprint,
      ...(errFp !== undefined ? { collection_error_fingerprint: errFp } : {}),
      severity_rank: KIND_SEVERITY[summary.kind],
      summary_kind: summary.kind,
      updated_at: deliveredAt
    }
  }

  if (decision.project_notify) {
    const isIndexBroken = summary.kind === 'recovery_required' || summary.kind === 'index_stale'
    const priorDelivered = current.project?.delivered_candidate_ids ?? []
    let nextDeliveredCandidates: string[]
    if (isIndexBroken) {
      nextDeliveredCandidates = [...priorDelivered]
    } else if (heldFingerprint.candidate_ids !== undefined) {
      const currentSet = new Set(heldFingerprint.candidate_ids)
      const activePrior = priorDelivered.filter(id => currentSet.has(id))
      nextDeliveredCandidates = [...new Set([...activePrior, ...decision.undelivered_candidate_ids])].sort()
    } else {
      nextDeliveredCandidates = [...priorDelivered]
    }
    const indexState: IndexHealth = summary.index_state
    nextProject = {
      delivered_candidate_ids: nextDeliveredCandidates,
      index_state: indexState,
      ...(isIndexBroken ? { index_alert_fingerprint: summary.kind } : {}),
      updated_at: deliveredAt
    }
  }

  return saveAlertWatermark({
    schema_version: 1,
    project_id: binding.project_id,
    ...(nextProject ? { project: nextProject } : {}),
    bindings: nextBindings
  })
}

export async function deliverAlert(
  binding: Pick<Binding, 'binding_id' | 'project_id'>,
  summary: SyncSummary,
  heldFingerprint: HeldFingerprint,
  deliver: (line: string, decision: AlertDecision) => boolean | void | Promise<boolean | void>,
  deliveredAt?: string
): Promise<{ decision: AlertDecision, delivered: boolean }> {
  const prior = loadAlertWatermark(binding.project_id)
  const decision = decideAlert(summary, heldFingerprint, prior)
  if (!decision.notify || !decision.line) {
    return { decision, delivered: false }
  }
  const outcome = await deliver(decision.line, decision)
  if (outcome === false) {
    return { decision, delivered: false }
  }
  recordAlertDelivery(binding, decision, heldFingerprint, summary, deliveredAt)
  return { decision, delivered: true }
}
