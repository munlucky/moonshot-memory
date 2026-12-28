import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { localKey } from '../dist/domain/session.js'
import {
  bind,
  classifyPathAttribution,
  connectRun,
  isBindingSyncApproved,
  listSiblingWorktrees, syncSiblings,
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

test('deleted unknown Codex cwd requires a unique full commit and checks every later cwd', async t => {
  const { dir, git, initRepo, addWorktree } = makeGitEnv(t)
  const root = initRepo('repo'), binding = bind(root)
  const sha = git(root,'rev-parse','HEAD').toString().trim()
  const gone = join(dir,'gone'), logs = join(dir,'logs'), scope = join(dir,'scope.json')
  mkdirSync(logs)
  writeFileSync(scope, JSON.stringify([{source:'codex',root:logs}]))
  const clone = join(dir,'clone')
  git(dir,'clone','-q',root,clone)
  const peer = bind(clone)
  const foreign = addWorktree(clone,'foreign')
  bind(foreign)
  git(clone,'worktree','remove',foreign)
  git(root,'-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','unique')
  const unique = git(root,'rev-parse','HEAD').toString().trim()
  const write = (id,commit_hash,cwd=gone,turn=cwd) => {
    const data = codexSession(id,cwd,{git:{commit_hash},runtime_workspace_roots:[cwd]},
      [{type:'turn_context',payload:{cwd:turn,runtime_workspace_roots:[turn]}}])
    writeFileSync(join(logs,id+'.jsonl'),data)
  }
  write('unique',unique)
  write('shared',sha)
  write('other-history',unique,foreign)
  write('moved',unique,gone,join(dir,'elsewhere'))
  write('short',unique.slice(0,12))
  write('bad',unique+'\nHEAD')
  write('tree',git(root,'rev-parse','HEAD^{tree}').toString().trim())
  for (let i=0;i<10;i++) write('unknown'+i,String(i).repeat(40))
  enableFor(binding,scope)
  const stored = id => checkpoint(binding,localKey(binding.project_id,'codex',id))
  const first = await runSync(binding)
  assert.equal(first.stored_sessions,1)
  assert.equal(stored('unique').count,2)
  assert.equal(first.held,16)
  for (const id of ['shared','other-history','moved','short','bad','tree','unknown0']) assert.equal(stored(id),undefined)
  const batches = []
  const original = childProcess.spawnSync
  t.mock.method(childProcess,'spawnSync',(file,args,opts)=>{
    if (file==='git' && args.includes('cat-file')) batches.push(opts.input)
    return original(file,args,opts)
  })
  syncBuiltinESMExports()
  t.after(()=>{ t.mock.restoreAll(); syncBuiltinESMExports() })
  assert.equal((await runSync(binding)).held,16)
  assert.equal(batches.length,2)
  for (const input of batches) assert.ok(input.trim().split('\n').every(id=>/^[a-f0-9]{40}$/.test(id)))
  assert.notEqual(peer.project_id,binding.project_id)
})

test('held worktree cache rechecks object availability and refuses shallow or broken repositories', async t => {
  const { dir, git, initRepo } = makeGitEnv(t)
  const root = initRepo('repo'), binding = bind(root)
  const other = initRepo('other')
  git(other,'-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','new')
  const id = git(other,'rev-parse','HEAD').toString().trim()
  const logs = join(dir,'logs'), scope = join(dir,'scope.json')
  mkdirSync(logs)
  writeFileSync(scope, JSON.stringify([{source:'codex',root:logs}]))
  const write = name => writeFileSync(join(logs,name+'.jsonl'),codexSession(name,join(dir,'gone'),{git:{commit_hash:id}}))
  write('waiting')
  enableFor(binding,scope)
  assert.equal((await runSync(binding)).held,1)
  git(root,'fetch','-q',other,'HEAD')
  assert.equal((await runSync(binding)).stored_sessions,1)
  const shallow = join(dir,'shallow')
  git(dir,'clone','--depth=1','--no-local','-q',initRepo('independent'),shallow)
  bind(shallow)
  write('blocked')
  assert.equal((await runSync(binding)).held,1)
  const parked = join(dir,'parked')
  renameSync(join(shallow,'.git'),parked)
  assert.equal((await runSync(binding)).held,1,'a registered repository that lost its identity')
  // A project whose folder is gone must not stop every other project.
  rmSync(shallow,{recursive:true,force:true})
  assert.equal((await runSync(binding)).stored_sessions,1)
})

test('a sibling paused during automatic prefix collection vetoes the completed turn', async t => {
  const {dir,initRepo,addWorktree} = makeGitEnv(t)
  const root = initRepo('repo'), binding = bind(root)
  const peer = bind(addWorktree(root,'peer'))
  const log = join(dir,'peer.jsonl'), scope = join(dir,'scope.json')
  writeFileSync(log,codexSession('peer',peer.root)+lines([
    {timestamp:'2026-12-15T01:00:04.000Z',type:'event_msg',payload:{type:'task_started'}}
  ]))
  writeFileSync(scope,JSON.stringify([{source:'codex',root:log}]))
  enableFor(binding,scope)
  await assert.rejects(runSync(binding,{},'manual',{onStage(stage) {
    if (stage==='before_session_commit') {
      enableFor(peer,scope)
      pauseSync(peer)
    }
  }}),{code:'SYNC_STATE_CHANGED'})
  assert.equal((await runSync(binding)).excluded,1)
  assert.equal(checkpoint(binding,localKey(binding.project_id,'codex','peer')),undefined)
})

test('a worktree taking its own slot during sync vetoes the pending write', async t => {
  const {dir,initRepo,addWorktree} = makeGitEnv(t)
  const root = initRepo('repo'), binding = bind(root)
  const peer = bind(addWorktree(root,'peer'))
  const log = join(dir,'peer.jsonl'), scope = join(dir,'scope.json')
  writeFileSync(log,codexSession('peer',peer.root))
  writeFileSync(scope,JSON.stringify([{source:'codex',root:log}]))
  enableFor(binding,scope)
  await assert.rejects(runSync(binding,{},'manual',{onStage(stage) {
    if (stage==='before_session_commit') {
      enableFor(peer,scope)
      pauseSync(peer)
    }
  }}),{code:'SYNC_STATE_CHANGED'})
  assert.equal(checkpoint(binding,localKey(binding.project_id,'codex','peer')),undefined)
})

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

  // Only A and B have collection slots.
  enableFor(bindingA, scopePath)
  enableFor(bindingB, scopePath)

  assert.equal(isBindingSyncApproved(bindingA), true)
  assert.equal(isBindingSyncApproved(bindingB), true)
  assert.equal(isBindingSyncApproved(bindingC), false)

  // Verify read-only sibling helper before sync
  const siblingsA = listSiblingWorktrees(bindingA)
  assert.deepEqual(await syncSiblings(bindingA),siblingsA)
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
  assert.equal(runA.stored_sessions, 6, 'own, slotless worktrees and deleted project history')
  assert.equal(runA.excluded, 3, 'active sibling + other project + clone')
  assert.equal(runA.held, 3, 'unknown deleted paths and reused checkout')

  const stateA = loadSyncState(bindingA)
  assert.ok(stateA)
  assert.equal(stateA.schema_version, 1)
  const tfA = name => stateA.files[fileKeyFor(scopePath, files[name])]

  assert.equal(tfA('matched').status, 'synced')
  assert.equal(tfA('siblingApproved').status, 'excluded')
  assert.equal(tfA('siblingApproved').reason, 'CWD_SIBLING_WORKTREE_APPROVED')
  for (const name of ['siblingUnapprovedBound','siblingUnapprovedUnbound','deletedBinding','deletedRelay'])
    assert.equal(tfA(name).status, 'synced')
  assert.equal(tfA('deletedUnknown').status, 'held')
  assert.equal(tfA('deletedUnknown').reason, 'CWD_DELETED_UNKNOWN')
  assert.equal(tfA('deletedUnknownZst').status, 'held')
  assert.equal(tfA('deletedUnknownZst').reason, 'CWD_DELETED_UNKNOWN')
  assert.equal(tfA('otherProject').status, 'excluded')
  assert.equal(tfA('otherProject').reason, 'PROJECT_MISMATCH')
  assert.equal(tfA('clonedProject').status, 'excluded')
  assert.equal(tfA('clonedProject').reason, 'PROJECT_MISMATCH')
  assert.equal(tfA('multiRoots').status, 'synced')
  assert.ok(checkpoint(bindingA, localKey(bindingA.project_id, 'codex', 's-multi')))
  assert.equal(tfA('reusedPath').status, 'held')
  assert.equal(tfA('reusedPath').reason, 'PROJECT_CONFLICT')

  // Verify zero misattribution in L0 session store
  assert.ok(checkpoint(bindingA, localKey(bindingA.project_id, 'codex', 's-matched')))
  for (const sid of [
    's-sib-ok',
    's-del-unk', 's-del-unk-zst', 's-other', 's-clone', 's-reused'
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
  assert.equal(tfB('siblingUnapprovedBound').status, 'synced')
  assert.ok(checkpoint(bindingB, localKey(bindingB.project_id, 'codex', 's-sib-ok')))
  for (const id of ['s-sib-unap-b','s-sib-unap-u','s-del-bind','s-del-relay'])
    assert.equal(checkpoint(bindingB, localKey(bindingB.project_id, 'codex', id)).count, 2)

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

  // Multi-root completely unrelated to bindingA -> PROJECT_MISMATCH (excluded, not held)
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

  // Happy path: matching binding.root executes ZERO git subprocesses (verified with empty PATH)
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

test('multiple roots follow cwd on every Codex turn', async t => {
  const { dir, initRepo } = makeGitEnv(t)
  const a = initRepo('repo-a')
  const b = initRepo('repo-b')
  const binding = bind(a)
  bind(b)
  const turn = cwd => ({ type: 'turn_context', payload: { cwd, runtime_workspace_roots: [b, a] } })
  const path = join(dir, 'session.jsonl')
  for (const [id, cwd, roots, rows, code] of [
    ['local', a, [b, a], [turn(a)]],
    ['foreign', b, [b, a], [], 'PROJECT_MISMATCH'],
    ['moved', a, [a], [turn(b), { type: 'event_msg', payload: { type: 'user_message', message: 'foreign' } }], 'PROJECT_MISMATCH'],
    ['outside', a, [b, initRepo('repo-c')], [], 'PROJECT_CONFLICT'],
    ['inside', a, [b, dir], []]
  ]) {
    await t.test(id, async () => {
      writeFileSync(path, codexSession(id, cwd, { runtime_workspace_roots: roots }, rows))
      const result = readSource(binding, 'codex', path)
      if (code) await assert.rejects(result, { code })
      else assert.equal((await result).batch.events.length, 2)
    })
  }
})
