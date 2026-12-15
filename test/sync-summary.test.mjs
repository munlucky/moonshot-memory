import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { base } from '../dist/domain/records.js'
import { bind } from '../dist/store/bindings.js'
import { encode, withProject, withReadOnlyProject } from '../dist/store/project.js'
import { withReadOnlyProject as withReadOnlyFromRecallIndex } from '../dist/store/recall-index.js'
import { buildSyncSummary, enableSync, pauseSync, syncStatus } from '../dist/adapters/sessions/sync-state.js'
import { storeSession } from '../dist/store/sessions.js'
import { propose } from '../dist/domain/knowledge.js'
import { check } from '../dist/domain/check.js'

const entry = resolve('dist/cli/main.js')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'moonmem-sync-summary-'))
  const oldHome = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  t.after(() => {
    if (oldHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = oldHome
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = join(dir, 'repo')
  mkdirSync(root, { recursive: true })
  const binding = bind(root)
  const data = join(home, 'projects', binding.project_id)
  const dbPath = join(data, 'index.sqlite')
  const env = { ...process.env, MOONSHOT_MEMORY_HOME: home }
  delete env.MOONSHOT_MEMORY_BINDING

  const cliRaw = (args, exit = 0) => {
    const res = spawnSync(process.execPath, [entry, ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 10000
    })
    assert.equal(res.status, exit, `args=${args.join(' ')}\nstdout=${res.stdout}\nstderr=${res.stderr}`)
    return res
  }
  const cliJson = (args, exit = 0) => JSON.parse(cliRaw(args, exit).stdout)
  return { dir, home, root, binding, data, dbPath, env, cliRaw, cliJson }
}

function makeManifest(dir) {
  const logs = join(dir, 'logs')
  mkdirSync(logs, { recursive: true })
  const manifest = join(dir, 'scope.json')
  writeFileSync(manifest, JSON.stringify([{ source: 'codex', root: logs }]))
  return { logs, manifest }
}

function stateFilePath(data) {
  return join(data, 'collection', 'sync-state.json')
}

test('4 index states: empty, ready, stale, recovery_required (never reports 0 when sources exist without sqlite)', t => {
  const f = setup(t)
  assert.equal(withReadOnlyProject, withReadOnlyFromRecallIndex)

  // 1. empty: no source files, no index.sqlite -> must not create project dir or sqlite
  assert.equal(existsSync(f.data), false)
  const emptyStatus = f.cliJson(['status'])
  assert.equal(emptyStatus.index_state, 'empty')
  assert.equal(emptyStatus.pending, 0)
  assert.equal(emptyStatus.sessions, 0)
  assert.equal(emptyStatus.checks, 0)
  assert.equal(existsSync(f.data), false)
  assert.equal(existsSync(f.dbPath), false)

  const emptySummary = f.cliJson(['status', '--summary', '--json'])
  assert.equal(emptySummary.index_state, 'empty')
  assert.equal(emptySummary.kind, 'disabled')
  assert.equal(emptySummary.pending_reviews, 0)
  assert.equal(emptySummary.alert_line, null)
  assert.equal(f.cliRaw(['status', '--summary', '--quiet']).stdout, '')
  assert.equal(f.cliRaw(['session', 'sync', 'status', '--summary', '--quiet']).stdout, '')
  assert.equal(existsSync(f.data), false)

  // 2. ready: create a real check + pending proposal via withProject
  const { evidence_id } = check(f.binding, 'T1', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'ok')
  withProject(f.binding, p => {
    propose(p, {
      request_id: 'req-1',
      task_id: 'T1',
      kind: 'decision',
      basis: 'user_statement',
      claim: '항상 순수 읽기 상태를 유지한다',
      evidence_ids: [evidence_id]
    })
  })
  const readyStatus = f.cliJson(['status'])
  assert.equal(readyStatus.index_state, 'ready')
  assert.equal(readyStatus.pending, 1)
  assert.equal(readyStatus.checks, 1)

  const readySummary = f.cliJson(['status', '--summary', '--json'])
  assert.equal(readySummary.index_state, 'ready')
  assert.equal(readySummary.pending_reviews, 1)
  assert.match(readySummary.status_line, /검토 대기 1건/)

  // 3. stale: add an unindexed file directly to notes/ (changedFolders detected without write lock)
  const extra = {
    ...base(f.binding.project_id, 'T1', '외부 추가 노트'),
    kind: 'note',
    request_id: 'ext-1',
    input_digest: '0'.repeat(64),
    category: 'decision',
    basis: 'user_statement',
    claim: '외부 추가 노트',
    refs: []
  }
  const extraPath = join(f.data, 'notes', extra.id + '.json')
  const beforeDbStat = statSync(f.dbPath)
  writeFileSync(extraPath, encode(extra))

  const staleStatus = f.cliJson(['status'])
  assert.equal(staleStatus.index_state, 'stale')
  assert.equal(staleStatus.pending, null)
  assert.equal(staleStatus.checks, null)

  const staleSummary = f.cliJson(['status', '--summary', '--json'])
  assert.equal(staleSummary.index_state, 'stale')
  assert.equal(staleSummary.kind, 'index_stale')
  assert.equal(staleSummary.pending_reviews, null)
  assert.equal(staleSummary.status_line, '메모리 · 상태 확인 필요')
  assert.equal(staleSummary.alert_line, '메모리 · 상태 확인 필요')
  assert.equal(f.cliRaw(['status', '--summary']).stdout.trim(), '메모리 · 상태 확인 필요')
  assert.equal(f.cliRaw(['status', '--summary', '--quiet']).stdout.trim(), '메모리 · 상태 확인 필요')
  assert.equal(f.cliRaw(['session', 'sync', 'status', '--summary', '--quiet']).stdout.trim(), '메모리 · 상태 확인 필요')

  // SQLite must remain completely untouched
  const afterStaleDbStat = statSync(f.dbPath)
  assert.equal(afterStaleDbStat.mtimeMs, beforeDbStat.mtimeMs)
  assert.equal(afterStaleDbStat.size, beforeDbStat.size)

  rmSync(extraPath)
  f.cliJson(['reindex'])
  assert.equal(f.cliJson(['status']).index_state, 'ready')

  // 3b. stale via search/docs mismatch
  const damaged = new DatabaseSync(f.dbPath)
  try {
    damaged.exec('DELETE FROM search')
  } finally {
    damaged.close()
  }
  assert.equal(f.cliJson(['status']).index_state, 'stale')
  assert.equal(f.cliJson(['status', '--summary', '--json']).kind, 'index_stale')
  f.cliJson(['reindex'])
  assert.equal(f.cliJson(['status']).index_state, 'ready')

  // 3c. stale via in-place content tamper with preserved mtime/size (verifySource drift)
  const evFile = join(f.data, 'evidence', evidence_id + '.json')
  const origEv = readFileSync(evFile, 'utf8')
  const when = new Date('2025-05-01T00:00:00Z')
  utimesSync(evFile, when, when)
  f.cliJson(['reindex'])
  const tamperedEv = origEv.replace('"ok"', '"no"')
  assert.equal(Buffer.byteLength(tamperedEv), Buffer.byteLength(origEv))
  writeFileSync(evFile, tamperedEv)
  utimesSync(evFile, when, when)
  assert.equal(f.cliJson(['status']).index_state, 'stale')
  writeFileSync(evFile, origEv)
  f.cliJson(['reindex'])
  assert.equal(f.cliJson(['status']).index_state, 'ready')

  // 4. recovery_required: sources exist, index.sqlite deleted -> NEVER reports 0!
  rmSync(f.dbPath)
  assert.equal(existsSync(f.dbPath), false)

  const recStatus = f.cliJson(['status'])
  assert.equal(recStatus.index_state, 'recovery_required')
  assert.equal(recStatus.pending, null)
  assert.notEqual(recStatus.pending, 0)
  assert.equal(existsSync(f.dbPath), false)

  const recSummary = f.cliJson(['status', '--summary', '--json'])
  assert.equal(recSummary.index_state, 'recovery_required')
  assert.equal(recSummary.kind, 'recovery_required')
  assert.equal(recSummary.pending_reviews, null)
  assert.equal(recSummary.status_line, '메모리 · 색인 복구 필요 · moonmem reindex 실행')
  assert.equal(recSummary.alert_line, '메모리 · 색인 복구 필요 · moonmem reindex 실행')
  assert.equal(f.cliRaw(['status', '--summary']).stdout.trim(), '메모리 · 색인 복구 필요 · moonmem reindex 실행')
  assert.equal(f.cliRaw(['session', 'sync', 'status', '--summary', '--quiet']).stdout.trim(), '메모리 · 색인 복구 필요 · moonmem reindex 실행')
  assert.equal(existsSync(f.dbPath), false)

  // 4b. recovery_required when index.sqlite is corrupt
  writeFileSync(f.dbPath, 'NOT A SQLITE DATABASE')
  assert.equal(f.cliJson(['status']).index_state, 'recovery_required')
  assert.equal(f.cliJson(['status', '--summary', '--json']).kind, 'recovery_required')

  // Recover via explicit reindex
  rmSync(f.dbPath)
  f.cliJson(['reindex'])
  const recovered = f.cliJson(['status'])
  assert.equal(recovered.index_state, 'ready')
  assert.equal(recovered.pending, 1)
})

test('recovery_required also triggers when only session sources exist and index.sqlite is deleted', t => {
  const f = setup(t)
  storeSession(f.binding, {
    project_id: f.binding.project_id,
    session_id: 'sess-only-1',
    host: 'codex',
    start: 0,
    cursor: { format: 'jsonl', position: 64, fingerprint: 'a'.repeat(64) },
    events: [{
      project_id: f.binding.project_id,
      role: 'user',
      observed_at: '2026-12-15T01:00:00Z',
      visibility: 'public',
      body: '세션만 존재하는 프로젝트 테스트'
    }]
  })
  assert.equal(f.cliJson(['status']).index_state, 'ready')
  assert.equal(f.cliJson(['status']).sessions, 1)

  rmSync(f.dbPath)
  const rec = f.cliJson(['status', '--summary', '--json'])
  assert.equal(rec.index_state, 'recovery_required')
  assert.equal(rec.kind, 'recovery_required')
  assert.equal(rec.pending_reviews, null)
  assert.equal(existsSync(f.dbPath), false)
})

test('all 10 SyncSummaryKind variants, status_line/alert_line separation, and recent_proposed null handling', t => {
  const f = setup(t)
  const { manifest } = makeManifest(f.dir)

  // 1. disabled
  const disabledSync = syncStatus(f.binding)
  const sDisabled = buildSyncSummary(disabledSync, 'empty', 0)
  assert.equal(sDisabled.kind, 'disabled')
  assert.equal(sDisabled.alert_line, null)
  assert.equal(sDisabled.recent_proposed, null)
  assert.ok(sDisabled.status_line.length > 0 && !sDisabled.status_line.includes('\n'))

  // Enable sync -> not_run (even though source_dirs does not yet exist, index_state is ready!)
  const plan = enableSync(f.binding, manifest)
  enableSync(f.binding, manifest, plan.digest)
  const notRunCli = f.cliJson(['session', 'sync', 'status', '--summary', '--json'])
  assert.equal(notRunCli.index_state, 'ready')
  assert.equal(notRunCli.kind, 'not_run')
  assert.equal(notRunCli.alert_line, null)
  assert.equal(notRunCli.recent_proposed, null)
  assert.equal(f.cliRaw(['session', 'sync', 'status', '--summary', '--quiet']).stdout, '')
  assert.equal(f.cliRaw(['status', '--summary', '--quiet']).stdout, '')

  const activeBase = syncStatus(f.binding)
  const makeActive = (overrides = {}) => ({
    ...activeBase,
    state: 'active',
    approval: 'active',
    last_run_at: '2026-12-15T02:00:00.000Z',
    last_success_at: '2026-12-15T02:00:00.000Z',
    collection: { status: 'complete', added_events: 2, held: 0, partial: 0, trigger: 'scheduled' },
    derivation: { status: 'complete', failed: 0, recovered: 1, conflicts: 0, proposed: 0, held: 0, reasons: [] },
    ...overrides
  })

  // 2. recovery_required
  const sRec = buildSyncSummary(makeActive(), 'recovery_required', 5)
  assert.equal(sRec.kind, 'recovery_required')
  assert.equal(sRec.pending_reviews, null)
  assert.equal(sRec.status_line, '메모리 · 색인 복구 필요 · moonmem reindex 실행')
  assert.equal(sRec.alert_line, sRec.status_line)

  // 3. index_stale
  const sStale = buildSyncSummary(makeActive(), 'stale', 5)
  assert.equal(sStale.kind, 'index_stale')
  assert.equal(sStale.pending_reviews, null)
  assert.equal(sStale.status_line, '메모리 · 상태 확인 필요')
  assert.equal(sStale.alert_line, sStale.status_line)

  // 4. paused (quiet -> null)
  pauseSync(f.binding)
  const pausedCli = f.cliJson(['session', 'sync', 'status', '--summary', '--json'])
  assert.equal(pausedCli.kind, 'paused')
  assert.equal(pausedCli.alert_line, null)
  assert.equal(f.cliRaw(['session', 'sync', 'status', '--summary', '--quiet']).stdout, '')
  const sPaused = buildSyncSummary(syncStatus(f.binding), 'ready', 2)
  assert.equal(sPaused.kind, 'paused')
  assert.equal(sPaused.alert_line, null)
  assert.match(sPaused.status_line, /일시중지/)
  assert.match(sPaused.status_line, /검토 대기 2건/)

  // 5. scope_check_required
  const sScope = buildSyncSummary(makeActive({ approval: 'reapproval_required' }), 'ready', 0)
  assert.equal(sScope.kind, 'scope_check_required')
  assert.ok(sScope.alert_line && sScope.alert_line === sScope.status_line)
  const sBlocked = buildSyncSummary(makeActive({
    collection: { status: 'blocked', added_events: 0, held: 0, partial: 0, trigger: 'manual' }
  }), 'ready', 0)
  assert.equal(sBlocked.kind, 'scope_check_required')
  assert.ok(sBlocked.alert_line)

  // 6. failed (derivation failed / conflict / pending)
  const sFailed = buildSyncSummary(makeActive({
    derivation: { status: 'failed', failed: 1, recovered: 0, conflicts: 0, reasons: ['DERIVE_FAILED'] }
  }), 'ready', 0)
  assert.equal(sFailed.kind, 'failed')
  assert.equal(sFailed.recent_proposed, null)
  assert.ok(sFailed.alert_line)

  const sConflict = buildSyncSummary(makeActive({
    derivation: { status: 'conflict', failed: 0, recovered: 0, conflicts: 1, proposed: 0, held: 0, reasons: ['CONFLICT'] }
  }), 'ready', 0)
  assert.equal(sConflict.kind, 'failed')
  assert.equal(sConflict.recent_proposed, 0)
  assert.ok(sConflict.alert_line)

  // derivation.status === 'pending' MUST produce recent_proposed: null (never 0!)
  const sDerivPending = buildSyncSummary(makeActive({
    derivation: { status: 'pending', failed: 0, recovered: 0, conflicts: 0, proposed: 0, reasons: [] }
  }), 'ready', 0)
  assert.equal(sDerivPending.kind, 'failed')
  assert.equal(sDerivPending.recent_proposed, null)
  assert.doesNotMatch(sDerivPending.status_line, /신규 0건/)
  assert.ok(sDerivPending.alert_line)

  // 7. pending_reviews (primary pending_reviews + supplementary recent_proposed)
  const sPendingWithRecent = buildSyncSummary(makeActive({
    derivation: { status: 'complete', failed: 0, recovered: 1, conflicts: 0, proposed: 2, held: 0, reasons: [] }
  }), 'ready', 3)
  assert.equal(sPendingWithRecent.kind, 'pending_reviews')
  assert.equal(sPendingWithRecent.pending_reviews, 3)
  assert.equal(sPendingWithRecent.recent_proposed, 2)
  assert.match(sPendingWithRecent.status_line, /검토 대기 3건/)
  assert.match(sPendingWithRecent.status_line, /최근 신규 2건/)
  assert.equal(sPendingWithRecent.alert_line, sPendingWithRecent.status_line)

  // derivation.proposed absent -> recent_proposed: null, never asserts "신규 0건"
  const sPendingAbsentRecent = buildSyncSummary(makeActive({
    derivation: { status: 'complete', failed: 0, recovered: 1, conflicts: 0, reasons: [] }
  }), 'ready', 2)
  assert.equal(sPendingAbsentRecent.kind, 'pending_reviews')
  assert.equal(sPendingAbsentRecent.pending_reviews, 2)
  assert.equal(sPendingAbsentRecent.recent_proposed, null)
  assert.match(sPendingAbsentRecent.status_line, /검토 대기 2건/)
  assert.doesNotMatch(sPendingAbsentRecent.status_line, /신규/)
  assert.equal(sPendingAbsentRecent.alert_line, sPendingAbsentRecent.status_line)

  const unchanged = buildSyncSummary(makeActive({
    derivation: {status:'complete',failed:0,recovered:0,conflicts:0,proposed:0,held:0,reasons:[]}
  }), 'ready', 3)
  assert.match(unchanged.status_line,/검토 대기 3건/)
  assert.equal(unchanged.alert_line,null)

  // 8. held_only (pending_reviews === 0, has_held === true)
  const sHeld = buildSyncSummary(makeActive({
    collection: { status: 'held', added_events: 0, held: 1, partial: 0, trigger: 'scheduled' }
  }), 'ready', 0)
  assert.equal(sHeld.kind, 'held_only')
  assert.equal(sHeld.has_held, true)
  assert.equal(sHeld.pending_reviews, 0)
  assert.ok(sHeld.alert_line && sHeld.alert_line === sHeld.status_line)

  // 9. not_run
  const sNotRun = buildSyncSummary(activeBase, 'ready', 0)
  assert.equal(sNotRun.kind, 'not_run')
  assert.equal(sNotRun.alert_line, null)

  // 10. idle (normal, 0 pending, no held -> quiet null!)
  const sIdle = buildSyncSummary(makeActive(), 'ready', 0)
  assert.equal(sIdle.kind, 'idle')
  assert.equal(sIdle.pending_reviews, 0)
  assert.equal(sIdle.recent_proposed, 0)
  assert.equal(sIdle.has_held, false)
  assert.equal(sIdle.last_success_at, '2026-12-15T02:00:00.000Z')
  assert.equal(sIdle.alert_line, null)
  assert.ok(sIdle.status_line.length > 0 && !sIdle.status_line.includes('\n'))

  // All 10 kinds verified distinct and non-empty single-line status_line
  const all = [sRec, sStale, sDisabled, sPaused, sScope, sFailed, sPendingWithRecent, sHeld, sNotRun, sIdle]
  assert.equal(new Set(all.map(x => x.kind)).size, 10)
  for (const s of all) {
    assert.ok(s.status_line.trim().length > 0, s.kind)
    assert.equal(s.status_line.includes('\n'), false, s.kind)
  }
})

test('status and session sync status never acquire BEGIN IMMEDIATE and never modify SQLite or sync-state.json', t => {
  const f = setup(t)
  const { manifest } = makeManifest(f.dir)

  // Seed record + enable sync so both index.sqlite and sync-state.json exist
  const { evidence_id } = check(f.binding, 'T-ro', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'ro-check')
  withProject(f.binding, p => {
    propose(p, {
      request_id: 'ro-1',
      task_id: 'T-ro',
      kind: 'decision',
      basis: 'user_statement',
      claim: '읽기 전용 상태 조회는 쓰기 잠금을 열지 않는다',
      evidence_ids: [evidence_id]
    })
  })
  const plan = enableSync(f.binding, manifest)
  enableSync(f.binding, manifest, plan.digest)

  // Patch sync-state.json to simulate a completed run with pending=1, proposed=1 (schema unchanged)
  const statePath = stateFilePath(f.data)
  const rawState = JSON.parse(readFileSync(statePath, 'utf8'))
  rawState.last_run_at = '2026-12-15T03:00:00.000Z'
  rawState.last_success_at = '2026-12-15T03:00:00.000Z'
  rawState.collection = { status: 'complete', added_events: 2, held: 0, partial: 0, trigger: 'scheduled' }
  rawState.derivation = { status: 'complete', failed: 0, recovered: 1, conflicts: 0, proposed: 1, held: 0, reasons: [] }
  writeFileSync(statePath, JSON.stringify(rawState) + '\n')

  // Stamp both files in the past so any accidental write changes mtime visibly
  const past = new Date('2025-01-01T00:00:00Z')
  utimesSync(f.dbPath, past, past)
  utimesSync(statePath, past, past)
  const dbBefore = statSync(f.dbPath)
  const stateBefore = statSync(statePath)
  const stateBytesBefore = readFileSync(statePath, 'utf8')

  // Run all status variants while DB is closed -> verify zero mtime/size/content changes
  const st = f.cliJson(['status'])
  assert.equal(st.index_state, 'ready')
  assert.equal(st.pending, 1)
  assert.match(f.cliRaw(['status', '--summary']).stdout.trim(), /검토 대기 1건 \(최근 신규 1건\)/)
  assert.match(f.cliRaw(['status', '--summary', '--quiet']).stdout.trim(), /검토 대기 1건 \(최근 신규 1건\)/)
  assert.equal(f.cliJson(['session', 'sync', 'status']).state, 'active')
  assert.match(f.cliRaw(['session', 'sync', 'status', '--summary']).stdout.trim(), /검토 대기 1건 \(최근 신규 1건\)/)
  assert.match(f.cliRaw(['session', 'sync', 'status', '--summary', '--quiet']).stdout.trim(), /검토 대기 1건 \(최근 신규 1건\)/)

  const dbAfter = statSync(f.dbPath)
  const stateAfter = statSync(statePath)
  assert.equal(dbAfter.mtimeMs, dbBefore.mtimeMs)
  assert.equal(dbAfter.size, dbBefore.size)
  assert.equal(stateAfter.mtimeMs, stateBefore.mtimeMs)
  assert.equal(readFileSync(statePath, 'utf8'), stateBytesBefore)

  // Hold an active BEGIN IMMEDIATE write lock on index.sqlite in another connection:
  // If any status command opened BEGIN IMMEDIATE, it would block/fail with BUSY!
  const locker = new DatabaseSync(f.dbPath)
  try {
    locker.exec('BEGIN IMMEDIATE')
    assert.equal(f.cliJson(['status']).pending, 1)
    assert.match(f.cliRaw(['status', '--summary']).stdout.trim(), /검토 대기 1건/)
    assert.match(f.cliRaw(['status', '--summary', '--quiet']).stdout.trim(), /검토 대기 1건/)
    assert.equal(f.cliJson(['session', 'sync', 'status']).state, 'active')
    assert.match(f.cliRaw(['session', 'sync', 'status', '--summary']).stdout.trim(), /검토 대기 1건/)
    assert.match(f.cliRaw(['session', 'sync', 'status', '--summary', '--quiet']).stdout.trim(), /검토 대기 1건/)
    locker.exec('ROLLBACK')
  } finally {
    locker.close()
  }
})

test('CLI flag validation for --summary and --quiet', t => {
  const f = setup(t)
  assert.equal(f.cliJson(['status', '--quiet'], 2).code, 'INVALID_INPUT')
  assert.equal(f.cliJson(['session', 'sync', 'status', '--quiet'], 2).code, 'INVALID_INPUT')
  assert.equal(f.cliJson(['session', 'sync', 'status', '--summary', '--diagnose'], 2).code, 'INVALID_INPUT')
  assert.equal(f.cliJson(['session', 'status', '--summary'], 2).code, 'INVALID_INPUT')
})
