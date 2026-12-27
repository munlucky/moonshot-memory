import { lstatSync, readdirSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { Fault, inputDigest, requireThat, uuid } from '../../domain/records.js'
import { agySource } from '../../domain/session.js'
import { home, inside, type Binding } from '../../store/bindings.js'
import { replaceFile, stage } from '../../store/files.js'
import { fingerprint } from '../../store/recall-catalog.js'
import { agyPath, type AgyScope } from './agy-scope.js'
import { readManifest, scopeSchema, type ScopeEntry } from './discover.js'
import { loadSyncState, verifyBinding } from './sync-state.js'

export type AgySourceKind = 'agy_cli' | 'agy_app'

const AGY_PRODUCTS: Record<AgySourceKind, string> = {
  agy_cli: 'antigravity-cli',
  agy_app: 'antigravity'
}

export type AgyApprovalState =
  | 'approved'
  | 'unapproved'
  | 'other_binding'
  | 'other_project'
  | 'legacy_reapproval_required'

export type AgyConversationInfo = {
  source: AgySourceKind
  conversation_id: string
  bytes: number
  mtime: string
  mark: string
  file_key: string
  approval: AgyApprovalState
}

export type AgyRejectedEntry = {
  source: AgySourceKind
  conversation_id?: string
  reason: 'UNSAFE_SOURCE' | 'UNSUPPORTED_SOURCE' | 'SOURCE_READ_FAILED'
}

export type AgySourceSummary = {
  source: AgySourceKind
  conversations: number
  approved: number
  unapproved: number
  rejected: number
  legacy_reapproval_required: boolean
}

export type AgyListResult = {
  status: 'listed'
  project_id: string
  binding_id: string
  read_bytes: 0
  sources: AgySourceSummary[]
  conversations: AgyConversationInfo[]
  rejected: AgyRejectedEntry[]
}

export type AgyListOptions = {
  manifest?: string
  target?: string
  root?: string
}

export type AgyMutationOptions = {
  target?: string
  root?: string
  apply?: string
}

export type AgyMutationResult = {
  status: 'preview' | 'applied'
  operation: 'approve' | 'revoke'
  project_id: string
  binding_id: string
  source: AgySourceKind
  changed: boolean
  added: string[]
  removed: string[]
  already_approved: string[]
  conversations_after: number
  read_bytes: 0
  schedule_reset_warning: boolean
  schedule_reregister_instructions?: string
  manifest_digest?: string
  digest?: string
}

const SCHEDULE_GUIDANCE =
  '기존 활성 예약이 있습니다. 범위 변경 전 일치하는 관리 예약을 해제(moonmem session sync unschedule --dry-run -> --apply <digest>)하고, 범위 승인(moonmem session sync enable --source <manifest> --dry-run -> --apply <digest>) 후 예약을 다시 등록(moonmem session sync schedule --dry-run -> --apply <digest>)하세요.'

function parseTarget(target?: string): AgySourceKind | undefined {
  if (target === undefined) return undefined
  const parsed = agySource.safeParse(target)
  requireThat(parsed.success, 'INVALID_INPUT')
  return parsed.data
}

function isInsideOrEqual(base: string, candidate: string): boolean {
  return !relative(base, candidate) || inside(base, candidate)
}

function isLegacyEntry(entry?: Pick<AgyScope, 'conversations'>): boolean {
  return entry?.conversations?.some(c => c.verified_finals !== undefined) ?? false
}

// Strict 0-byte metadata path validation: rejects symlinks, junctions, hardlinks,
// store-internal paths, and any ancestor symlink/junction up to the product root.
function checkSafeNode(
  path: string,
  source: AgySourceKind,
  expectFile: boolean,
  store: string
): { ok: true; stat: BigIntStats } | { ok: false; reason: 'UNSAFE_SOURCE' | 'SOURCE_READ_FAILED' } {
  const resolved = resolve(path)
  if (isInsideOrEqual(store, resolved)) return { ok: false, reason: 'UNSAFE_SOURCE' }

  let stat: BigIntStats | undefined
  try {
    stat = lstatSync(resolved, { bigint: true, throwIfNoEntry: false })
  } catch {
    return { ok: false, reason: 'SOURCE_READ_FAILED' }
  }
  if (!stat) return { ok: false, reason: 'SOURCE_READ_FAILED' }
  if (stat.isSymbolicLink()) return { ok: false, reason: 'UNSAFE_SOURCE' }

  let real: string
  try {
    real = realpathSync.native(resolved)
  } catch {
    return { ok: false, reason: 'UNSAFE_SOURCE' }
  }
  if (relative(resolved, real) !== '' || isInsideOrEqual(store, real)) {
    return { ok: false, reason: 'UNSAFE_SOURCE' }
  }

  if (expectFile) {
    if (!stat.isFile() || stat.nlink !== 1n) return { ok: false, reason: 'UNSAFE_SOURCE' }
  } else {
    if (!stat.isDirectory()) return { ok: false, reason: 'UNSAFE_SOURCE' }
  }

  const product = AGY_PRODUCTS[source]
  for (let cur = expectFile ? dirname(resolved) : resolved; ; cur = dirname(cur)) {
    let anc: ReturnType<typeof lstatSync>
    try {
      anc = lstatSync(cur, { bigint: true })
    } catch {
      return { ok: false, reason: 'UNSAFE_SOURCE' }
    }
    if (anc.isSymbolicLink() || !anc.isDirectory()) return { ok: false, reason: 'UNSAFE_SOURCE' }
    if (basename(cur) === product) break
    const parent = dirname(cur)
    if (parent === cur) return { ok: false, reason: 'UNSAFE_SOURCE' }
  }

  return { ok: true, stat }
}

type DiscoveredAgyFile = {
  conversation_id: string
  path: string
  bytes: number
  mtime: string
  mark: string
  file_key: string
}

// Walks ONLY the strict AGY layout using filesystem metadata (0-byte transcript reads).
function scanAgyRootMetadata(
  source: AgySourceKind,
  rootPath: string,
  store: string
): { found: DiscoveredAgyFile[]; rejected: AgyRejectedEntry[] } {
  const resolvedRoot = resolve(rootPath)
  const route = agyPath(source, resolvedRoot)
  requireThat(route, 'UNSUPPORTED_SOURCE')

  const rootIsFile = route.remaining.length === 0
  const rootCheck = checkSafeNode(resolvedRoot, source, rootIsFile, store)
  if (!rootCheck.ok) {
    throw new Fault(rootCheck.reason)
  }

  const found: DiscoveredAgyFile[] = []
  const rejected: AgyRejectedEntry[] = []

  if (rootIsFile) {
    const stat = rootCheck.stat
    const convId = route.id!
    found.push({
      conversation_id: convId,
      path: resolvedRoot,
      bytes: Number(stat.size),
      mtime: new Date(Number(stat.mtimeMs)).toISOString(),
      mark: fingerprint(stat),
      file_key: inputDigest('batch file', [source, resolvedRoot])
    })
    return { found, rejected }
  }

  function descend(dir: string, remaining: readonly (string | null)[], convId?: string) {
    const [next, ...rest] = remaining
    if (next === undefined) return

    if (next === null) {
      let names: string[]
      try {
        names = readdirSync(dir).sort()
      } catch {
        rejected.push({ source, reason: 'SOURCE_READ_FAILED' })
        return
      }
      for (const child of names) {
        if (!uuid.safeParse(child).success) {
          rejected.push({ source, reason: 'UNSUPPORTED_SOURCE' })
          continue
        }
        const childPath = join(dir, child)
        const check = checkSafeNode(childPath, source, false, store)
        if (!check.ok) {
          rejected.push({ source, conversation_id: child, reason: check.reason })
          continue
        }
        descend(childPath, rest, child)
      }
      return
    }

    const childPath = join(dir, next)
    const exists = lstatSync(childPath, { bigint: true, throwIfNoEntry: false })
    if (!exists) return

    const isTranscript = rest.length === 0
    const check = checkSafeNode(childPath, source, isTranscript, store)
    if (!check.ok) {
      rejected.push({ source, ...(convId ? { conversation_id: convId } : {}), reason: check.reason })
      return
    }

    if (isTranscript) {
      const stat = check.stat
      const id = convId ?? route!.id
      if (!id) {
        rejected.push({ source, reason: 'UNSUPPORTED_SOURCE' })
        return
      }
      found.push({
        conversation_id: id,
        path: childPath,
        bytes: Number(stat.size),
        mtime: new Date(Number(stat.mtimeMs)).toISOString(),
        mark: fingerprint(stat),
        file_key: inputDigest('batch file', [source, childPath])
      })
      return
    }

    descend(childPath, rest, convId)
  }

  descend(resolvedRoot, route.remaining, route.id)
  return { found, rejected }
}

function classifyApproval(
  binding: Binding,
  entry: Pick<AgyScope, 'conversations'> | undefined,
  conversationId: string
): AgyApprovalState {
  if (!entry?.conversations) return 'unapproved'
  const mapping = entry.conversations.find(c => c.conversation_id === conversationId)
  if (!mapping) return 'unapproved'
  if (mapping.project_id !== binding.project_id) return 'other_project'
  if (mapping.binding_id !== binding.binding_id) return 'other_binding'
  if (mapping.verified_finals !== undefined || isLegacyEntry(entry)) return 'legacy_reapproval_required'
  return 'approved'
}

export function listAgyConversations(binding: Binding, options: AgyListOptions): AgyListResult {
  verifyBinding(binding)
  const target = parseTarget(options.target)
  requireThat(Boolean(options.manifest) !== Boolean(options.root), 'INVALID_INPUT')

  const store = realpathSync.native(home())
  let agyEntries: Array<{ source: AgySourceKind; root: string; conversations?: AgyScope['conversations'] }>

  if (options.manifest) {
    const { entries } = readManifest(options.manifest)
    agyEntries = entries
      .filter((e): e is ScopeEntry & { source: AgySourceKind } =>
        (e.source === 'agy_cli' || e.source === 'agy_app') && (!target || e.source === target)
      )
      .map(e => ({ source: e.source, root: e.root, conversations: e.conversations }))
  } else {
    requireThat(target, 'INVALID_INPUT')
    agyEntries = [{ source: target, root: resolve(options.root!) }]
  }

  const sources: AgySourceSummary[] = []
  const conversations: AgyConversationInfo[] = []
  const rejected: AgyRejectedEntry[] = []

  for (const entry of agyEntries) {
    const scanned = scanAgyRootMetadata(entry.source, entry.root, store)
    const legacy = isLegacyEntry(entry)
    let approved = 0
    let unapproved = 0
    for (const file of scanned.found) {
      const approval = classifyApproval(binding, entry, file.conversation_id)
      if (approval === 'approved') approved++
      else if (approval === 'unapproved') unapproved++
      conversations.push({
        source: entry.source,
        conversation_id: file.conversation_id,
        bytes: file.bytes,
        mtime: file.mtime,
        mark: file.mark,
        file_key: file.file_key,
        approval
      })
    }
    rejected.push(...scanned.rejected)
    sources.push({
      source: entry.source,
      conversations: scanned.found.length,
      approved,
      unapproved,
      rejected: scanned.rejected.length,
      legacy_reapproval_required: legacy
    })
  }

  conversations.sort((a, b) => a.source.localeCompare(b.source) || a.conversation_id.localeCompare(b.conversation_id))

  return {
    status: 'listed',
    project_id: binding.project_id,
    binding_id: binding.binding_id,
    read_bytes: 0,
    sources,
    conversations,
    rejected
  }
}

function parseConversationIds(ids: string[]): string[] {
  requireThat(Array.isArray(ids) && ids.length > 0, 'INVALID_INPUT')
  const trimmed = ids.map(id => id.trim())
  requireThat(trimmed.every(id => uuid.safeParse(id).success), 'INVALID_INPUT')
  requireThat(new Set(trimmed).size === trimmed.length, 'INVALID_INPUT')
  return [...trimmed].sort()
}

function hasActiveScheduleForManifest(binding: Binding, manifestFile: string): boolean {
  const saved = loadSyncState(binding)
  if (!saved?.schedule) return false
  if (!saved.manifest_path) return true
  return !relative(manifestFile, saved.manifest_path)
}

function writeManifestAtomic(file: string, entries: ScopeEntry[]): string {
  const validated = scopeSchema.parse(entries)
  const payload = JSON.stringify(validated, null, 2) + '\n'
  let temp: string | undefined
  try {
    temp = stage(file, payload)
    replaceFile(temp, file)
    temp = undefined
  } finally {
    if (temp) {
      try { unlinkSync(temp) } catch { /* ignore */ }
    }
  }
  return readManifest(file).manifestDigest
}

function resolveTargetEntryIndex(
  entries: ScopeEntry[],
  target: AgySourceKind | undefined,
  allowCreateWithRoot: string | undefined
): { index: number; source: AgySourceKind; creating: boolean } {
  const matches = entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) =>
      (entry.source === 'agy_cli' || entry.source === 'agy_app') && (!target || entry.source === target)
    )

  if (matches.length === 1) {
    const match = matches[0]!
    if (allowCreateWithRoot !== undefined) {
      requireThat(!relative(match.entry.root, resolve(allowCreateWithRoot)), 'CONFLICT', 3)
    }
    return { index: match.index, source: match.entry.source as AgySourceKind, creating: false }
  }
  if (matches.length === 0 && allowCreateWithRoot !== undefined && target) {
    const resolvedRoot = resolve(allowCreateWithRoot)
    for (const entry of entries) {
      requireThat(
        relative(entry.root, resolvedRoot) !== '' &&
        !inside(entry.root, resolvedRoot) &&
        !inside(resolvedRoot, entry.root),
        'OVERLAPPING_SCOPE'
      )
    }
    return { index: entries.length, source: target, creating: true }
  }
  throw new Fault(matches.length > 1 ? 'INVALID_INPUT' : 'UNSUPPORTED_SOURCE')
}

export function approveAgyConversations(
  binding: Binding,
  manifest: string,
  ids: string[],
  options: AgyMutationOptions = {}
): AgyMutationResult {
  verifyBinding(binding)
  const target = parseTarget(options.target)
  const requestedIds = parseConversationIds(ids)
  const store = realpathSync.native(home())

  const { file, entries, manifestDigest } = readManifest(manifest)
  requireThat(!isInsideOrEqual(store, file), 'UNSAFE_SOURCE')

  const { index, source, creating } = resolveTargetEntryIndex(entries, target, options.root)
  const currentEntry = creating
    ? { source, root: resolve(options.root!), conversations: [] as NonNullable<AgyScope['conversations']> }
    : entries[index]!

  // Strictly 0-byte metadata verification of root and requested conversations.
  const scanned = scanAgyRootMetadata(source, currentEntry.root, store)
  const foundById = new Map(scanned.found.map(f => [f.conversation_id, f]))
  const rejectedById = new Map(scanned.rejected.filter(r => r.conversation_id).map(r => [r.conversation_id!, r]))

  for (const convId of requestedIds) {
    const rej = rejectedById.get(convId)
    if (rej) throw new Fault(rej.reason)
    requireThat(foundById.has(convId), 'INVALID_SELECTION')
  }

  const existingConvs = currentEntry.conversations ?? []
  const requestedSet = new Set(requestedIds)

  // Never silently strip verified_finals from unreviewed conversations or leave a legacy entry mixed.
  const unreviewedLegacy = existingConvs.some(
    c => c.verified_finals !== undefined && !requestedSet.has(c.conversation_id)
  )
  requireThat(!unreviewedLegacy, 'AGY_REAPPROVAL_REQUIRED')

  const existingById = new Map(existingConvs.map(c => [c.conversation_id, c]))
  const added: string[] = []
  const alreadyApproved: string[] = []

  const nextConvMap = new Map<string, { conversation_id: string; project_id: string; binding_id: string; root_conversation_id?: string }>()
  for (const c of existingConvs) {
    if (requestedSet.has(c.conversation_id)) continue
    nextConvMap.set(c.conversation_id, {
      conversation_id: c.conversation_id,
      project_id: c.project_id,
      binding_id: c.binding_id,
      ...(c.root_conversation_id ? { root_conversation_id: c.root_conversation_id } : {})
    })
  }

  for (const convId of requestedIds) {
    const prior = existingById.get(convId)
    if (prior) {
      requireThat(
        prior.project_id === binding.project_id && prior.binding_id === binding.binding_id,
        'PROJECT_MISMATCH'
      )
      if (prior.verified_finals === undefined) {
        alreadyApproved.push(convId)
      } else {
        added.push(convId)
      }
    } else {
      added.push(convId)
    }
    // Strict v2 entry only: never emit verified_finals.
    nextConvMap.set(convId, {
      conversation_id: convId,
      ...(prior?.root_conversation_id && {root_conversation_id:prior.root_conversation_id}),
      project_id: binding.project_id,
      binding_id: binding.binding_id
    })
  }

  const nextConversations = [...nextConvMap.values()].sort((a, b) =>
    a.conversation_id.localeCompare(b.conversation_id)
  )
  const nextEntry: ScopeEntry = {
    source,
    root: currentEntry.root,
    conversations: nextConversations
  }
  const nextEntries = creating
    ? [...entries, nextEntry]
    : entries.map((e, i) => (i === index ? nextEntry : e))

  const changed = creating || added.length > 0 || currentEntry.conversations === undefined
  const scheduleResetWarning = changed && hasActiveScheduleForManifest(binding, file)
  const digest = inputDigest('agy manifest approve v2', [
    binding.binding_id, binding.project_id, home(), file, manifestDigest, source, requestedIds, nextEntries
  ])

  if (options.apply === undefined) {
    return {
      status: 'preview',
      operation: 'approve',
      project_id: binding.project_id,
      binding_id: binding.binding_id,
      source,
      changed,
      added,
      removed: [],
      already_approved: alreadyApproved,
      conversations_after: nextConversations.length,
      read_bytes: 0,
      schedule_reset_warning: scheduleResetWarning,
      ...(scheduleResetWarning ? { schedule_reregister_instructions: SCHEDULE_GUIDANCE } : {}),
      digest
    }
  }

  requireThat(options.apply === digest, 'CONFLICT', 3)
  const recheck = readManifest(manifest)
  requireThat(recheck.manifestDigest === manifestDigest, 'SOURCE_CHANGED', 3)
  verifyBinding(binding)

  // Re-verify 0-byte metadata safety immediately before writing.
  const recheckScan = scanAgyRootMetadata(source, currentEntry.root, store)
  const recheckFound = new Set(recheckScan.found.map(f => f.conversation_id))
  for (const convId of requestedIds) {
    requireThat(recheckFound.has(convId), 'SOURCE_CHANGED', 3)
  }

  const newManifestDigest = changed ? writeManifestAtomic(file, nextEntries) : manifestDigest

  return {
    status: 'applied',
    operation: 'approve',
    project_id: binding.project_id,
    binding_id: binding.binding_id,
    source,
    changed,
    added,
    removed: [],
    already_approved: alreadyApproved,
    conversations_after: nextConversations.length,
    read_bytes: 0,
    schedule_reset_warning: scheduleResetWarning,
    ...(scheduleResetWarning ? { schedule_reregister_instructions: SCHEDULE_GUIDANCE } : {}),
    manifest_digest: newManifestDigest
  }
}

export function revokeAgyConversations(
  binding: Binding,
  manifest: string,
  ids: string[],
  options: Omit<AgyMutationOptions, 'root'> = {}
): AgyMutationResult {
  verifyBinding(binding)
  const target = parseTarget(options.target)
  const requestedIds = parseConversationIds(ids)
  const store = realpathSync.native(home())

  const { file, entries, manifestDigest } = readManifest(manifest)
  requireThat(!isInsideOrEqual(store, file), 'UNSAFE_SOURCE')

  const { index, source } = resolveTargetEntryIndex(entries, target, undefined)
  const currentEntry = entries[index]!
  const existingConvs = currentEntry.conversations ?? []
  const existingById = new Map(existingConvs.map(c => [c.conversation_id, c]))

  for (const convId of requestedIds) {
    const prior = existingById.get(convId)
    requireThat(prior, 'INVALID_SELECTION')
    requireThat(
      prior.project_id === binding.project_id && prior.binding_id === binding.binding_id,
      'PROJECT_MISMATCH'
    )
  }

  const removeSet = new Set(requestedIds)
  const nextConversations = existingConvs
    .filter(c => !removeSet.has(c.conversation_id))
    .map(c => ({
      conversation_id: c.conversation_id,
      project_id: c.project_id,
      binding_id: c.binding_id,
      ...(c.verified_finals !== undefined ? { verified_finals: c.verified_finals } : {}),
      ...(c.root_conversation_id ? { root_conversation_id: c.root_conversation_id } : {})
    }))

  const nextEntry: ScopeEntry = {
    source,
    root: currentEntry.root,
    conversations: nextConversations
  }
  const nextEntries = entries.map((e, i) => (i === index ? nextEntry : e))
  const changed = requestedIds.length > 0
  const scheduleResetWarning = changed && hasActiveScheduleForManifest(binding, file)

  const digest = inputDigest('agy manifest revoke v2', [
    binding.binding_id, binding.project_id, home(), file, manifestDigest, source, requestedIds, nextEntries
  ])

  if (options.apply === undefined) {
    return {
      status: 'preview',
      operation: 'revoke',
      project_id: binding.project_id,
      binding_id: binding.binding_id,
      source,
      changed,
      added: [],
      removed: requestedIds,
      already_approved: [],
      conversations_after: nextConversations.length,
      read_bytes: 0,
      schedule_reset_warning: scheduleResetWarning,
      ...(scheduleResetWarning ? { schedule_reregister_instructions: SCHEDULE_GUIDANCE } : {}),
      digest
    }
  }

  requireThat(options.apply === digest, 'CONFLICT', 3)
  const recheck = readManifest(manifest)
  requireThat(recheck.manifestDigest === manifestDigest, 'SOURCE_CHANGED', 3)
  verifyBinding(binding)

  const newManifestDigest = writeManifestAtomic(file, nextEntries)

  return {
    status: 'applied',
    operation: 'revoke',
    project_id: binding.project_id,
    binding_id: binding.binding_id,
    source,
    changed,
    added: [],
    removed: requestedIds,
    already_approved: [],
    conversations_after: nextConversations.length,
    read_bytes: 0,
    schedule_reset_warning: scheduleResetWarning,
    ...(scheduleResetWarning ? { schedule_reregister_instructions: SCHEDULE_GUIDANCE } : {}),
    manifest_digest: newManifestDigest
  }
}
