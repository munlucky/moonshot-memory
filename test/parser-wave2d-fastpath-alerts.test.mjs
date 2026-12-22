import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { bind, connectRun } from '../dist/store/bindings.js'
import { withProject, withReadOnlyProject } from '../dist/store/project.js'
import { checkpoint, deleteSession } from '../dist/store/sessions.js'
import { check } from '../dist/domain/check.js'
import { approve, pendingIds, pendingReviews, propose, review } from '../dist/domain/knowledge.js'
import { localKey } from '../dist/domain/session.js'
import { discoverEntries } from '../dist/adapters/sessions/discover.js'
import { disableSync, enableSync, pauseSync, runSync, syncStatus } from '../dist/adapters/sessions/sync.js'
import { buildSyncSummary, loadSyncState } from '../dist/adapters/sessions/sync-state.js'
import { scheduleSync } from '../dist/adapters/sessions/schedule.js'
import {
  alertWatermarkPath,
  buildHeldFingerprint,
  decideAlert,
  deliverAlert,
  loadAlertWatermark,
  recordAlertDelivery
} from '../dist/adapters/sessions/alert-watermark.js'

const entry = resolve('dist/cli/main.js')

function lines(rows) {
  return rows.map(r => JSON.stringify(r)).join('\n') + '\n'
}

function codexSession(id, cwd, extraMeta = {}) {
  return lines([
    { timestamp: '2026-12-15T01:00:00.000Z', type: 'session_meta', payload: { id, cwd, ...extraMeta } },
    { timestamp: '2026-12-15T01:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', id: `${id}-u1`, message: `prompt ${id}` } },
    { timestamp: '2026-12-15T01:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', id: `${id}-a1`, message: `reply ${id}` } },
    { timestamp: '2026-12-15T01:00:03.000Z', type: 'event_msg', payload: { type: 'task_complete' } }
  ])
}

function claudeSubagentSession(id, parentId, cwd) {
  return lines([
    {
      timestamp: '2026-12-15T01:00:00.000Z',
      type: 'user',
      sessionId: parentId,
      agentId: id,
      isSidechain: true,
      cwd,
      uuid: `${id}-u1`,
      message: { role: 'user', content: `subagent prompt ${id}` }
    },
    {
      timestamp: '2026-12-15T01:00:01.000Z',
      type: 'assistant',
      sessionId: parentId,
      agentId: id,
      isSidechain: true,
      cwd,
      uuid: `${id}-a1`,
      message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `subagent reply ${id}` }] }
    }
  ])
}

function makeGitEnv(t, prefix = 'moonmem-wave2d-') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  const home = join(dir, 'home')
  const prevHome = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = home
  t.after(() => {
    if (prevHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = prevHome
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  const initRepo = name => {
    const root = join(dir, name)
    mkdirSync(root, { recursive: true })
    git(root, 'init', '-q')
    git(root, '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'init')
    return realpathSync.native(root)
  }
  const addWorktree = (repoRoot, name) => {
    const wt = join(dir, name)
    git(repoRoot, 'worktree', 'add', '--detach', wt)
    return realpathSync.native(wt)
  }
  const cliRaw = (cwd, args, exit = 0) => {
    const env = { ...process.env, MOONSHOT_MEMORY_HOME: home }
    delete env.MOONSHOT_MEMORY_BINDING
    const res = spawnSync(process.execPath, [entry, ...args], {
      cwd, env, encoding: 'utf8', timeout: 10000
    })
    assert.equal(res.status, exit, `args=${args.join(' ')}\nstdout=${res.stdout}\nstderr=${res.stderr}`)
    return res
  }
  const cliJson = (cwd, args, exit = 0) => JSON.parse(cliRaw(cwd, args, exit).stdout)
  return { dir, home, git, initRepo, addWorktree, cliRaw, cliJson }
}

function enableFor(binding, scopePath) {
  const plan = enableSync(binding, scopePath)
  assert.equal(plan.status, 'preview')
  return enableSync(binding, scopePath, plan.digest)
}

function fileKeyFor(source, rootDir, targetPath) {
  const canonical = realpathSync.native(targetPath)
  const hit = discoverEntries([{ source, root: rootDir }])
    .find(c => realpathSync.native(c.path) === canonical)
  assert.ok(hit, `missing discovered entry for ${targetPath}`)
  return hit.file_key
}

function createReadTracker() {
  const bytesByPath = new Map()
  const onFileRead = (path, bytes) => {
    const key = realpathSync.native(path)
    bytesByPath.set(key, (bytesByPath.get(key) ?? 0) + bytes)
  }
  const totalBytes = () => [...bytesByPath.values()].reduce((a, b) => a + b, 0)
  const bytesOf = path => bytesByPath.get(realpathSync.native(path)) ?? 0
  return { bytesByPath, onFileRead, totalBytes, bytesOf }
}

test('P1-1: 2nd-run 0-byte fast path skips SIDECAR_META_JSON, EXCLUDED, CWD_DELETED_UNKNOWN (.jsonl & .zst), PROJECT_MISMATCH, and CWD_SIBLING_WORKTREE_* without relying on bindings.json mtime', async t => {
  const { dir, home, initRepo, addWorktree } = makeGitEnv(t, 'moonmem-w2d-fp1-')

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)
  const wtApproved = addWorktree(repoA, 'wt-approved')
  const bindingB = bind(wtApproved)
  const wtUnapproved = addWorktree(repoA, 'wt-unapproved')
  const bindingC = bind(wtUnapproved)
  const otherRepo = initRepo('other-repo')
  const missingCwd = join(dir, 'deleted-never-bound')

  const codexLogs = join(dir, 'codex-logs')
  const claudeLogs = join(dir, 'claude-logs')
  const subagentsDir = join(claudeLogs, 'sess-main', 'subagents')
  mkdirSync(codexLogs, { recursive: true })
  mkdirSync(subagentsDir, { recursive: true })

  const fMatched = join(codexLogs, '01-matched.jsonl')
  const fToExclude = join(codexLogs, '02-to-exclude.jsonl')
  const fDeletedJsonl = join(codexLogs, '03-deleted.jsonl')
  const fDeletedZst = join(codexLogs, '04-deleted.jsonl.zst')
  const fOther = join(codexLogs, '05-other.jsonl')
  const fSibApproved = join(codexLogs, '06-sib-approved.jsonl')
  const fSibUnapproved = join(codexLogs, '07-sib-unapproved.jsonl')
  const fSubJsonl = join(subagentsDir, 'agent-1.jsonl')
  const fSubMeta = join(subagentsDir, 'agent-1.meta.json')

  writeFileSync(fMatched, codexSession('s-matched', repoA, { runtime_workspace_roots: [repoA] }))
  writeFileSync(fToExclude, codexSession('s-exclude', repoA, { runtime_workspace_roots: [repoA] }))
  writeFileSync(fDeletedJsonl, codexSession('s-del-jsonl', missingCwd))
  writeFileSync(fDeletedZst, zstdCompressSync(Buffer.from(codexSession('s-del-zst', missingCwd), 'utf8')))
  writeFileSync(fOther, codexSession('s-other', otherRepo, { runtime_workspace_roots: [otherRepo] }))
  writeFileSync(fSibApproved, codexSession('s-sib-ok', wtApproved, { runtime_workspace_roots: [wtApproved] }))
  writeFileSync(fSibUnapproved, codexSession('s-sib-no', wtUnapproved, { runtime_workspace_roots: [wtUnapproved] }))
  writeFileSync(fSubJsonl, claudeSubagentSession('agent-1', 'parent-main', repoA))
  writeFileSync(fSubMeta, JSON.stringify({ agentType: 'Explore' }))

  const scopePath = join(dir, 'scope.json')
  writeFileSync(scopePath, JSON.stringify([
    { source: 'codex', root: codexLogs },
    { source: 'claude', root: claudeLogs }
  ]))

  enableFor(bindingA, scopePath)
  enableFor(bindingB, scopePath)
  // bindingC intentionally unapproved
  assert.equal(syncStatus(bindingC).state, 'disabled')

  // Register schedule on bindingA so scheduled runs can be tested
  const schedPlan = scheduleSync(bindingA, 'schedule')
  scheduleSync(bindingA, 'schedule', schedPlan.digest, () => {})

  // Run 1: initial evaluation reads every non-sidecar file (including decompressing .zst)
  const t1 = createReadTracker()
  const run1 = await runSync(bindingA, {}, 'manual', { onFileRead: t1.onFileRead })
  assert.equal(run1.status, 'synced')
  assert.ok(t1.bytesOf(fDeletedJsonl) > 0, 'Run 1 must inspect CWD_DELETED_UNKNOWN .jsonl')
  assert.ok(t1.bytesOf(fDeletedZst) > 0, 'Run 1 must decompress CWD_DELETED_UNKNOWN .jsonl.zst')
  assert.ok(t1.bytesOf(fOther) > 0, 'Run 1 must inspect PROJECT_MISMATCH')
  assert.ok(t1.bytesOf(fSibApproved) > 0, 'Run 1 must inspect CWD_SIBLING_WORKTREE_APPROVED')
  assert.ok(t1.bytesOf(fSibUnapproved) > 0, 'Run 1 must inspect CWD_SIBLING_WORKTREE_UNAPPROVED')
  assert.equal(t1.bytesOf(fSubMeta), 0, 'SIDECAR_META_JSON must always be 0 bytes')

  // Explicitly exclude s-exclude via deleteSession, then run once to record excluded:EXCLUDED
  const skExclude = localKey(bindingA.project_id, 'codex', 's-exclude')
  const delPreview = deleteSession(bindingA, skExclude)
  deleteSession(bindingA, skExclude, delPreview.digest)
  await runSync(bindingA, {}, 'manual')

  const stateBefore2 = loadSyncState(bindingA)
  const fkExclude = fileKeyFor('codex', codexLogs, fToExclude)
  const fkDeletedJsonl = fileKeyFor('codex', codexLogs, fDeletedJsonl)
  const fkDeletedZst = fileKeyFor('codex', codexLogs, fDeletedZst)
  const fkOther = fileKeyFor('codex', codexLogs, fOther)
  const fkSibApproved = fileKeyFor('codex', codexLogs, fSibApproved)
  const fkSibUnapproved = fileKeyFor('codex', codexLogs, fSibUnapproved)
  const fkSubMeta = fileKeyFor('claude', claudeLogs, fSubMeta)

  assert.equal(stateBefore2.files[fkExclude].reason, 'EXCLUDED')
  assert.equal(stateBefore2.files[fkDeletedJsonl].reason, 'CWD_DELETED_UNKNOWN')
  assert.equal(stateBefore2.files[fkDeletedZst].reason, 'CWD_DELETED_UNKNOWN')
  assert.equal(stateBefore2.files[fkOther].reason, 'PROJECT_MISMATCH')
  assert.equal(stateBefore2.files[fkSibApproved].reason, 'CWD_SIBLING_WORKTREE_APPROVED')
  assert.equal(stateBefore2.files[fkSibUnapproved].reason, 'CWD_SIBLING_WORKTREE_UNAPPROVED')
  assert.equal(stateBefore2.files[fkSubMeta].reason, 'SIDECAR_META_JSON')

  // Touch bindings.json mtime WITHOUT changing its content -> must NOT falsely invalidate fast path
  const bindingsPath = join(home, 'bindings.json')
  const future = new Date(Date.now() + 60_000)
  utimesSync(bindingsPath, future, future)

  // Run 2 (scheduled): 0 bytes read across ALL classifications (including .zst archive!)
  const t2 = createReadTracker()
  const run2 = await runSync(bindingA, {}, 'scheduled', { onFileRead: t2.onFileRead })
  assert.equal(run2.status, 'synced')
  assert.equal(run2.metrics.read_bytes, 0)
  assert.equal(run2.metrics.full_reads, 0)
  assert.equal(run2.metrics.incremental_reads, 0)
  assert.equal(t2.totalBytes(), 0, '2nd scheduled run must read 0 bytes (including zero .zst decompression)')
  assert.equal(run2.held, 2, '2 CWD_DELETED_UNKNOWN files must stay held')
  assert.equal(run2.excluded, 5, 'SIDECAR_META_JSON + EXCLUDED + PROJECT_MISMATCH + 2 sibling worktrees must stay excluded')

  // Delete companion .jsonl for sidecar -> orphan .meta.json must become held:UNSUPPORTED_FORMAT
  unlinkSync(fSubJsonl)
  const run3 = await runSync(bindingA, {}, 'manual')
  assert.equal(loadSyncState(bindingA).files[fkSubMeta].status, 'held')
  assert.equal(loadSyncState(bindingA).files[fkSubMeta].reason, 'UNSUPPORTED_FORMAT')
  assert.equal(run3.held, 3)
})

test('P1-1: worktree & sibling approval changes invalidate PROJECT_MISMATCH / CWD_SIBLING_WORKTREE_* even when bindings.json is untouched', async t => {
  const { dir, home, git, initRepo, addWorktree } = makeGitEnv(t, 'moonmem-w2d-wt-')

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)
  const wtC = addWorktree(repoA, 'wt-c')
  const bindingC = bind(wtC)
  const otherRepo = initRepo('other-repo')

  const logs = join(dir, 'logs')
  mkdirSync(logs, { recursive: true })
  const fSibC = join(logs, 'sib-c.jsonl')
  const fOther = join(logs, 'other.jsonl')
  writeFileSync(fSibC, codexSession('s-sib-c', wtC, { runtime_workspace_roots: [wtC] }))
  writeFileSync(fOther, codexSession('s-other', otherRepo, { runtime_workspace_roots: [otherRepo] }))

  const scopePath = join(dir, 'scope.json')
  writeFileSync(scopePath, JSON.stringify([{ source: 'codex', root: logs }]))
  enableFor(bindingA, scopePath)

  const fkSibC = fileKeyFor('codex', logs, fSibC)
  const fkOther = fileKeyFor('codex', logs, fOther)

  // Run 1 -> Run 2 (0 bytes)
  await runSync(bindingA, {}, 'manual')
  assert.equal(loadSyncState(bindingA).files[fkSibC].reason, 'CWD_SIBLING_WORKTREE_UNAPPROVED')
  assert.equal(loadSyncState(bindingA).files[fkOther].reason, 'PROJECT_MISMATCH')
  const tSkip = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tSkip.onFileRead })
  assert.equal(tSkip.totalBytes(), 0)

  // Approve sibling bindingC: bindings.json is NOT modified at all!
  const bindingsPath = join(home, 'bindings.json')
  const bindingsStatBefore = statSync(bindingsPath)
  enableFor(bindingC, scopePath)
  assert.equal(statSync(bindingsPath).mtimeMs, bindingsStatBefore.mtimeMs, 'approving sibling must not require modifying bindings.json')

  // Run 3: identical file mark, but sibling approval fingerprint changed -> MUST re-evaluate!
  const tAfterApprove = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterApprove.onFileRead })
  assert.ok(tAfterApprove.bytesOf(fSibC) > 0, 'sibling approval change must trigger re-evaluation with identical mark')
  assert.equal(loadSyncState(bindingA).files[fkSibC].reason, 'CWD_SIBLING_WORKTREE_APPROVED')

  // Pause sibling bindingC (still no bindings.json edit!) -> MUST re-evaluate back to UNAPPROVED!
  pauseSync(bindingC)
  const tAfterPause = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterPause.onFileRead })
  assert.ok(tAfterPause.bytesOf(fSibC) > 0)
  assert.equal(loadSyncState(bindingA).files[fkSibC].reason, 'CWD_SIBLING_WORKTREE_UNAPPROVED')

  // Create a brand new unbound worktree (no bindings.json edit!) -> worktree fingerprint changes -> re-evaluates
  const wtExtra = addWorktree(repoA, 'wt-extra-unbound')
  assert.ok(existsSync(wtExtra))
  const tAfterWtAdd = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterWtAdd.onFileRead })
  assert.ok(tAfterWtAdd.bytesOf(fOther) > 0, 'git worktree list change must trigger re-evaluation without bindings.json change')

  // Remove wtC via git worktree remove (no bindings.json edit!) -> wtC disappears -> becomes CWD_DELETED_IN_BINDING_HISTORY
  git(repoA, 'worktree', 'remove', wtC)
  const tAfterWtRemove = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterWtRemove.onFileRead })
  assert.ok(tAfterWtRemove.bytesOf(fSibC) > 0)
  assert.equal(loadSyncState(bindingA).files[fkSibC].status, 'held')
  assert.equal(loadSyncState(bindingA).files[fkSibC].reason, 'CWD_DELETED_IN_BINDING_HISTORY')

  // Delete otherRepo on disk -> PROJECT_MISMATCH path no longer exists -> must re-evaluate to CWD_DELETED_UNKNOWN
  rmSync(otherRepo, { recursive: true, force: true, maxRetries: 3 })
  const tAfterOtherDelete = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterOtherDelete.onFileRead })
  assert.ok(tAfterOtherDelete.bytesOf(fOther) > 0)
  assert.equal(loadSyncState(bindingA).files[fkOther].status, 'held')
  assert.equal(loadSyncState(bindingA).files[fkOther].reason, 'CWD_DELETED_UNKNOWN')
})

test('P1-1: CWD_DELETED_UNKNOWN quarantine cache invalidates on attribution history change, explicit binding re-approval, or restored path with identical mark', async t => {
  const { dir, initRepo } = makeGitEnv(t, 'moonmem-w2d-quarantine-')

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)
  const missingForHistory = join(dir, 'deleted-for-history')
  const missingForReapprove = join(dir, 'deleted-for-reapprove')
  const missingForRestore = join(dir, 'deleted-for-restore')

  const logs = join(dir, 'logs')
  mkdirSync(logs, { recursive: true })
  const fHistZst = join(logs, 'hist.jsonl.zst')
  const fReapprove = join(logs, 'reapprove.jsonl')
  const fRestore = join(logs, 'restore.jsonl')

  writeFileSync(fHistZst, zstdCompressSync(Buffer.from(codexSession('s-hist', missingForHistory), 'utf8')))
  writeFileSync(fReapprove, codexSession('s-reapp', missingForReapprove))
  writeFileSync(fRestore, codexSession('s-rest', missingForRestore))

  const scopePath = join(dir, 'scope.json')
  writeFileSync(scopePath, JSON.stringify([{ source: 'codex', root: logs }]))
  enableFor(bindingA, scopePath)

  const fkHist = fileKeyFor('codex', logs, fHistZst)
  const fkReapp = fileKeyFor('codex', logs, fReapprove)
  const fkRestore = fileKeyFor('codex', logs, fRestore)

  // Run 1 populates cache; Run 2 skips all 3 at 0 bytes
  await runSync(bindingA, {}, 'manual')
  const markHist = loadSyncState(bindingA).files[fkHist].mark
  const markReapp = loadSyncState(bindingA).files[fkReapp].mark
  const markRestore = loadSyncState(bindingA).files[fkRestore].mark

  const t2 = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: t2.onFileRead })
  assert.equal(t2.totalBytes(), 0)

  // (a) Explicit binding re-approval (same manifest, identical file mark!) -> MUST invalidate cache & re-read
  enableFor(bindingA, scopePath)
  const tAfterReapprove = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterReapprove.onFileRead })
  assert.ok(tAfterReapprove.bytesOf(fReapprove) > 0, 'explicit re-approval must invalidate CWD_DELETED_UNKNOWN cache')
  assert.ok(tAfterReapprove.bytesOf(fHistZst) > 0, 'explicit re-approval must re-evaluate .zst archive too')
  assert.equal(loadSyncState(bindingA).files[fkReapp].mark, markReapp)

  // Next run skips at 0 bytes again
  const tSkipAgain = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tSkipAgain.onFileRead })
  assert.equal(tSkipAgain.totalBytes(), 0)

  // (b) Attribution history change via connectRun (identical .zst mark!) -> MUST invalidate & reclassify as CWD_DELETED_IN_BINDING_HISTORY
  const relayTarget = {
    run_id: 'run-w2d-history',
    task_id: 'T-W2D-HIST',
    worktreePath: missingForHistory,
    startBaselineSha: 'b'.repeat(40)
  }
  const relayPlan = connectRun(bindingA, relayTarget)
  connectRun(bindingA, relayTarget, relayPlan.digest)

  const tAfterHistory = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterHistory.onFileRead })
  assert.ok(tAfterHistory.bytesOf(fHistZst) > 0, 'attribution history change must invalidate CWD_DELETED_UNKNOWN .zst cache')
  assert.equal(loadSyncState(bindingA).files[fkHist].mark, markHist)
  assert.equal(loadSyncState(bindingA).files[fkHist].status, 'held')
  assert.equal(loadSyncState(bindingA).files[fkHist].reason, 'CWD_DELETED_IN_BINDING_HISTORY')

  // (c) Restoring previously missing path on disk (identical mark!) -> MUST invalidate & reclassify as PROJECT_MISMATCH
  mkdirSync(missingForRestore, { recursive: true })
  const tAfterRestore = createReadTracker()
  await runSync(bindingA, {}, 'manual', { onFileRead: tAfterRestore.onFileRead })
  assert.ok(tAfterRestore.bytesOf(fRestore) > 0, 'restored path must invalidate CWD_DELETED_UNKNOWN cache')
  assert.equal(loadSyncState(bindingA).files[fkRestore].mark, markRestore)
  assert.equal(loadSyncState(bindingA).files[fkRestore].status, 'excluded')
  assert.equal(loadSyncState(bindingA).files[fkRestore].reason, 'PROJECT_MISMATCH')
})

test('P1-2: 70 identical actionable held items suppress repeat alerts, partial resolution stays silent, +1 new file/reason or error alerts', async t => {
  const { dir, home, initRepo, cliRaw } = makeGitEnv(t, 'moonmem-w2d-held70-')

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)
  const logs = join(dir, 'logs')
  mkdirSync(logs, { recursive: true })

  // Create 70 unsupported .txt files -> 70 actionable held (UNSUPPORTED_FORMAT)
  const unsupportedPaths = []
  for (let i = 0; i < 70; i++) {
    const p = join(logs, `legacy-${String(i).padStart(3, '0')}.txt`)
    writeFileSync(p, `unsupported-${i}\n`)
    unsupportedPaths.push(p)
  }

  const scopePath = join(dir, 'scope.json')
  writeFileSync(scopePath, JSON.stringify([{ source: 'codex', root: logs }]))
  enableFor(bindingA, scopePath)
  const run1 = await runSync(bindingA, {}, 'manual')
  assert.equal(run1.held, 70)

  const state1 = loadSyncState(bindingA)
  const report1 = syncStatus(bindingA)
  const summary1 = buildSyncSummary(report1, 'ready', 0)
  const fp1 = buildHeldFingerprint(bindingA, state1, [], report1)
  assert.equal(fp1.items.length, 70)

  // Before explicit consumer delivery: CLI --quiet emits alert line with 0 writes
  const wmPath = alertWatermarkPath(bindingA.project_id)
  assert.equal(existsSync(wmPath), false)
  assert.ok(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout.trim().length > 0)
  assert.equal(existsSync(wmPath), false, 'status --summary --quiet must not write alert-watermark.json')

  // First explicit delivery succeeds -> writes collection/alert-watermark.json
  const deliveredLines = []
  const d1 = await deliverAlert(bindingA, summary1, fp1, line => {
    deliveredLines.push(line)
    return true
  })
  assert.equal(d1.delivered, true)
  assert.equal(d1.decision.notify, true)
  assert.ok(d1.decision.reasons.includes('held_added'))
  assert.equal(deliveredLines.length, 1)
  assert.ok(existsSync(wmPath))

  // Repeat check with identical 70 held items -> 0 repeat alerts!
  const run2 = await runSync(bindingA, {}, 'manual')
  assert.equal(run2.held, 70)
  const state2 = loadSyncState(bindingA)
  const report2 = syncStatus(bindingA)
  const summary2 = buildSyncSummary(report2, 'ready', 0)
  const fp2 = buildHeldFingerprint(bindingA, state2, [], report2)
  const repeatDecision = decideAlert(summary2, fp2, loadAlertWatermark(bindingA.project_id))
  assert.equal(repeatDecision.notify, false)
  assert.equal(repeatDecision.line, null)
  assert.equal(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout, '', '70 -> 70 identical held must be silent')
  assert.match(cliRaw(repoA, ['status', '--summary']).stdout, /보류 항목 확인 필요/, 'non-quiet status_line stays transparent')

  // Partial resolution: remove 5 held files (70 -> 65) -> silent by default!
  for (let i = 0; i < 5; i++) unlinkSync(unsupportedPaths[i])
  const run3 = await runSync(bindingA, {}, 'manual')
  assert.equal(run3.held, 65)
  const state3 = loadSyncState(bindingA)
  const report3 = syncStatus(bindingA)
  const summary3 = buildSyncSummary(report3, 'ready', 0)
  const fp3 = buildHeldFingerprint(bindingA, state3, [], report3)
  const partialDecision = decideAlert(summary3, fp3, loadAlertWatermark(bindingA.project_id))
  assert.equal(partialDecision.notify, false)
  assert.equal(partialDecision.line, null)
  assert.equal(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout, '')

  // Add +1 new held file with a new reason (EMPTY_SOURCE) -> MUST alert!
  writeFileSync(join(logs, 'new-empty.jsonl'), '')
  const run4 = await runSync(bindingA, {}, 'manual')
  assert.equal(run4.held, 66)
  const state4 = loadSyncState(bindingA)
  const report4 = syncStatus(bindingA)
  const summary4 = buildSyncSummary(report4, 'ready', 0)
  const fp4 = buildHeldFingerprint(bindingA, state4, [], report4)
  const addedDecision = decideAlert(summary4, fp4, loadAlertWatermark(bindingA.project_id))
  assert.equal(addedDecision.notify, true)
  assert.ok(addedDecision.reasons.includes('held_added'))
  assert.equal(addedDecision.new_held_items.length, 1)
  assert.deepEqual(addedDecision.new_held_reasons, ['EMPTY_SOURCE'])
  assert.ok(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout.trim().length > 0)

  // Deliver the updated held set, then verify critical alerts (approval expiry, sync failure, index recovery) trigger notify: true
  await deliverAlert(bindingA, summary4, fp4, () => true)
  const wmNow = loadAlertWatermark(bindingA.project_id)

  const scopeExpiredSummary = buildSyncSummary({ ...report4, approval: 'reapproval_required' }, 'ready', 0)
  const scopeDecision = decideAlert(scopeExpiredSummary, buildHeldFingerprint(bindingA, state4, [], { ...report4, approval: 'reapproval_required' }), wmNow)
  assert.equal(scopeDecision.notify, true)
  assert.ok(scopeDecision.reasons.includes('approval_expired'))

  const syncFailedReport = {
    ...report4,
    derivation: { status: 'failed', failed: 1, recovered: 0, conflicts: 0, reasons: ['DERIVE_FAILED'] }
  }
  const failedDecision = decideAlert(
    buildSyncSummary(syncFailedReport, 'ready', 0),
    buildHeldFingerprint(bindingA, state4, [], syncFailedReport),
    wmNow
  )
  assert.equal(failedDecision.notify, true)
  assert.ok(failedDecision.reasons.includes('sync_failed'))

  const recoveryDecision = decideAlert(
    buildSyncSummary(report4, 'recovery_required', null),
    fp4,
    wmNow
  )
  assert.equal(recoveryDecision.notify, true)
  assert.ok(recoveryDecision.reasons.includes('index_recovery_required'))
  assert.deepEqual(recoveryDecision.scopes, ['project'])

  // Ensure alert-watermark.json lives inside collection/ and does not break read-only status or reindex
  assert.equal(wmPath, join(home, 'projects', bindingA.project_id, 'collection', 'alert-watermark.json'))
  assert.equal(withReadOnlyProject(bindingA, () => 'ok').index_state, 'ready')
  assert.equal(cliRaw(repoA, ['reindex']).status, 0)
})

test('P1-2: scheduled sync and read-only queries never consume alerts; delivery failure retries; post-success suppresses same candidates; equal-count replacement notifies', async t => {
  const { dir, initRepo, cliRaw } = makeGitEnv(t, 'moonmem-w2d-candidates-')

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)
  const logs = join(dir, 'logs')
  mkdirSync(logs, { recursive: true })
  const scopePath = join(dir, 'scope.json')
  writeFileSync(scopePath, JSON.stringify([{ source: 'codex', root: logs }]))

  enableFor(bindingA, scopePath)
  const schedPlan = scheduleSync(bindingA, 'schedule')
  scheduleSync(bindingA, 'schedule', schedPlan.digest, () => {})

  // Seed 2 real pending review candidates [c1, c2]
  const ev1 = check(bindingA, 'T-c1', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'c1').evidence_id
  const ev2 = check(bindingA, 'T-c2', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'c2').evidence_id
  const { c1, c2 } = withProject(bindingA, p => {
    const r1 = propose(p, {
      request_id: 'cand-req-1',
      task_id: 'T-c1',
      kind: 'decision',
      basis: 'user_statement',
      claim: '알림 워터마크는 전달 성공 후에만 기록한다',
      evidence_ids: [ev1]
    })
    const r2 = propose(p, {
      request_id: 'cand-req-2',
      task_id: 'T-c2',
      kind: 'decision',
      basis: 'user_statement',
      claim: '후보 중복 억제는 개수가 아니라 후보 ID로 판정한다',
      evidence_ids: [ev2]
    })
    return { c1: r1.proposal_id, c2: r2.proposal_id }
  })

  // Scheduled sync runs and succeeds (recent_proposed = 0), plus read-only queries run -> NONE may consume alerts!
  const schedRun = await runSync(bindingA, {}, 'scheduled')
  assert.equal(schedRun.status, 'synced')
  const wmPath = alertWatermarkPath(bindingA.project_id)
  assert.equal(existsSync(wmPath), false, 'scheduled run must not create or consume alert-watermark.json')
  cliRaw(repoA, ['session', 'sync', 'scheduled'])
  assert.equal(existsSync(wmPath), false)

  const quietBeforeDelivery = cliRaw(repoA, ['status', '--summary', '--quiet']).stdout.trim()
  assert.ok(quietBeforeDelivery.length > 0, 'undelivered candidates must still surface even when recent_proposed === 0')
  assert.match(quietBeforeDelivery, /검토 대기 2건/)
  assert.equal(existsSync(wmPath), false, 'read-only status --summary --quiet must not consume alerts')

  const snapshotState = () => {
    const report = syncStatus(bindingA)
    const state = loadSyncState(bindingA)
    const ids = withProject(bindingA, p => pendingIds(p))
    const summary = buildSyncSummary(report, 'ready', ids.length)
    const fp = buildHeldFingerprint(bindingA, state, ids, report)
    return { report, state, ids, summary, fp }
  }

  // Delivery failure #1 (returns false) -> watermark NOT written -> retry still notifies
  const snap1 = snapshotState()
  const failReturn = await deliverAlert(bindingA, snap1.summary, snap1.fp, () => false)
  assert.equal(failReturn.delivered, false)
  assert.equal(failReturn.decision.notify, true)
  assert.deepEqual(failReturn.decision.undelivered_candidate_ids, [c1, c2].sort())
  assert.equal(existsSync(wmPath), false)

  // Delivery failure #2 (throws) -> watermark NOT written -> retry still notifies
  await assert.rejects(() => deliverAlert(bindingA, snap1.summary, snap1.fp, () => {
    throw new Error('simulated channel outage')
  }), /simulated channel outage/)
  assert.equal(existsSync(wmPath), false)

  // Retry succeeds -> watermark records [c1, c2]
  const delivered = []
  const okDelivery = await deliverAlert(bindingA, snap1.summary, snap1.fp, line => {
    delivered.push(line)
    return true
  })
  assert.equal(okDelivery.delivered, true)
  assert.equal(delivered.length, 1)
  assert.ok(existsSync(wmPath))
  assert.deepEqual(loadAlertWatermark(bindingA.project_id).project?.delivered_candidate_ids, [c1, c2].sort())

  // Same candidates [c1, c2] after successful delivery -> silent!
  const afterSuccess = decideAlert(snap1.summary, snap1.fp, loadAlertWatermark(bindingA.project_id))
  assert.equal(afterSuccess.notify, false)
  assert.equal(afterSuccess.line, null)
  assert.equal(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout, '')

  // Equal-count candidate replacement: approve c2 and propose c3 -> count is STILL 2 ([c1, c3]) -> MUST notify!
  const ev3 = check(bindingA, 'T-c3', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'c3').evidence_id
  const c3 = withProject(bindingA, p => {
    const rev = review(p, c2)
    approve(p, c2, rev.digest)
    return propose(p, {
      request_id: 'cand-req-3',
      task_id: 'T-c3',
      kind: 'decision',
      basis: 'user_statement',
      claim: '동일 건수여도 새로운 후보 ID가 등장하면 한 줄 요약을 알린다',
      evidence_ids: [ev3]
    }).proposal_id
  })

  const snap2 = snapshotState()
  assert.equal(snap2.ids.length, 2, 'pending count must still be 2 after replacing c2 with c3')
  assert.deepEqual([...snap2.ids].sort(), [c1, c3].sort())
  const replaceDecision = decideAlert(snap2.summary, snap2.fp, loadAlertWatermark(bindingA.project_id))
  assert.equal(replaceDecision.notify, true)
  assert.deepEqual(replaceDecision.reasons, ['new_candidates'])
  assert.deepEqual(replaceDecision.undelivered_candidate_ids, [c3])
  assert.match(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout.trim(), /검토 대기 2건/)
  assert.equal(cliRaw(repoA, ['alert']).stdout, replaceDecision.line + '\n')
  assert.deepEqual(loadAlertWatermark(bindingA.project_id).project.delivered_candidate_ids, [c1, c3].sort())
  assert.equal(cliRaw(repoA, ['alert']).stdout, '')
})

test('P1-2: two checkouts of the same project keep binding_id alerts independent while sharing project_id candidate/index watermarks in one file', async t => {
  const { dir, initRepo, addWorktree, cliRaw } = makeGitEnv(t, 'moonmem-w2d-two-checkouts-')

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)
  const wtB = addWorktree(repoA, 'wt-b')
  const bindingB = bind(wtB)
  assert.equal(bindingA.project_id, bindingB.project_id)
  assert.notEqual(bindingA.binding_id, bindingB.binding_id)

  const logsA = join(dir, 'logs-a')
  const logsB = join(dir, 'logs-b')
  mkdirSync(logsA, { recursive: true })
  mkdirSync(logsB, { recursive: true })
  writeFileSync(join(logsA, 'bad-a.txt'), 'unsupported-a\n')
  writeFileSync(join(logsB, 'bad-b.txt'), 'unsupported-b\n')

  const scopeA = join(dir, 'scope-a.json')
  const scopeB = join(dir, 'scope-b.json')
  writeFileSync(scopeA, JSON.stringify([{ source: 'codex', root: logsA }]))
  writeFileSync(scopeB, JSON.stringify([{ source: 'codex', root: logsB }]))

  enableFor(bindingA, scopeA)
  enableFor(bindingB, scopeB)
  await runSync(bindingA, {}, 'manual')
  await runSync(bindingB, {}, 'manual')

  // Create 1 project-level pending candidate
  const ev = check(bindingA, 'T-shared', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'shared').evidence_id
  const sharedCandidateId = withProject(bindingA, p => propose(p, {
    request_id: 'shared-cand-1',
    task_id: 'T-shared',
    kind: 'decision',
    basis: 'user_statement',
    claim: '프로젝트 단위 후보는 checkout A/B가 같은 워터마크 파일의 project 영역을 공유한다',
    evidence_ids: [ev]
  }).proposal_id)

  const buildSnapshot = binding => {
    const report = syncStatus(binding)
    const state = loadSyncState(binding)
    const ids = withProject(binding, p => pendingReviews(p).pending)
    const summary = buildSyncSummary(report, 'ready', ids.length)
    const fp = buildHeldFingerprint(binding, state, ids, report)
    return { report, state, ids, summary, fp }
  }

  // Deliver on checkout A (consumes bindingA held + project candidate)
  const snapA = buildSnapshot(bindingA)
  const resA = await deliverAlert(bindingA, snapA.summary, snapA.fp, () => true, '2026-12-15T10:00:00.000Z')
  assert.equal(resA.delivered, true)
  assert.equal(resA.decision.binding_notify, true)
  assert.equal(resA.decision.project_notify, true)

  // Checkout A is now completely quiet
  assert.equal(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout, '')

  // Checkout B: project candidate is ALREADY delivered (project_notify === false),
  // BUT bindingB's own held file STILL notifies independently (binding_notify === true)!
  const snapB = buildSnapshot(bindingB)
  const decB = decideAlert(snapB.summary, snapB.fp, loadAlertWatermark(bindingB.project_id))
  assert.equal(decB.notify, true)
  assert.equal(decB.binding_notify, true)
  assert.equal(decB.project_notify, false)
  assert.deepEqual(decB.undelivered_candidate_ids, [])
  assert.deepEqual(decB.reasons, ['held_added'])
  assert.ok(cliRaw(wtB, ['status', '--summary', '--quiet']).stdout.trim().length > 0)

  // Deliver on checkout B -> must preserve bindings[bindingA] AND project in the SAME alert-watermark.json!
  const beforeWm = loadAlertWatermark(bindingA.project_id)
  const resB = await deliverAlert(bindingB, snapB.summary, snapB.fp, () => true, '2026-12-15T10:05:00.000Z')
  assert.equal(resB.delivered, true)

  const afterWm = loadAlertWatermark(bindingA.project_id)
  assert.deepEqual(afterWm.bindings[bindingA.binding_id], beforeWm.bindings[bindingA.binding_id], 'updating bindingB must preserve bindingA')
  assert.deepEqual(afterWm.project, beforeWm.project, 'binding-only update on bindingB must preserve project scope')
  assert.ok(afterWm.bindings[bindingB.binding_id], 'bindingB entry must be recorded')
  assert.deepEqual(afterWm.project?.delivered_candidate_ids, [sharedCandidateId])

  // Now both checkout A and checkout B are quiet
  assert.equal(cliRaw(repoA, ['status', '--summary', '--quiet']).stdout, '')
  assert.equal(cliRaw(wtB, ['status', '--summary', '--quiet']).stdout, '')

  // Project-level index recovery alert delivered on checkout A is shared by checkout B, while preserving both bindings
  const recSummaryA = buildSyncSummary(snapA.report, 'recovery_required', null)
  const recDecA = decideAlert(recSummaryA, snapA.fp, afterWm)
  assert.equal(recDecA.notify, true)
  assert.deepEqual(recDecA.scopes, ['project'])
  const wmAfterRec = recordAlertDelivery(bindingA, recDecA, snapA.fp, recSummaryA, '2026-12-15T10:10:00.000Z')
  assert.deepEqual(wmAfterRec.bindings[bindingA.binding_id], afterWm.bindings[bindingA.binding_id])
  assert.deepEqual(wmAfterRec.bindings[bindingB.binding_id], afterWm.bindings[bindingB.binding_id])
  assert.deepEqual(wmAfterRec.project?.delivered_candidate_ids, [sharedCandidateId], 'index recovery must not wipe delivered candidate IDs')

  const recDecB = decideAlert(buildSyncSummary(snapB.report, 'recovery_required', null), snapB.fp, wmAfterRec)
  assert.equal(recDecB.notify, false, 'project-scoped index recovery delivery on A deduplicates on B')
})
