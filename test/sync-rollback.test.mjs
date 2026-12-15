import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { checkpoint, deleteSession } from '../dist/store/sessions.js'
import { check } from '../dist/domain/check.js'
import { pendingReviews } from '../dist/domain/knowledge.js'
import { agySource, cursor, localKey, parserContext } from '../dist/domain/session.js'
import { scopeSchema } from '../dist/adapters/sessions/discover.js'
import { conversations } from '../dist/adapters/sessions/agy-scope.js'
import { disableSync, enableSync, pauseSync, runSync, syncStatus } from '../dist/adapters/sessions/sync.js'
import { buildSyncSummary, loadSyncState, saveSyncState } from '../dist/adapters/sessions/sync-state.js'
import { alertWatermarkPath, buildHeldFingerprint, deliverAlert } from '../dist/adapters/sessions/alert-watermark.js'
import { scheduleSync } from '../dist/adapters/sessions/schedule.js'

const BASELINE_COMMIT = '0fb15ae/a891831'
const entry = resolve('dist/cli/main.js')

// Exact standalone reconstruction of the a891831 z.strictObject sync-state schema
// (src/adapters/sessions/sync-state.ts + discover.ts + agy-scope.ts + domain/session.ts + domain/records.ts)
const baselineUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const baselineKey = z.string().regex(/^[a-f0-9]{64}$/)
const baselineCount = z.number().int().nonnegative()
const baselineAgySource = z.enum(['agy_cli', 'agy_app'])
const baselineTool = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.:-]{0,79}$/)

const baselineConversations = z.array(z.strictObject({
  conversation_id: baselineUuid,
  project_id: baselineUuid,
  binding_id: baselineUuid,
  verified_finals: z.array(baselineKey).optional(),
  root_conversation_id: baselineUuid.optional()
})).refine(rows => new Set(rows.map(r => r.conversation_id)).size === rows.length)

const baselineScopeSchema = z.array(z.strictObject({
  source: z.enum(['codex', 'codex_archive', 'claude', 'qwen', 'agy_cli', 'agy_app']),
  root: z.string().min(1).refine(isAbsolute),
  conversations: baselineConversations.optional()
}).refine(e => !e.conversations || e.source === 'agy_cli' || e.source === 'agy_app')).min(1)

const baselineCursor = z.strictObject({
  format: z.enum(['jsonl', 'zstd', 'db']),
  position: baselineCount,
  fingerprint: baselineKey
})

const baselineParserContext = z.strictObject({
  version: z.literal(1),
  host: z.enum(['codex', 'claude', 'qwen']),
  session_key: baselineKey,
  parent_session_key: baselineKey.optional(),
  child: z.boolean(),
  unknown_parent: z.boolean(),
  finished: z.boolean(),
  turn: baselineCount.optional(),
  turn_ranks: z.strictObject({ user: baselineCount, assistant: baselineCount }).optional(),
  calls: z.record(baselineKey, baselineTool),
  seen: z.record(baselineKey, baselineKey).optional(),
  seen_complete: z.boolean()
})

const baselineSyncSourceStatus = z.strictObject({
  enabled: z.boolean(),
  blocked_reason: z.string().optional(),
  files: z.number().int().nonnegative(),
  synced_sessions: z.number().int().nonnegative(),
  held_files: z.number().int().nonnegative(),
  partial_sessions: z.number().int().nonnegative(),
  last_success_at: z.string().optional(),
  last_error: z.string().optional()
})

const baselineTrackedFile = z.strictObject({
  file_key: baselineKey,
  host: z.enum(['codex', 'claude', 'qwen', 'agy']),
  source: z.string(),
  mark: z.string(),
  file_id_hash: baselineKey.optional(),
  session_key: baselineKey.optional(),
  status: z.enum(['synced', 'partial', 'held', 'excluded', 'blocked']),
  reason: z.string().optional(),
  cursor: baselineCursor.optional(),
  next: z.number().int().nonnegative().optional(),
  parser: baselineParserContext.optional(),
  last_synced_at: z.string().optional()
})

const baselineSyncStateSchema = z.strictObject({
  schema_version: z.literal(1),
  project_id: baselineUuid,
  binding_id: baselineUuid,
  status: z.enum(['active', 'paused', 'disabled']),
  updated_at: z.string(),
  manifest_path: z.string().optional(),
  manifest_digest: baselineKey.optional(),
  scope_digest: baselineKey.optional(),
  agy_support: z.partialRecord(baselineAgySource, baselineKey).optional(),
  entries: z.array(baselineScopeSchema.element),
  last_run_at: z.string().optional(),
  last_success_at: z.string().optional(),
  schedule: z.strictObject({
    target: baselineKey,
    registered_at: z.string(),
    last_invocation_at: z.string().optional()
  }).optional(),
  collection: z.strictObject({
    status: z.enum(['complete', 'partial', 'held', 'blocked']),
    added_events: baselineCount,
    held: baselineCount,
    partial: baselineCount,
    trigger: z.enum(['start', 'manual', 'scheduled'])
  }).optional(),
  derivation: z.strictObject({
    status: z.enum(['pending', 'complete', 'failed', 'conflict']),
    failed: baselineCount,
    recovered: baselineCount,
    conflicts: baselineCount,
    proposed: baselineCount.optional(),
    held: baselineCount.optional(),
    reasons: z.array(z.string()),
    last_success_at: z.string().optional()
  }).optional(),
  sources: z.record(z.string(), baselineSyncSourceStatus),
  files: z.record(baselineKey, baselineTrackedFile)
})

function extractSchemaSection(sourceText) {
  const normalized = sourceText.replace(/\r\n/g, '\n')
  const start = normalized.indexOf('const syncSourceStatus=')
  const end = normalized.indexOf('export type SyncState=')
  assert.ok(start >= 0 && end > start, 'unable to locate syncStateSchema section')
  return normalized.slice(start, end)
}

// Pin the LF-normalized a891831 bytes so release archives need no Git history.
function makeCodexLine(type, payload, timestamp) {
  return JSON.stringify({ timestamp, type, payload })
}

function writeCodexSession(filePath, cwd, sessionId, turns, baseIso = '2026-12-15T01:00:00.000Z') {
  const baseMs = Date.parse(baseIso)
  const lines = [
    makeCodexLine('session_meta', { id: sessionId, cwd, runtime_workspace_roots: [cwd] }, new Date(baseMs).toISOString())
  ]
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]
    const ts = new Date(baseMs + (i + 1) * 1000).toISOString()
    const itemType = turn.role === 'user' ? 'UserMessage' : 'AgentMessage'
    lines.push(makeCodexLine('event_msg', {
      type: 'item_completed',
      item: {
        type: itemType,
        id: turn.id ?? `${sessionId}-msg-${i}`,
        content: [{ type: turn.role === 'user' ? 'text' : 'Text', text: turn.text }]
      }
    }, ts))
  }
  lines.push(makeCodexLine('event_msg', { type: 'task_complete' }, new Date(baseMs + (turns.length + 1) * 1000).toISOString()))
  writeFileSync(filePath, lines.join('\n') + '\n')
}

function createFixture(t, prefix = 'moonmem-rollback-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const oldHome = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  t.after(() => {
    if (oldHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = oldHome
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = join(dir, 'repo')
  const logs = join(dir, 'logs')
  mkdirSync(root, { recursive: true })
  mkdirSync(logs, { recursive: true })
  const binding = bind(root)
  const data = join(home, 'projects', binding.project_id)
  const dbPath = join(data, 'index.sqlite')
  const statePath = join(data, 'collection', 'sync-state.json')
  const manifest = join(dir, 'scope.json')
  writeFileSync(manifest, JSON.stringify([{ source: 'codex', root: logs }]))

  const env = { ...process.env, MOONSHOT_MEMORY_HOME: home }
  delete env.MOONSHOT_MEMORY_BINDING

  const approveScope = () => {
    const plan = enableSync(binding, manifest)
    enableSync(binding, manifest, plan.digest)
  }
  const registerSchedule = () => {
    const plan = scheduleSync(binding, 'schedule')
    scheduleSync(binding, 'schedule', plan.digest, () => {})
  }
  const readDiskState = () => {
    assert.ok(existsSync(statePath), `sync-state.json missing at ${statePath}`)
    return JSON.parse(readFileSync(statePath, 'utf8'))
  }
  const assertBaselineParses = label => {
    const raw = readDiskState()
    const parsed = baselineSyncStateSchema.parse(raw)
    assert.deepEqual(parsed, raw, `${label}: baseline strictObject parse must preserve exact shape`)
    return parsed
  }

  return {
    dir, home, root, logs, binding, data, dbPath, statePath, manifest, env,
    approveScope, registerSchedule, readDiskState, assertBaselineParses
  }
}

function seedTwoSessions(f) {
  const ev1 = check(f.binding, 'T-roll-1', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'roll-check-1').evidence_id
  const ev2 = check(f.binding, 'T-roll-2', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'roll-check-2').evidence_id

  writeCodexSession(join(f.logs, 'roll-alpha.jsonl'), f.root, 'roll-alpha', [
    {
      role: 'user',
      id: 'ra-u0',
      text: `task_id=T-roll-1 근거 ${ev1}. 앞으로 sync-state 스키마에 새 영속 필드를 추가하지 않기로 결정한다. ${'설명 '.repeat(12)}`
    },
    {
      role: 'assistant',
      id: 'ra-a0',
      text: '변경: sync-state 스키마 무변경 원칙을 반영했습니다.'
    }
  ], '2026-12-15T02:00:00.000Z')

  writeCodexSession(join(f.logs, 'roll-beta.jsonl'), f.root, 'roll-beta', [
    {
      role: 'user',
      id: 'rb-u0',
      text: `task_id=T-roll-2 근거 ${ev2}. 항상 롤백 시 기존 strictObject 스키마 호환성을 유지하기로 결정한다.`
    },
    {
      role: 'assistant',
      id: 'rb-a0',
      text: '변경: 롤백 호환성 검사를 반영했습니다.'
    }
  ], '2026-12-15T02:10:00.000Z')

  return {
    ev1,
    ev2,
    sk1: localKey(f.binding.project_id, 'codex', 'roll-alpha'),
    sk2: localKey(f.binding.project_id, 'codex', 'roll-beta')
  }
}

test('syncStateSchema and nested persisted schemas remain structurally invariant compared to 0fb15ae/a891831', () => {
  const sha256 = text => createHash('sha256').update(text).digest('hex')
  const currentSyncStateSrc = readFileSync(resolve('src/adapters/sessions/sync-state.ts'), 'utf8')
  assert.equal(
    sha256(extractSchemaSection(currentSyncStateSrc)),
    '58fb8e0667f685919479b04d40a1b9b2d6b76df6290924ce821917094fe2724d',
    'syncSourceStatus, trackedFile, and syncStateSchema must be byte-for-byte identical to 0fb15ae/a891831'
  )

  // Structural invariance checks for nested persisted schemas (without whole-file hash pinning of discover.ts / agy-scope.ts)
  assert.deepEqual(agySource.options, baselineAgySource.options)
  assert.deepEqual(Object.keys(cursor.shape).sort(), Object.keys(baselineCursor.shape).sort())
  assert.deepEqual(Object.keys(parserContext.shape).sort(), Object.keys(baselineParserContext.shape).sort())
  assert.deepEqual(Object.keys(scopeSchema.element.shape).sort(), Object.keys(baselineScopeSchema.element.shape).sort())
  assert.deepEqual(Object.keys(conversations.element.shape).sort(), Object.keys(baselineConversations.element.shape).sort())

  // Prove live nested strictObject schemas reject extra persisted fields
  const sampleId = '00000000-0000-4000-8000-000000000001'
  assert.ok(scopeSchema.parse([{ source: 'codex', root: resolve('.') }]))
  assert.throws(() => scopeSchema.parse([{ source: 'codex', root: resolve('.'), extra_flag: true }]))
  assert.ok(conversations.parse([{ conversation_id: sampleId, project_id: sampleId, binding_id: sampleId }]))
  assert.throws(() => conversations.parse([{ conversation_id: sampleId, project_id: sampleId, binding_id: sampleId, extra: 1 }]))
  assert.throws(() => cursor.parse({ format: 'jsonl', position: 10, fingerprint: 'a'.repeat(64), extra: true }))

  // Prove the baseline z.strictObject schema actually rejects any extra persisted key at top-level or nested objects
  const minimalValid = {
    schema_version: 1,
    project_id: '00000000-0000-4000-8000-000000000001',
    binding_id: '00000000-0000-4000-8000-000000000002',
    status: 'active',
    updated_at: '2026-12-15T00:00:00.000Z',
    entries: [{ source: 'codex', root: resolve('.') }],
    collection: { status: 'complete', added_events: 1, held: 0, partial: 0, trigger: 'scheduled' },
    derivation: { status: 'pending', failed: 0, recovered: 0, conflicts: 0, reasons: ['CONTENTION_YIELD'] },
    sources: {
      codex_jsonl: { enabled: true, files: 1, synced_sessions: 1, held_files: 0, partial_sessions: 0 }
    },
    files: {}
  }
  assert.ok(baselineSyncStateSchema.parse(minimalValid))

  assert.throws(() => baselineSyncStateSchema.parse({ ...minimalValid, last_alert_at: '2026-12-15T00:00:00.000Z' }))
  assert.throws(() => baselineSyncStateSchema.parse({ ...minimalValid, alert_watermark: {} }))
  assert.throws(() => baselineSyncStateSchema.parse({
    ...minimalValid,
    derivation: { ...minimalValid.derivation, recent_proposed: null }
  }))
  assert.throws(() => baselineSyncStateSchema.parse({
    ...minimalValid,
    collection: { ...minimalValid.collection, yield_ms: 100 }
  }))
  assert.throws(() => baselineSyncStateSchema.parse({
    ...minimalValid,
    sources: { codex_jsonl: { ...minimalValid.sources.codex_jsonl, extra_metric: 1 } }
  }))
  assert.throws(() => baselineSyncStateSchema.parse({
    ...minimalValid,
    files: {
      ['a'.repeat(64)]: {
        file_key: 'a'.repeat(64),
        host: 'codex',
        source: 'codex_jsonl',
        mark: 'm1',
        status: 'held',
        reason: 'CWD_DELETED_UNKNOWN',
        quarantined: true
      }
    }
  }))
  assert.ok(BASELINE_COMMIT.includes('0fb15ae'))
})

test('sync-state.json parses 100% cleanly under a891831 strictObject across normal sync, yield, recovery, and status reads', async t => {
  const f = createFixture(t, 'moonmem-rollback-flow-')
  const { sk1, sk2 } = seedTwoSessions(f)

  // 1. Initial enable + schedule registration
  f.approveScope()
  f.assertBaselineParses('after enableSync')
  f.registerSchedule()
  f.assertBaselineParses('after scheduleSync')

  // 2. Scheduled contention yield during collection (before 2nd session commit)
  let locker
  let sessionCommits = 0
  try {
    const yieldCollection = await runSync(f.binding, {}, 'scheduled', {
      onStage(stage) {
        if (stage === 'before_session_commit') {
          sessionCommits++
          if (sessionCommits === 2) {
            locker = new DatabaseSync(f.dbPath)
            locker.exec('BEGIN IMMEDIATE')
          }
        }
      }
    })
    assert.equal(yieldCollection.status, 'partial')
    assert.equal(yieldCollection.reason, 'CONTENTION_YIELD')
  } finally {
    if (locker) {
      try { locker.exec('ROLLBACK') } catch {}
      locker.close()
      locker = undefined
    }
  }

  const afterCollectionYield = f.assertBaselineParses('after scheduled collection contention yield')
  // Lock remained held during finalizeYield(busyTimeoutMs: 0), so previous active state stays intact and valid
  assert.equal(afterCollectionYield.status, 'active')
  assert.equal(checkpoint(f.binding, sk1)?.count, 2)
  assert.equal(checkpoint(f.binding, sk2), undefined)

  // 3. Scheduled contention yield during derivation (before proposal commit)
  // Collection state is persisted with derivation.status === 'pending' and proposed absent before derivation runs
  let derivFired = false
  try {
    const yieldDerivation = await runSync(f.binding, {}, 'scheduled', {
      onStage(stage) {
        if (stage === 'before_proposal_commit' && !derivFired) {
          derivFired = true
          locker = new DatabaseSync(f.dbPath)
          locker.exec('BEGIN IMMEDIATE')
        }
      }
    })
    assert.equal(yieldDerivation.status, 'partial')
    assert.equal(yieldDerivation.reason, 'CONTENTION_YIELD')
  } finally {
    if (locker) {
      try { locker.exec('ROLLBACK') } catch {}
      locker.close()
      locker = undefined
    }
  }

  const afterDerivationYield = f.assertBaselineParses('after scheduled derivation contention yield')
  assert.equal(afterDerivationYield.collection?.trigger, 'scheduled')
  assert.equal(afterDerivationYield.derivation?.status, 'pending')
  assert.equal(afterDerivationYield.derivation?.proposed, undefined)

  // Verify recent_proposed is null (never 0) when derivation is pending and proposed is absent
  const yieldSummary = buildSyncSummary(syncStatus(f.binding), 'ready', 0)
  assert.equal(yieldSummary.recent_proposed, null)
  assert.equal(yieldSummary.kind, 'failed')

  // 4. Post-yield scheduled recovery
  const recovered = await runSync(f.binding, {}, 'scheduled')
  assert.equal(recovered.status, 'synced')
  assert.equal(recovered.boundaries.proposal_ids.length, 2)
  assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)

  const afterRecovery = f.assertBaselineParses('after post-yield scheduled recovery')
  assert.equal(afterRecovery.collection?.status, 'complete')
  assert.equal(afterRecovery.derivation?.status, 'complete')
  assert.equal(afterRecovery.derivation?.proposed, 2)

  const recoveredSummary = buildSyncSummary(syncStatus(f.binding), 'ready', 2)
  assert.equal(recoveredSummary.kind, 'pending_reviews')
  assert.equal(recoveredSummary.pending_reviews, 2)
  assert.equal(recoveredSummary.recent_proposed, 2)

  // 5. Pure read-only status/summary commands must not mutate sync-state.json
  const beforeReadBytes = readFileSync(f.statePath, 'utf8')
  const beforeReadStat = statSync(f.statePath)
  for (const args of [
    ['status'],
    ['status', '--summary'],
    ['status', '--summary', '--quiet'],
    ['session', 'sync', 'status'],
    ['session', 'sync', 'status', '--summary'],
    ['session', 'sync', 'status', '--summary', '--quiet']
  ]) {
    const res = spawnSync(process.execPath, [entry, ...args], {
      cwd: f.root,
      env: f.env,
      encoding: 'utf8',
      timeout: 10000
    })
    assert.equal(res.status, 0, `args=${args.join(' ')}\nstderr=${res.stderr}`)
  }
  assert.equal(readFileSync(f.statePath, 'utf8'), beforeReadBytes)
  assert.equal(statSync(f.statePath).mtimeMs, beforeReadStat.mtimeMs)
  f.assertBaselineParses('after read-only status commands')

  // 6. Manual sync, pause, disable, re-enable all preserve baseline strictObject compatibility
  const manualRun = await runSync(f.binding, {}, 'manual')
  assert.equal(manualRun.status, 'synced')
  f.assertBaselineParses('after manual runSync')

  pauseSync(f.binding)
  const pausedState = f.assertBaselineParses('after pauseSync')
  assert.equal(pausedState.status, 'paused')

  disableSync(f.binding)
  const disabledState = f.assertBaselineParses('after disableSync')
  assert.equal(disabledState.status, 'disabled')

  f.approveScope()
  const reenabledState = f.assertBaselineParses('after re-enableSync')
  assert.equal(reenabledState.status, 'active')
})

test('derivation.proposed absent and derivation.status pending parse cleanly and yield recent_proposed: null', t => {
  const f = createFixture(t, 'moonmem-rollback-absent-')
  f.approveScope()

  // Simulate a baseline state where derivation.status === 'complete' but optional proposed field is absent
  const cur = loadSyncState(f.binding)
  assert.ok(cur)
  const withoutProposed = {
    ...cur,
    updated_at: '2026-12-15T03:00:00.000Z',
    last_run_at: '2026-12-15T03:00:00.000Z',
    last_success_at: '2026-12-15T03:00:00.000Z',
    collection: { status: 'complete', added_events: 0, held: 0, partial: 0, trigger: 'manual' },
    derivation: { status: 'complete', failed: 0, recovered: 1, conflicts: 0, reasons: [], last_success_at: '2026-12-15T03:00:00.000Z' }
  }
  saveSyncState(f.binding, withoutProposed, cur)
  const parsedComplete = f.assertBaselineParses('derivation complete without proposed')
  assert.equal(parsedComplete.derivation?.proposed, undefined)

  const completeSummary = buildSyncSummary(syncStatus(f.binding), 'ready', 1)
  assert.equal(completeSummary.recent_proposed, null)
  assert.equal(completeSummary.pending_reviews, 1)
  assert.doesNotMatch(completeSummary.status_line, /최근 신규/)

  // Even if derivation.proposed is a number while derivation.status === 'pending', recent_proposed must be null
  const pendingWithProposed = {
    ...parsedComplete,
    updated_at: '2026-12-15T03:05:00.000Z',
    derivation: { status: 'pending', failed: 0, recovered: 0, conflicts: 0, proposed: 3, reasons: ['CONTENTION_YIELD'] }
  }
  saveSyncState(f.binding, pendingWithProposed, parsedComplete)
  f.assertBaselineParses('derivation pending with proposed present')

  const pendingSummary = buildSyncSummary(syncStatus(f.binding), 'ready', 1)
  assert.equal(pendingSummary.recent_proposed, null)

  // Also validate exact finalizeYield partial/CONTENTION_YIELD persisted state shape against a891831 strictObject
  const latest = loadSyncState(f.binding)
  assert.ok(latest)
  const yieldedShape = {
    ...latest,
    updated_at: '2026-12-15T03:10:00.000Z',
    collection: { status: 'partial', added_events: 2, held: 0, partial: 1, trigger: 'scheduled' },
    derivation: { status: 'pending', failed: 0, recovered: 0, conflicts: 0, reasons: ['CONTENTION_YIELD'] },
    sources: {
      ...latest.sources,
      codex_jsonl: { ...latest.sources.codex_jsonl, files: 2, synced_sessions: 1, partial_sessions: 1, last_error: 'CONTENTION_YIELD' }
    }
  }
  saveSyncState(f.binding, yieldedShape, latest)
  const parsedYielded = f.assertBaselineParses('persisted partial/CONTENTION_YIELD state')
  assert.equal(parsedYielded.collection?.status, 'partial')
  assert.deepEqual(parsedYielded.derivation?.reasons, ['CONTENTION_YIELD'])
  assert.equal(buildSyncSummary(syncStatus(f.binding), 'ready', 0).recent_proposed, null)
})

test('bidirectional 0fb15ae compatibility: new reads legacy sync-state, resyncs, and preserves approval/exclusion policies with separate alert-watermark.json', async t => {
  const f = createFixture(t, 'moonmem-rollback-bidir-')
  const { sk1, sk2 } = seedTwoSessions(f)

  // Add a deleted-cwd session so Wave 2 emits CWD_DELETED_UNKNOWN alongside synced/excluded files
  const missingCwd = join(f.dir, 'deleted-old-cwd')
  writeCodexSession(join(f.logs, 'roll-deleted.jsonl'), missingCwd, 'roll-deleted', [
    { role: 'user', id: 'rd-u0', text: 'deleted cwd session' },
    { role: 'assistant', id: 'rd-a0', text: 'reply' }
  ], '2026-12-15T02:20:00.000Z')

  // 1. Approve scope, run initial sync, then exclude sk2 via deleteSession
  f.approveScope()
  const initialRun = await runSync(f.binding, {}, 'manual')
  assert.equal(initialRun.status, 'synced')
  assert.equal(initialRun.stored_sessions, 2)
  assert.equal(initialRun.held, 1)

  const delPreview = deleteSession(f.binding, sk2)
  deleteSession(f.binding, sk2, delPreview.digest)

  // Re-run so sync-state records sk2 as excluded:EXCLUDED and roll-deleted as held:CWD_DELETED_UNKNOWN
  const afterExclude = await runSync(f.binding, {}, 'manual')
  assert.equal(afterExclude.excluded, 1)
  assert.equal(afterExclude.held, 1)

  // Record an alert watermark in collection/alert-watermark.json and verify it stays strictly separate from sync-state.json
  const report = syncStatus(f.binding)
  const summary = buildSyncSummary(report, 'ready', 2)
  const heldFp = buildHeldFingerprint(f.binding, loadSyncState(f.binding), ['cand-1', 'cand-2'], report)
  const delivered = await deliverAlert(f.binding, summary, heldFp, () => true)
  assert.equal(delivered.delivered, true)
  assert.ok(existsSync(alertWatermarkPath(f.binding.project_id)), 'alert-watermark.json must live in collection/')

  // 0fb15ae strictObject schema MUST parse the new Wave 2 sync-state.json (including new reason strings)
  const newDisk = f.assertBaselineParses('Wave 2 sync-state with CWD_DELETED_UNKNOWN, EXCLUDED, and separate watermark')
  const reasons = Object.values(newDisk.files).map(tf => tf.reason).filter(Boolean)
  assert.ok(reasons.includes('EXCLUDED'))
  assert.ok(reasons.includes('CWD_DELETED_UNKNOWN'))

  // 2. Simulate rollback/upgrade from a legacy 0fb15ae sync-state.json (no derivation.proposed, legacy PROJECT_UNKNOWN reason, stale file entries)
  const legacyState = baselineSyncStateSchema.parse({
    schema_version: 1,
    project_id: newDisk.project_id,
    binding_id: newDisk.binding_id,
    status: 'active',
    updated_at: '2026-12-14T00:00:00.000Z',
    manifest_path: newDisk.manifest_path,
    manifest_digest: newDisk.manifest_digest,
    scope_digest: newDisk.scope_digest,
    agy_support: {},
    entries: newDisk.entries,
    last_run_at: '2026-12-14T00:00:00.000Z',
    collection: { status: 'held', added_events: 2, held: 1, partial: 0, trigger: 'manual' },
    derivation: { status: 'complete', failed: 0, recovered: 1, conflicts: 0, reasons: [] },
    sources: newDisk.sources,
    files: Object.fromEntries(
      Object.entries(newDisk.files).map(([fk, tf]) => [
        fk,
        tf.reason === 'CWD_DELETED_UNKNOWN'
          ? { file_key: tf.file_key, host: tf.host, source: tf.source, mark: tf.mark, status: 'held', reason: 'PROJECT_UNKNOWN' }
          : tf
      ])
    )
  })
  writeFileSync(f.statePath, JSON.stringify(legacyState) + '\n')

  // New code reads legacy 0fb15ae sync-state.json cleanly and resyncs without losing exclusion policy
  const loadedLegacy = loadSyncState(f.binding)
  assert.ok(loadedLegacy)
  assert.equal(loadedLegacy.derivation?.proposed, undefined)
  assert.equal(syncStatus(f.binding).state, 'active')
  assert.equal(buildSyncSummary(syncStatus(f.binding), 'ready', 1).recent_proposed, null)

  const resynced = await runSync(f.binding, {}, 'manual')
  assert.equal(resynced.status, 'synced')
  assert.equal(resynced.excluded, 1, 'excluded session policy must be preserved after legacy resync')
  assert.equal(resynced.held, 1)
  assert.equal(checkpoint(f.binding, sk1)?.count, 2)
  assert.equal(checkpoint(f.binding, sk2)?.excluded, true)

  const afterResync = f.assertBaselineParses('after resyncing legacy 0fb15ae sync-state.json')
  assert.ok(Object.values(afterResync.files).some(tf => tf.status === 'excluded' && tf.reason === 'EXCLUDED'))
  assert.ok(Object.values(afterResync.files).some(tf => tf.status === 'held' && tf.reason === 'CWD_DELETED_UNKNOWN'))

  // 3. Approval & exclusion policy preservation: pause blocks run, scope change requires re-approval, legacy AGY v1 stays blocked
  pauseSync(f.binding)
  await assert.rejects(() => runSync(f.binding, {}, 'manual'), err => err?.code === 'SYNC_PAUSED')
  f.assertBaselineParses('after pause policy check')

  // Re-enable then mutate manifest -> must require re-approval (SCOPE_CHANGED)
  f.approveScope()
  const extraDir = join(f.dir, 'extra-logs')
  mkdirSync(extraDir, { recursive: true })
  writeFileSync(f.manifest, JSON.stringify([
    { source: 'codex', root: f.logs },
    { source: 'codex', root: extraDir }
  ]))
  assert.equal(syncStatus(f.binding).approval, 'reapproval_required')
  await assert.rejects(() => runSync(f.binding, {}, 'manual'), err => err?.code === 'SCOPE_CHANGED')

  // Legacy AGY v1 verified_finals manifest must remain blocked as AGY_REAPPROVAL_REQUIRED
  const agyBrain = join(f.dir, 'antigravity-cli', 'brain')
  mkdirSync(agyBrain, { recursive: true })
  const legacyAgyManifest = join(f.dir, 'legacy-agy-scope.json')
  writeFileSync(legacyAgyManifest, JSON.stringify([{
    source: 'agy_cli',
    root: agyBrain,
    conversations: [{
      conversation_id: '00000000-0000-4000-8000-000000000099',
      project_id: f.binding.project_id,
      binding_id: f.binding.binding_id,
      verified_finals: ['a'.repeat(64)]
    }]
  }]))
  const legacyAgyPlan = enableSync(f.binding, legacyAgyManifest)
  assert.equal(legacyAgyPlan.blocked.agy_cli, 'AGY_REAPPROVAL_REQUIRED')
})
