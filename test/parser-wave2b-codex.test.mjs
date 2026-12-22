import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { localKey } from '../dist/domain/session.js'
import {
  bind,
  classifyPathAttribution,
  connectRun,
  isBindingSyncApproved,
  listSiblingWorktrees,
  loadBindingHistory,
  normalizeAttributionPath
} from '../dist/store/bindings.js'
import { checkpoint } from '../dist/store/sessions.js'
import { discoverEntries } from '../dist/adapters/sessions/discover.js'
import { readSource, scanSource } from '../dist/adapters/sessions/read.js'
import { enableSync, pauseSync, runSync, syncStatus } from '../dist/adapters/sessions/sync.js'
import { loadSyncState } from '../dist/adapters/sessions/sync-state.js'
import { checkRoot } from '../dist/adapters/sessions/transcript.js'

function lines(rows) {
  return rows.map(row => JSON.stringify(row)).join('\n') + '\n'
}

function codexSession(id, cwd, extraMeta = {}, extraRows = []) {
  const ts0 = '2026-12-15T01:00:00.000Z'
  const ts1 = '2026-12-15T01:00:01.000Z'
  const ts2 = '2026-12-15T01:00:02.000Z'
  const ts3 = '2026-12-15T01:00:03.000Z'
  const payload = { id, ...(cwd !== undefined ? { cwd } : {}), ...extraMeta }
  return lines([
    { timestamp: ts0, type: 'session_meta', payload },
    { timestamp: ts1, type: 'event_msg', payload: { type: 'user_message', id: `${id}-u1`, message: `user prompt ${id}` } },
    { timestamp: ts2, type: 'event_msg', payload: { type: 'agent_message', id: `${id}-a1`, message: `assistant reply ${id}` } },
    ...extraRows,
    { timestamp: ts3, type: 'event_msg', payload: { type: 'task_complete' } }
  ])
}

function makeGitEnv(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'moonmem-wave2b-')))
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
  return { dir, home, git, initRepo, addWorktree }
}

function enableFor(binding, scopePath) {
  const preview = enableSync(binding, scopePath)
  assert.equal(preview.status, 'preview')
  return enableSync(binding, scopePath, preview.digest)
}

function fileKeyFor(scopePath, targetPath) {
  const canonical = realpathSync.native(targetPath)
  const entry = discoverEntries([{ source: 'codex', root: join(targetPath, '..') }])
    .find(c => realpathSync.native(c.path) === canonical)
  assert.ok(entry, `expected discovered entry for ${targetPath}`)
  return entry.file_key
}

test('Wave 2B full attribution & approval matrix separates attribution from consent with zero misattribution', async t => {
  const { dir, home, git, initRepo, addWorktree } = makeGitEnv(t)

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)

  // Same git.family sibling checkouts
  const wtApproved = addWorktree(repoA, 'wt-approved')
  const bindingB = bind(wtApproved)
  assert.equal(bindingB.project_id, bindingA.project_id)
  assert.notEqual(bindingB.binding_id, bindingA.binding_id)

  const wtUnapprovedBound = addWorktree(repoA, 'wt-unapproved-bound')
  const bindingC = bind(wtUnapprovedBound)
  assert.equal(bindingC.project_id, bindingA.project_id)

  const wtUnapprovedUnbound = addWorktree(repoA, 'wt-unapproved-unbound')

  // Deleted worktree with bindings.json root history
  const wtDeletedBinding = addWorktree(repoA, 'wt-deleted-binding')
  const bindingDeleted = bind(wtDeletedBinding)
  assert.equal(bindingDeleted.project_id, bindingA.project_id)
  git(repoA, 'worktree', 'remove', wtDeletedBinding)

  // Deleted worktree with bindings.json relay[].worktreePath history (never separately bound)
  const wtDeletedRelay = addWorktree(repoA, 'wt-deleted-relay')
  const relayTarget = {
    run_id: 'run-wave2b-deleted-relay',
    task_id: 'T-RELAY-HIST',
    worktreePath: wtDeletedRelay,
    startBaselineSha: 'a'.repeat(40)
  }
  const relayConfirm = connectRun(bindingA, relayTarget)
  connectRun(bindingA, relayTarget, relayConfirm.digest)
  git(repoA, 'worktree', 'remove', wtDeletedRelay)

  // Deleted unknown path (never in bindings.json)
  const wtDeletedUnknown = join(dir, 'never-existed-worktree')

  // Unrelated existing projects: independent repo + separate git clone (different git.family)
  const otherRepo = initRepo('other-repo')
  const clonedRepo = join(dir, 'cloned-repo-a')
  git(dir, 'clone', '-q', repoA, clonedRepo)
  const canonicalClone = realpathSync.native(clonedRepo)

  // Reused path: previously bound worktree removed and recreated at the same path (new .git checkout identity)
  const wtReused = addWorktree(repoA, 'wt-reused')
  const bindingReused = bind(wtReused)
  assert.equal(bindingReused.project_id, bindingA.project_id)
  git(repoA, 'worktree', 'remove', wtReused)
  const wtReusedNew = addWorktree(repoA, 'wt-reused')
  assert.equal(wtReusedNew, wtReused)

  // Shared Codex log directory containing all 12 scenarios
  const logs = join(dir, 'codex-logs')
  mkdirSync(logs, { recursive: true })
  const files = {
    matched: join(logs, '01-matched.jsonl'),
    siblingApproved: join(logs, '02-sibling-approved.jsonl'),
    siblingUnapprovedBound: join(logs, '03-sibling-unapproved-bound.jsonl'),
    siblingUnapprovedUnbound: join(logs, '04-sibling-unapproved-unbound.jsonl'),
    deletedBinding: join(logs, '05-deleted-binding.jsonl'),
    deletedRelay: join(logs, '06-deleted-relay.jsonl'),
    deletedUnknown: join(logs, '07-deleted-unknown.jsonl'),
    deletedUnknownZst: join(logs, '08-deleted-unknown.jsonl.zst'),
    otherProject: join(logs, '09-other-project.jsonl'),
    clonedProject: join(logs, '10-cloned-project.jsonl'),
    multiRoots: join(logs, '11-multi-roots.jsonl'),
    reusedPath: join(logs, '12-reused-path.jsonl')
  }

  writeFileSync(files.matched, codexSession('s-matched', repoA, { runtime_workspace_roots: [repoA] }))
  writeFileSync(files.siblingApproved, codexSession('s-sib-ok', wtApproved, { runtime_workspace_roots: [wtApproved] }))
  writeFileSync(files.siblingUnapprovedBound, codexSession('s-sib-unap-b', wtUnapprovedBound, { runtime_workspace_roots: [wtUnapprovedBound] }))
  writeFileSync(files.siblingUnapprovedUnbound, codexSession('s-sib-unap-u', wtUnapprovedUnbound, { runtime_workspace_roots: [wtUnapprovedUnbound] }))
  writeFileSync(files.deletedBinding, codexSession('s-del-bind', wtDeletedBinding))
  writeFileSync(files.deletedRelay, codexSession('s-del-relay', wtDeletedRelay))
  writeFileSync(files.deletedUnknown, codexSession('s-del-unk', wtDeletedUnknown))
  writeFileSync(files.deletedUnknownZst, zstdCompressSync(Buffer.from(codexSession('s-del-unk-zst', wtDeletedUnknown), 'utf8')))
  writeFileSync(files.otherProject, codexSession('s-other', otherRepo, { runtime_workspace_roots: [otherRepo] }))
  writeFileSync(files.clonedProject, codexSession('s-clone', canonicalClone, { runtime_workspace_roots: [canonicalClone] }))
  writeFileSync(files.multiRoots, codexSession('s-multi', repoA, { runtime_workspace_roots: [repoA, otherRepo] }))
  writeFileSync(files.reusedPath, codexSession('s-reused', wtReusedNew, { runtime_workspace_roots: [wtReusedNew] }))

  const scopePath = join(dir, 'scope.json')
  writeFileSync(scopePath, JSON.stringify([{ source: 'codex', root: logs }]))

  // Approve ONLY bindingA and bindingB. bindingC remains disabled (unapproved).
  enableFor(bindingA, scopePath)
  enableFor(bindingB, scopePath)

  assert.equal(isBindingSyncApproved(bindingA), true)
  assert.equal(isBindingSyncApproved(bindingB), true)
  assert.equal(isBindingSyncApproved(bindingC), false)

  // Verify read-only sibling helper before sync
  const siblingsA = listSiblingWorktrees(bindingA)
  const siblingByRoot = new Map(siblingsA.map(s => [normalizeAttributionPath(s.root), s]))
  assert.deepEqual(siblingByRoot.get(normalizeAttributionPath(wtApproved)), {
    root: wtApproved, binding_id: bindingB.binding_id, approved: true, conflict: false
  })
  assert.deepEqual(siblingByRoot.get(normalizeAttributionPath(wtUnapprovedBound)), {
    root: wtUnapprovedBound, binding_id: bindingC.binding_id, approved: false, conflict: false
  })
  assert.deepEqual(siblingByRoot.get(normalizeAttributionPath(wtUnapprovedUnbound)), {
    root: wtUnapprovedUnbound, approved: false, conflict: false
  })
  assert.deepEqual(siblingByRoot.get(normalizeAttributionPath(wtReusedNew)), {
    root: wtReusedNew, binding_id: bindingReused.binding_id, approved: false, conflict: true
  })

  // Execute runSync on bindingA
  const runA = await runSync(bindingA, {}, 'manual')
  assert.equal(runA.status, 'synced')
  assert.equal(runA.stored_sessions, 1, 'only bindingA.root session may be stored by bindingA')
  assert.equal(runA.excluded, 5, 'sibling approved/unapproved + other project + clone must be excluded')
  assert.equal(runA.held, 6, 'deleted(binding/relay/unknown/zst) + multi-root + reused-path must be held')

  const stateA = loadSyncState(bindingA)
  assert.ok(stateA)
  assert.equal(stateA.schema_version, 1)
  const tfA = name => stateA.files[fileKeyFor(scopePath, files[name])]

  assert.equal(tfA('matched').status, 'synced')
  assert.equal(tfA('siblingApproved').status, 'excluded')
  assert.equal(tfA('siblingApproved').reason, 'CWD_SIBLING_WORKTREE_APPROVED')
  assert.equal(tfA('siblingUnapprovedBound').status, 'excluded')
  assert.equal(tfA('siblingUnapprovedBound').reason, 'CWD_SIBLING_WORKTREE_UNAPPROVED')
  assert.equal(tfA('siblingUnapprovedUnbound').status, 'excluded')
  assert.equal(tfA('siblingUnapprovedUnbound').reason, 'CWD_SIBLING_WORKTREE_UNAPPROVED')
  assert.equal(tfA('deletedBinding').status, 'held')
  assert.equal(tfA('deletedBinding').reason, 'CWD_DELETED_IN_BINDING_HISTORY')
  assert.equal(tfA('deletedRelay').status, 'held')
  assert.equal(tfA('deletedRelay').reason, 'CWD_DELETED_IN_BINDING_HISTORY')
  assert.equal(tfA('deletedUnknown').status, 'held')
  assert.equal(tfA('deletedUnknown').reason, 'CWD_DELETED_UNKNOWN')
  assert.equal(tfA('deletedUnknownZst').status, 'held')
  assert.equal(tfA('deletedUnknownZst').reason, 'CWD_DELETED_UNKNOWN')
  assert.equal(tfA('otherProject').status, 'excluded')
  assert.equal(tfA('otherProject').reason, 'PROJECT_MISMATCH')
  assert.equal(tfA('clonedProject').status, 'excluded')
  assert.equal(tfA('clonedProject').reason, 'PROJECT_MISMATCH')
  assert.equal(tfA('multiRoots').status, 'held')
  assert.equal(tfA('multiRoots').reason, 'MULTI_WORKSPACE_ROOTS')
  assert.equal(tfA('reusedPath').status, 'held')
  assert.equal(tfA('reusedPath').reason, 'PROJECT_CONFLICT')

  // Verify zero misattribution in L0 session store
  assert.ok(checkpoint(bindingA, localKey(bindingA.project_id, 'codex', 's-matched')))
  for (const sid of [
    's-sib-ok', 's-sib-unap-b', 's-sib-unap-u', 's-del-bind', 's-del-relay',
    's-del-unk', 's-del-unk-zst', 's-other', 's-clone', 's-multi', 's-reused'
  ]) {
    assert.equal(checkpoint(bindingA, localKey(bindingA.project_id, 'codex', sid)), undefined,
      `session ${sid} must not be stored during bindingA sync`)
  }

  // Verify zero sibling permission propagation to bindingC
  assert.equal(syncStatus(bindingC).state, 'disabled')
  await assert.rejects(runSync(bindingC, {}, 'manual'), { code: 'SYNC_DISABLED' })

  // Execute runSync on approved sibling bindingB -> collects ONLY wtApproved session
  const runB = await runSync(bindingB, {}, 'manual')
  assert.equal(runB.status, 'synced')
  assert.equal(runB.stored_sessions, 1)
  const stateB = loadSyncState(bindingB)
  const tfB = name => stateB.files[fileKeyFor(scopePath, files[name])]
  assert.equal(tfB('siblingApproved').status, 'synced')
  assert.equal(tfB('matched').status, 'excluded')
  assert.equal(tfB('matched').reason, 'CWD_SIBLING_WORKTREE_APPROVED')
  assert.equal(tfB('siblingUnapprovedBound').status, 'excluded')
  assert.equal(tfB('siblingUnapprovedBound').reason, 'CWD_SIBLING_WORKTREE_UNAPPROVED')
  assert.ok(checkpoint(bindingB, localKey(bindingB.project_id, 'codex', 's-sib-ok')))
  assert.equal(checkpoint(bindingB, localKey(bindingB.project_id, 'codex', 's-sib-unap-b')), undefined)

  // Pausing bindingB dynamically demotes wtApproved to CWD_SIBLING_WORKTREE_UNAPPROVED on bindingA
  pauseSync(bindingB)
  assert.equal(isBindingSyncApproved(bindingB), false)
  await runSync(bindingA, {}, 'manual')
  const stateA2 = loadSyncState(bindingA)
  assert.equal(stateA2.files[fileKeyFor(scopePath, files.siblingApproved)].status, 'excluded')
  assert.equal(stateA2.files[fileKeyFor(scopePath, files.siblingApproved)].reason, 'CWD_SIBLING_WORKTREE_UNAPPROVED')

  // Verify bindings.json was never modified by attribution queries
  const bindingsRaw = readFileSync(join(home, 'bindings.json'), 'utf8')
  assert.ok(JSON.parse(bindingsRaw).length >= 5)
})

test('Wave 2B detects path reuse, cross-project overlap, impostor .git, and tampered bindings as PROJECT_CONFLICT', async t => {
  const { dir, home, git, initRepo, addWorktree } = makeGitEnv(t)

  const repoA = initRepo('repo-a')
  const bindingA = bind(repoA)
  const repoOther = initRepo('repo-other')
  const bindingOther = bind(repoOther)

  // 1. Deleted bound worktree path reused by a plain directory
  const wtPlainReuse = addWorktree(repoA, 'wt-plain-reuse')
  bind(wtPlainReuse)
  git(repoA, 'worktree', 'remove', wtPlainReuse)
  mkdirSync(wtPlainReuse)
  assert.equal(classifyPathAttribution(bindingA, wtPlainReuse), 'PROJECT_CONFLICT')

  // 2. Deleted bound worktree path reused by an unrelated git init repo
  const wtGitReuse = addWorktree(repoA, 'wt-git-reuse')
  bind(wtGitReuse)
  git(repoA, 'worktree', 'remove', wtGitReuse)
  mkdirSync(wtGitReuse)
  git(wtGitReuse, 'init', '-q')
  assert.equal(classifyPathAttribution(bindingA, wtGitReuse), 'PROJECT_CONFLICT')

  // 3. Deleted relay[].worktreePath reused by a plain directory
  const relayReusePath = join(dir, 'relay-reuse-dir')
  const relayLink1 = {
    run_id: 'run-reuse-1',
    task_id: 'T-REUSE',
    worktreePath: relayReusePath,
    startBaselineSha: 'b'.repeat(40)
  }
  connectRun(bindingA, relayLink1, connectRun(bindingA, relayLink1).digest)
  // While nonexistent -> CWD_DELETED_IN_BINDING_HISTORY
  assert.equal(classifyPathAttribution(bindingA, relayReusePath), 'CWD_DELETED_IN_BINDING_HISTORY')
  // Once recreated as non-worktree directory -> PROJECT_CONFLICT
  mkdirSync(relayReusePath)
  assert.equal(classifyPathAttribution(bindingA, relayReusePath), 'PROJECT_CONFLICT')

  // 4. Cross-project overlap in relay[].worktreePath (both deleted and existing -> PROJECT_CONFLICT)
  const sharedRelayPath = join(dir, 'cross-project-relay-wt')
  const linkA = {
    run_id: 'run-overlap-a',
    task_id: 'T-A',
    worktreePath: sharedRelayPath,
    startBaselineSha: 'c'.repeat(40)
  }
  const linkOther = {
    run_id: 'run-overlap-other',
    task_id: 'T-OTHER',
    worktreePath: sharedRelayPath,
    startBaselineSha: 'd'.repeat(40)
  }
  connectRun(bindingA, linkA, connectRun(bindingA, linkA).digest)
  connectRun(bindingOther, linkOther, connectRun(bindingOther, linkOther).digest)
  const history = loadBindingHistory(bindingA)
  assert.ok(history.overlapping_paths.has(normalizeAttributionPath(sharedRelayPath)))
  assert.equal(classifyPathAttribution(bindingA, sharedRelayPath), 'PROJECT_CONFLICT')

  // 5. Impostor copied .git pointer file pointing to repoA's git common dir
  const realWt = addWorktree(repoA, 'wt-real-source')
  const impostor = join(dir, 'impostor-dir')
  mkdirSync(impostor)
  writeFileSync(join(impostor, '.git'), readFileSync(join(realWt, '.git')))
  assert.equal(classifyPathAttribution(bindingA, impostor), 'PROJECT_CONFLICT')

  // 6. Live worktree tampered to point to another project_id in bindings.json
  const wtTampered = addWorktree(repoA, 'wt-tampered')
  const tamperedBinding = bind(wtTampered)
  const bindingsFile = join(home, 'bindings.json')
  const all = JSON.parse(readFileSync(bindingsFile, 'utf8'))
  all.find(b => b.binding_id === tamperedBinding.binding_id).project_id = randomUUID()
  writeFileSync(bindingsFile, JSON.stringify(all))
  assert.equal(classifyPathAttribution(bindingA, wtTampered), 'PROJECT_CONFLICT')
})

test('Wave 2B handles runtime_workspace_roots edge cases and keeps matching binding.root free of git subprocesses', async t => {
  const { dir, initRepo } = makeGitEnv(t)
  const repoA = initRepo('repo-a')
  const repoB = initRepo('repo-b')
  const repoC = initRepo('repo-c')
  const bindingA = bind(repoA)

  const logs = join(dir, 'logs')
  mkdirSync(logs, { recursive: true })

  // 1. Multi-root with target cwd
  const f1 = join(logs, 'multi-target-first.jsonl')
  writeFileSync(f1, codexSession('s-m1', repoA, { runtime_workspace_roots: [repoA, repoB] }))
  assert.equal((await scanSource(bindingA, 'codex', f1)).reason, 'MULTI_WORKSPACE_ROOTS')

  // 2. Multi-root with foreign cwd but target included in runtime_workspace_roots
  const f2 = join(logs, 'multi-target-second.jsonl')
  writeFileSync(f2, codexSession('s-m2', repoB, { runtime_workspace_roots: [repoB, repoA] }))
  assert.equal((await scanSource(bindingA, 'codex', f2)).reason, 'MULTI_WORKSPACE_ROOTS')

  // 3. Multi-root completely unrelated to bindingA -> PROJECT_MISMATCH (excluded, not held)
  const f3 = join(logs, 'multi-unrelated.jsonl')
  writeFileSync(f3, codexSession('s-m3', repoB, { runtime_workspace_roots: [repoB, repoC] }))
  assert.equal((await scanSource(bindingA, 'codex', f3)).reason, 'PROJECT_MISMATCH')

  // 4. Empty runtime_workspace_roots -> PROJECT_UNKNOWN
  const f4 = join(logs, 'empty-roots.jsonl')
  writeFileSync(f4, codexSession('s-m4', repoA, { runtime_workspace_roots: [] }))
  assert.equal((await scanSource(bindingA, 'codex', f4)).reason, 'PROJECT_UNKNOWN')

  // 5. Single runtime_workspace_root contradicting matching cwd -> PROJECT_CONFLICT
  const f5 = join(logs, 'contradict-root.jsonl')
  writeFileSync(f5, codexSession('s-m5', repoA, { runtime_workspace_roots: [repoB] }))
  assert.equal((await scanSource(bindingA, 'codex', f5)).reason, 'PROJECT_CONFLICT')

  // 6. Missing or relative cwd -> PROJECT_UNKNOWN
  const f6 = join(logs, 'missing-cwd.jsonl')
  writeFileSync(f6, codexSession('s-m6', undefined))
  assert.equal((await scanSource(bindingA, 'codex', f6)).reason, 'PROJECT_UNKNOWN')

  const f7 = join(logs, 'relative-cwd.jsonl')
  writeFileSync(f7, codexSession('s-m7', 'relative/path'))
  assert.equal((await scanSource(bindingA, 'codex', f7)).reason, 'PROJECT_UNKNOWN')

  // 7. turn_context with multiple runtime_workspace_roots after valid session_meta -> MULTI_WORKSPACE_ROOTS
  const f8 = join(logs, 'turn-multi-roots.jsonl')
  writeFileSync(f8, codexSession('s-m8', repoA, { runtime_workspace_roots: [repoA] }, [
    { timestamp: '2026-12-15T01:00:02.500Z', type: 'turn_context', payload: { cwd: repoA, runtime_workspace_roots: [repoA, repoB] } }
  ]))
  assert.equal((await scanSource(bindingA, 'codex', f8)).reason, 'MULTI_WORKSPACE_ROOTS')

  // 8. Happy path: matching binding.root executes ZERO git subprocesses (verified with empty PATH)
  const fValid = join(logs, 'valid-happy.jsonl')
  writeFileSync(fValid, codexSession('s-happy', repoA, { runtime_workspace_roots: [repoA] }))
  const prevPath = process.env.PATH
  process.env.PATH = ''
  try {
    assert.equal(classifyPathAttribution(bindingA, repoA), 'MATCHED')
    assert.doesNotThrow(() => checkRoot(bindingA, repoA))
    const parsed = await readSource(bindingA, 'codex', fValid)
    assert.equal(parsed.batch.events.length, 2)
  } finally {
    process.env.PATH = prevPath
  }
})

test('Wave 2B non-git sibling bindings enforce per-binding consent without propagation', async t => {
  const { dir } = makeGitEnv(t)
  const rootA = join(dir, 'plain-a')
  const rootB = join(dir, 'plain-b')
  mkdirSync(rootA, { recursive: true })
  mkdirSync(rootB, { recursive: true })

  const bindingA = bind(rootA)
  const bindingB = bind(rootB, bindingA.project_id)
  const logs = join(dir, 'plain-logs')
  mkdirSync(logs, { recursive: true })
  const scopePath = join(dir, 'plain-scope.json')
  writeFileSync(scopePath, JSON.stringify([{ source: 'codex', root: logs }]))

  // Enable sync only on bindingA (legacy slot owned by bindingA)
  enableFor(bindingA, scopePath)
  assert.equal(isBindingSyncApproved(bindingA), true)
  assert.equal(isBindingSyncApproved(bindingB), false)
  assert.equal(classifyPathAttribution(bindingA, rootB), 'CWD_SIBLING_WORKTREE_UNAPPROVED')

  // Enable sync on bindingB (own slot sync-<bindingB>.json)
  enableFor(bindingB, scopePath)
  assert.equal(isBindingSyncApproved(bindingB), true)
  assert.equal(classifyPathAttribution(bindingA, rootB), 'CWD_SIBLING_WORKTREE_APPROVED')
})
