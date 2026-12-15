import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, {
  appendFileSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import { Fault } from '../dist/domain/records.js'
import { localKey } from '../dist/domain/session.js'
import { bind } from '../dist/store/bindings.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import {
  approveAgyConversations, listAgyConversations, revokeAgyConversations
} from '../dist/adapters/sessions/agy-onboarding.js'
import { batchSources } from '../dist/adapters/sessions/batch.js'
import { decideCollection } from '../dist/adapters/sessions/decision.js'
import { migrateSource } from '../dist/adapters/sessions/read.js'
import { diagnoseSchedule, inspectSchedule, scheduleSync } from '../dist/adapters/sessions/schedule.js'
import { enableSync, runSync, syncSource, syncStatus } from '../dist/adapters/sessions/sync.js'
import { loadSyncState } from '../dist/adapters/sessions/sync-state.js'
import { childKey } from '../dist/adapters/sessions/transcript.js'
import { agyScope } from './fixtures/agy-scope.mjs'
import { agyCases, conversationId } from './fixtures/agy.mjs'
import { fixture as adapterFixture, lines } from './fixtures/session-adapters.mjs'
import { threeHosts } from './fixtures/three-hosts.mjs'

const cliEntry = resolve('dist/cli/main.js')

const LIVE_WINDOWS_SCHEDULER_EXECUTION = 'NOT_RUN'

// Isolated in-memory Task Scheduler simulator matching schedule.ts PowerShell semantics.
// Never touches live Windows Task Scheduler or live user approvals.
class FakeOsScheduler {
  constructor() {
    this.tasks = new Map()
    this.failNextOp = null
  }

  seedExternalTask(name, spec) {
    this.tasks.set(name, { ...spec, external: true })
  }

  matchesPlan(task, plan) {
    return (
      task.program === plan.program &&
      task.args === plan.args &&
      task.cwd === plan.cwd &&
      task.runLevel === 'Limited' &&
      task.user === 'current_user'
    )
  }

  inspect = (plan) => {
    const task = this.tasks.get(plan.name)
    if (!task) return { registration: 'missing' }
    if (!this.matchesPlan(task, plan)) return { registration: 'conflict' }
    return {
      registration: 'matched',
      state: task.state ?? 'Ready',
      last_run_at: task.last_run_at ?? null,
      result: task.result ?? 0
    }
  }

  execute = (op, plan) => {
    if (this.failNextOp && (!this.failNextOp.op || this.failNextOp.op === op)) {
      const code = this.failNextOp.code
      this.failNextOp = null
      throw new Fault(code, 3)
    }
    const existing = this.tasks.get(plan.name)
    if (existing && !this.matchesPlan(existing, plan)) {
      throw new Fault('CONFLICT', 3)
    }
    if (op === 'unschedule') {
      if (existing) this.tasks.delete(plan.name)
      return
    }
    if (op === 'schedule') {
      if (existing) throw new Fault('CONFLICT', 3)
      this.tasks.set(plan.name, {
        program: plan.program,
        args: plan.args,
        cwd: plan.cwd,
        runLevel: 'Limited',
        user: 'current_user',
        state: 'Ready',
        last_run_at: null,
        result: 0,
        external: false
      })
    }
  }
}

function runCli(cwd, home, args, expectedExit = 0) {
  const env = { ...process.env, MOONSHOT_MEMORY_HOME: home }
  delete env.MOONSHOT_MEMORY_BINDING
  const res = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 10000
  })
  assert.equal(res.status, expectedExit, `args=${args.join(' ')}\nstdout=${res.stdout}\nstderr=${res.stderr}`)
  return JSON.parse(res.stdout)
}

function writeAgyTranscript(rootDir, convId, content) {
  const filePath = join(rootDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  return filePath
}

test('AGY list reads 0 transcript bytes and rejects symlinks, junctions, hardlinks, store paths, and malformed paths', async t => {
  const { temp, home, root, binding, manifest, save, copy } = agyScope(t)
  const cli = copy('agy_cli')
  const app = copy('agy_app')
  const secondId = '11111111-2222-4333-8444-555555555555'
  const thirdId = '22222222-3333-4444-8555-666666666666'
  const linkId = '33333333-4444-4555-8666-777777777777'
  const hardlinkId = '44444444-5555-4666-8777-888888888888'

  const canary = 'CANARY_SECRET_BODY_DO_NOT_READ'
  const canaryBody = cli.cases.pair.replace('정렬 순서를 확인합니다.', canary)
  cli.review(canaryBody)
  const secondPath = writeAgyTranscript(cli.entry.root, secondId, canaryBody)

  // Add a second binding for the same project to test other_binding classification
  const otherCheckout = join(temp, 'other-checkout')
  mkdirSync(otherCheckout)
  const otherBinding = bind(otherCheckout, binding.project_id)
  writeAgyTranscript(cli.entry.root, thirdId, canaryBody)

  // Add a symlink/junction conversation directory under brain/
  const externalConvTarget = join(temp, 'external-conv')
  mkdirSync(join(externalConvTarget, '.system_generated', 'logs'), { recursive: true })
  writeFileSync(join(externalConvTarget, '.system_generated', 'logs', 'transcript.jsonl'), canaryBody)
  symlinkSync(
    externalConvTarget,
    join(cli.entry.root, 'brain', linkId),
    process.platform === 'win32' ? 'junction' : 'dir'
  )

  // Add a hardlinked transcript.jsonl
  const hardlinkPath = writeAgyTranscript(cli.entry.root, hardlinkId, canaryBody)
  linkSync(hardlinkPath, join(temp, 'hardlink-alias.jsonl'))

  // Add a malformed non-UUID folder under brain/
  mkdirSync(join(cli.entry.root, 'brain', 'not-a-valid-uuid'), { recursive: true })

  save([
    {
      source: 'agy_cli',
      root: cli.entry.root,
      conversations: [
        { conversation_id: conversationId, project_id: binding.project_id, binding_id: binding.binding_id },
        { conversation_id: thirdId, project_id: binding.project_id, binding_id: otherBinding.binding_id }
      ]
    },
    {
      source: 'agy_app',
      root: app.entry.root,
      conversations: []
    }
  ])

  // Instrument fs reads to prove 0 bytes of any transcript.jsonl are ever opened or read
  const transcriptReads = []
  const origReadFileSync = fs.readFileSync
  const origOpenSync = fs.openSync
  const origPromisesOpen = fs.promises.open
  const spyRead = t.mock.method(fs, 'readFileSync', function (p, ...rest) {
    if (String(p).endsWith('transcript.jsonl')) transcriptReads.push(String(p))
    return origReadFileSync.call(fs, p, ...rest)
  })
  const spyOpenSync = t.mock.method(fs, 'openSync', function (p, ...rest) {
    if (String(p).endsWith('transcript.jsonl')) transcriptReads.push(String(p))
    return origOpenSync.call(fs, p, ...rest)
  })
  const spyPromisesOpen = t.mock.method(fs.promises, 'open', function (p, ...rest) {
    if (String(p).endsWith('transcript.jsonl')) transcriptReads.push(String(p))
    return origPromisesOpen.call(fs.promises, p, ...rest)
  })
  syncBuiltinESMExports()

  try {
    const listed = listAgyConversations(binding, { manifest })
    assert.equal(listed.status, 'listed')
    assert.equal(listed.read_bytes, 0)
    assert.equal(transcriptReads.length, 0)
    assert.doesNotMatch(JSON.stringify(listed), new RegExp(`${canary}|transcript\\.jsonl|verified_finals`))

    const cliConvs = listed.conversations.filter(c => c.source === 'agy_cli')
    assert.deepEqual(
      cliConvs.map(c => [c.conversation_id, c.approval]),
      [
        [secondId, 'unapproved'],
        [thirdId, 'other_binding'],
        [conversationId, 'approved']
      ]
    )
    assert.equal(cliConvs.find(c => c.conversation_id === secondId).bytes, Buffer.byteLength(canaryBody))

    const appConvs = listed.conversations.filter(c => c.source === 'agy_app')
    assert.deepEqual(appConvs.map(c => [c.conversation_id, c.approval]), [[conversationId, 'unapproved']])

    // Rejected entries: symlink/junction, hardlink, and malformed non-UUID folder
    assert.ok(listed.rejected.some(r => r.conversation_id === linkId && r.reason === 'UNSAFE_SOURCE'))
    assert.ok(listed.rejected.some(r => r.conversation_id === hardlinkId && r.reason === 'UNSAFE_SOURCE'))
    assert.ok(listed.rejected.some(r => r.conversation_id === undefined && r.reason === 'UNSUPPORTED_SOURCE'))

    // Attempting to approve symlink/junction or hardlink must fail with UNSAFE_SOURCE (0 bytes read)
    assert.throws(
      () => approveAgyConversations(binding, manifest, [linkId], { target: 'agy_cli' }),
      err => err instanceof Fault && err.code === 'UNSAFE_SOURCE'
    )
    assert.throws(
      () => approveAgyConversations(binding, manifest, [hardlinkId], { target: 'agy_cli' }),
      err => err instanceof Fault && err.code === 'UNSAFE_SOURCE'
    )
    assert.equal(transcriptReads.length, 0)

    // Root-level rejections: junction product root, store-internal root, malformed product name/path
    const aliasRoot = join(temp, 'alias-root', 'antigravity-cli')
    mkdirSync(dirname(aliasRoot), { recursive: true })
    symlinkSync(cli.entry.root, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir')
    assert.throws(
      () => listAgyConversations(binding, { target: 'agy_cli', root: aliasRoot }),
      err => err instanceof Fault && err.code === 'UNSAFE_SOURCE'
    )

    const storeAgyRoot = join(home, 'antigravity-cli')
    writeAgyTranscript(storeAgyRoot, secondId, canaryBody)
    assert.throws(
      () => listAgyConversations(binding, { target: 'agy_cli', root: storeAgyRoot }),
      err => err instanceof Fault && err.code === 'UNSAFE_SOURCE'
    )

    assert.throws(
      () => listAgyConversations(binding, { target: 'agy_cli', root: cli.entry.root.replace('antigravity-cli', 'ANTIGRAVITY-CLI') }),
      err => err instanceof Fault && err.code === 'UNSUPPORTED_SOURCE'
    )
    assert.throws(
      () => listAgyConversations(binding, { target: 'agy_app', root: cli.entry.root }),
      err => err instanceof Fault && err.code === 'UNSUPPORTED_SOURCE'
    )
    assert.throws(
      () => listAgyConversations(binding, { target: 'agy_cli', root: join(dirname(secondPath), 'other.jsonl') }),
      err => err instanceof Fault && err.code === 'UNSUPPORTED_SOURCE'
    )
    assert.equal(transcriptReads.length, 0)
  } finally {
    spyRead.mock.restore()
    spyOpenSync.mock.restore()
    spyPromisesOpen.mock.restore()
    syncBuiltinESMExports()
  }

  // CLI list & validation checks
  const cliListed = runCli(root, home, ['session', 'agy', 'list', '--source', manifest, '--target', 'agy_cli'])
  assert.equal(cliListed.status, 'listed')
  assert.equal(cliListed.read_bytes, 0)
  assert.doesNotMatch(JSON.stringify(cliListed), new RegExp(`${canary}|transcript\\.jsonl|verified_finals`))

  // Non-agy session subcommands must still reject --target and --root
  assert.equal(runCli(root, home, ['session', 'sync', 'status', '--target', 'agy_cli'], 2).code, 'INVALID_INPUT')
  assert.equal(runCli(root, home, ['session', 'batch', '--source', manifest, '--root', cli.entry.root, '--dry-run'], 2).code, 'INVALID_INPUT')
  assert.equal(runCli(root, home, ['session', 'agy', 'approve', '--source', manifest, '--ids', secondId], 2).code, 'INVALID_INPUT')
  assert.equal(runCli(root, home, ['session', 'agy', 'approve', '--source', manifest, '--ids', secondId, '--dry-run', '--apply', 'deadbeef'], 2).code, 'INVALID_INPUT')
  assert.equal(runCli(root, home, ['session', 'agy', 'revoke', '--source', manifest, '--ids', conversationId, '--root', cli.entry.root, '--dry-run'], 2).code, 'INVALID_INPUT')
})

test('AGY approve/revoke enforce --dry-run + --apply digest, emit v2 conversations only, and protect legacy/foreign bindings', t => {
  const { temp, home, root, binding, manifest, save, copy } = agyScope(t)
  const cli = copy('agy_cli')
  const secondId = '11111111-2222-4333-8444-555555555555'
  writeAgyTranscript(cli.entry.root, secondId, cli.cases.pair)

  const otherCheckout = join(temp, 'foreign-checkout')
  mkdirSync(otherCheckout)
  const otherBinding = bind(otherCheckout)

  // Legacy manifest with verified_finals on two conversations
  save([{
    source: 'agy_cli',
    root: cli.entry.root,
    conversations: [
      {
        conversation_id: conversationId,
        project_id: binding.project_id,
        binding_id: binding.binding_id,
        verified_finals: ['a'.repeat(64)]
      },
      {
        conversation_id: secondId,
        project_id: binding.project_id,
        binding_id: binding.binding_id,
        verified_finals: ['b'.repeat(64)]
      }
    ]
  }])

  // Approving only one while another legacy conversation remains must fail closed (never silently strip verified_finals)
  assert.throws(
    () => approveAgyConversations(binding, manifest, [conversationId]),
    err => err instanceof Fault && err.code === 'AGY_REAPPROVAL_REQUIRED'
  )

  // Revoking one legacy entry preserves verified_finals on the unreviewed sibling
  const revokeOnePlan = revokeAgyConversations(binding, manifest, [secondId])
  assert.equal(revokeOnePlan.status, 'preview')
  assert.throws(() => revokeAgyConversations(binding, manifest, [secondId], { apply: 'wrong-digest' }), { code: 'CONFLICT' })
  revokeAgyConversations(binding, manifest, [secondId], { apply: revokeOnePlan.digest })
  const afterPartialRevoke = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.equal(afterPartialRevoke[0].conversations.length, 1)
  assert.deepEqual(afterPartialRevoke[0].conversations[0].verified_finals, ['a'.repeat(64)])

  // Explicitly approving remaining conversation under v2 writes clean v2 entry with NO verified_finals
  const upgradePlan = approveAgyConversations(binding, manifest, [conversationId])
  assert.equal(upgradePlan.status, 'preview')
  assert.deepEqual(upgradePlan.added, [conversationId])
  const upgradeApplied = approveAgyConversations(binding, manifest, [conversationId], { apply: upgradePlan.digest })
  assert.equal(upgradeApplied.status, 'applied')
  const upgradedManifestRaw = readFileSync(manifest, 'utf8')
  assert.doesNotMatch(upgradedManifestRaw, /verified_finals/)
  const upgradedManifest = JSON.parse(upgradedManifestRaw)
  assert.deepEqual(upgradedManifest[0].conversations, [{
    conversation_id: conversationId,
    project_id: binding.project_id,
    binding_id: binding.binding_id
  }])

  // CLI dry-run + apply for approve & revoke on secondId
  const cliApprovePreview = runCli(root, home, [
    'session', 'agy', 'approve', '--source', manifest, '--ids', secondId, '--dry-run'
  ])
  assert.equal(cliApprovePreview.status, 'preview')
  assert.equal(cliApprovePreview.read_bytes, 0)
  assert.deepEqual(cliApprovePreview.added, [secondId])
  // Manifest unchanged after --dry-run
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8'))[0].conversations.length, 1)

  const cliApproveApply = runCli(root, home, [
    'session', 'agy', 'approve', '--source', manifest, '--ids', secondId, '--apply', cliApprovePreview.digest
  ])
  assert.equal(cliApproveApply.status, 'applied')
  assert.equal(cliApproveApply.conversations_after, 2)
  assert.doesNotMatch(readFileSync(manifest, 'utf8'), /verified_finals/)

  // Foreign binding cannot approve or revoke conversations belonging to this binding
  assert.throws(
    () => approveAgyConversations(otherBinding, manifest, [conversationId]),
    err => err instanceof Fault && err.code === 'PROJECT_MISMATCH'
  )
  assert.throws(
    () => revokeAgyConversations(otherBinding, manifest, [conversationId]),
    err => err instanceof Fault && err.code === 'PROJECT_MISMATCH'
  )

  // CLI revoke dry-run + apply
  const cliRevokePreview = runCli(root, home, [
    'session', 'agy', 'revoke', '--source', manifest, '--ids', secondId, '--dry-run'
  ])
  assert.equal(cliRevokePreview.status, 'preview')
  assert.deepEqual(cliRevokePreview.removed, [secondId])
  const cliRevokeApply = runCli(root, home, [
    'session', 'agy', 'revoke', '--source', manifest, '--ids', secondId, '--apply', cliRevokePreview.digest
  ])
  assert.equal(cliRevokeApply.status, 'applied')
  assert.equal(cliRevokeApply.conversations_after, 1)
})

for (const source of ['agy_cli', 'agy_app']) {
  test(`${source} full 9-step approval & revocation schedule lifecycle with isolated OS adapter (live Windows execution: ${LIVE_WINDOWS_SCHEDULER_EXECUTION})`, async t => {
    const { temp, root, binding, manifest, save, copy, key } = agyScope(t)
    const { entries: baseEntries } = threeHosts(temp, root, 'lifecycle-9step')
    const codexOnly = baseEntries.filter(e => e.source === 'codex')
    const agy = copy(source)
    const osScheduler = new FakeOsScheduler()

    // Initial state: codex + unapproved AGY entry (conversations: []), enabled and scheduled (matched)
    save([...codexOnly, { source, root: agy.entry.root, conversations: [] }])
    const initEnable = enableSync(binding, manifest)
    assert.equal(initEnable.schedule_reset_warning, false)
    enableSync(binding, manifest, initEnable.digest)
    const initSchedPlan = scheduleSync(binding, 'schedule')
    assert.equal(initSchedPlan.execution, 'NOT_RUN')
    scheduleSync(binding, 'schedule', initSchedPlan.digest, osScheduler.execute)
    const initRun = await runSync(binding, {}, 'scheduled')
    assert.equal(initRun.added_events, 2) // codex only
    assert.equal(initRun.sources[source].synced_sessions, 0)
    assert.equal(initRun.sources[source].held_files, 1) // PROJECT_UNKNOWN at 0 bytes

    // --- APPROVAL 9-STEP LIFECYCLE ---
    // Step 1: Diagnose internal schedule & OS task match
    const diag1 = diagnoseSchedule(binding, osScheduler.inspect)
    assert.equal(diag1.aligned, true)
    assert.equal(diag1.internal_approved, true)
    assert.equal(diag1.target_matches, true)
    assert.equal(diag1.os.registration, 'matched')
    assert.equal(diag1.can_unschedule_managed, true)
    assert.equal(diag1.execution, 'NOT_RUN')

    // Step 2: AGY list & approve preview (0-byte transcript reads)
    const listBefore = listAgyConversations(binding, { manifest, target: source })
    assert.equal(listBefore.read_bytes, 0)
    assert.equal(listBefore.conversations.length, 1)
    assert.equal(listBefore.conversations[0].approval, 'unapproved')

    const approvePreview = approveAgyConversations(binding, manifest, [conversationId], { target: source })
    assert.equal(approvePreview.status, 'preview')
    assert.equal(approvePreview.read_bytes, 0)
    assert.deepEqual(approvePreview.added, [conversationId])

    // Step 3: Schedule impact warning on both approve preview and enableSync preview when scheduled
    assert.equal(approvePreview.schedule_reset_warning, true)
    assert.match(approvePreview.schedule_reregister_instructions, /moonmem session sync schedule --dry-run/)

    // Also verify enableSync preview emits schedule_reset_warning: true if manifest changed while scheduled
    const tempChangedManifest = join(temp, 'changed-check.json')
    writeFileSync(tempChangedManifest, JSON.stringify([...codexOnly, agy.entry]))
    const enableWarnPreview = enableSync(binding, tempChangedManifest)
    assert.equal(enableWarnPreview.schedule, false)
    assert.equal(enableWarnPreview.schedule_reset_warning, true)
    assert.match(enableWarnPreview.schedule_reregister_instructions, /moonmem session sync schedule --dry-run/)
    assert.match(enableWarnPreview.schedule_reregister_instructions, /--apply/)

    // Step 4: Explicit matched-only sync unschedule (dry-run + apply)
    const unschedPreview = scheduleSync(binding, 'unschedule')
    assert.equal(unschedPreview.status, 'preview')
    assert.equal(unschedPreview.execution, 'NOT_RUN')
    assert.equal(osScheduler.tasks.size, 1) // still present after dry-run
    const unschedApplied = scheduleSync(binding, 'unschedule', unschedPreview.digest, osScheduler.execute)
    assert.equal(unschedApplied.status, 'unregistered')
    assert.equal(osScheduler.tasks.size, 0)
    const diagAfterUnsched = diagnoseSchedule(binding, osScheduler.inspect)
    assert.equal(diagAfterUnsched.aligned, true)
    assert.equal(diagAfterUnsched.internal_approved, false)
    assert.equal(diagAfterUnsched.os.registration, 'missing')

    // Step 5: Apply manifest change (v2, no verified_finals) & enableSync re-approval (dry-run + apply)
    const approveApplied = approveAgyConversations(binding, manifest, [conversationId], {
      target: source,
      apply: approvePreview.digest
    })
    assert.equal(approveApplied.status, 'applied')
    assert.doesNotMatch(readFileSync(manifest, 'utf8'), /verified_finals/)

    // Old active schedule is gone; running scheduled before enable+schedule must fail
    await assert.rejects(runSync(binding, {}, 'scheduled'), { code: 'SCOPE_CHANGED' })

    const reEnablePreview = enableSync(binding, manifest)
    assert.equal(reEnablePreview.status, 'preview')
    assert.equal(reEnablePreview.schedule, false)
    assert.equal(reEnablePreview.schedule_reset_warning, false)
    assert.deepEqual(reEnablePreview.support_changes, [{ source, access: 'full_reconcile' }])
    enableSync(binding, manifest, reEnablePreview.digest)

    // Step 6: Confirm changed scope & schedule re-registration (dry-run + apply)
    const statusAfterEnable = syncStatus(binding)
    assert.equal(statusAfterEnable.state, 'active')
    assert.equal(statusAfterEnable.approval, 'active')
    assert.equal(statusAfterEnable.blocked[source], undefined)
    assert.equal(statusAfterEnable.schedule.approved, false)

    const reSchedPreview = scheduleSync(binding, 'schedule')
    assert.equal(reSchedPreview.status, 'preview')
    assert.equal(reSchedPreview.scope_digest, statusAfterEnable.scope_digest)
    assert.equal(reSchedPreview.execution, 'NOT_RUN')
    const reSchedApplied = scheduleSync(binding, 'schedule', reSchedPreview.digest, osScheduler.execute)
    assert.equal(reSchedApplied.status, 'registered')
    assert.equal(reSchedApplied.execution, 'NOT_RUN')

    // Step 7: Verify OS / internal alignment
    const diagAligned = diagnoseSchedule(binding, osScheduler.inspect)
    assert.equal(diagAligned.aligned, true)
    assert.equal(diagAligned.internal_approved, true)
    assert.equal(diagAligned.target_matches, true)
    assert.equal(diagAligned.os.registration, 'matched')

    // Step 8: Next scheduled run succeeds & re-run produces 0 duplicates
    const schedRun1 = await runSync(binding, {}, 'scheduled')
    assert.equal(schedRun1.status, 'synced')
    assert.equal(schedRun1.added_events, 2)
    assert.equal(schedRun1.sources[source].synced_sessions, 1)
    assert.equal(showSession(binding, key).events.length, 2)

    const schedRun2 = await runSync(binding, {}, 'scheduled')
    assert.equal(schedRun2.added_events, 0)
    assert.equal(showSession(binding, key).events.length, 2)

    // --- Step 9: REVOCATION 9-STEP LIFECYCLE + 0-BYTE RE-BLOCK VERIFICATION ---
    assert.equal(diagnoseSchedule(binding, osScheduler.inspect).aligned, true)

    const revokePreview = revokeAgyConversations(binding, manifest, [conversationId], { target: source })
    assert.equal(revokePreview.status, 'preview')
    assert.equal(revokePreview.read_bytes, 0)
    assert.equal(revokePreview.schedule_reset_warning, true)
    assert.deepEqual(revokePreview.removed, [conversationId])

    const revUnschedPlan = scheduleSync(binding, 'unschedule')
    scheduleSync(binding, 'unschedule', revUnschedPlan.digest, osScheduler.execute)
    assert.equal(osScheduler.tasks.size, 0)

    const revokeApplied = revokeAgyConversations(binding, manifest, [conversationId], {
      target: source,
      apply: revokePreview.digest
    })
    assert.equal(revokeApplied.status, 'applied')
    assert.equal(revokeApplied.conversations_after, 0)

    const revEnablePlan = enableSync(binding, manifest)
    assert.equal(revEnablePlan.schedule_reset_warning, false)
    enableSync(binding, manifest, revEnablePlan.digest)

    const revSchedPlan = scheduleSync(binding, 'schedule')
    scheduleSync(binding, 'schedule', revSchedPlan.digest, osScheduler.execute)
    assert.equal(diagnoseSchedule(binding, osScheduler.inspect).aligned, true)

    // Append new AGY messages after revocation and prove scheduled run reads 0 bytes from AGY
    agy.review(agy.cases.repeated)
    const postRevokeRun = await runSync(binding, {}, 'scheduled')
    assert.equal(postRevokeRun.added_events, 0)
    assert.equal(postRevokeRun.metrics.read_bytes, 0)
    assert.equal(postRevokeRun.metrics.full_reads, 0)
    assert.equal(postRevokeRun.sources[source].synced_sessions, 0)
    assert.equal(postRevokeRun.sources[source].held_files, 1)
    assert.equal(postRevokeRun.sources[source].last_error, 'PROJECT_UNKNOWN')
    // Previously stored events remain untouched; no new events leaked after revocation
    assert.equal(showSession(binding, key).events.length, 2)
    // Re-run after revocation also reads 0 bytes with 0 duplicates
    const postRevokeRerun = await runSync(binding, {}, 'scheduled')
    assert.equal(postRevokeRerun.added_events, 0)
    assert.equal(postRevokeRerun.metrics.read_bytes, 0)
    assert.equal(LIVE_WINDOWS_SCHEDULER_EXECUTION, 'NOT_RUN')
  })
}

test('conflicting and external OS scheduled tasks are never touched and mid-flow failures recover without auto-restoring revoked consent', async t => {
  const { temp, root, binding, manifest, save, copy } = agyScope(t)
  const { entries: baseEntries } = threeHosts(temp, root, 'failure-recovery')
  const codexOnly = baseEntries.filter(e => e.source === 'codex')
  const agy = copy('agy_cli')
  const osScheduler = new FakeOsScheduler()

  // Seed an unrelated external OS task that must remain untouched throughout every operation
  osScheduler.seedExternalTask('ExternalUserBackup', {
    program: 'C:\\Tools\\backup.exe',
    args: '--nightly',
    cwd: 'C:\\Tools',
    runLevel: 'Limited',
    user: 'current_user'
  })

  // --- Case A: Conflicting OS task at Moonmem-<binding_id> ---
  save(codexOnly)
  enableSync(binding, manifest, enableSync(binding, manifest).digest)
  const taskName = 'Moonmem-' + binding.binding_id
  const conflictingSpec = {
    program: 'C:\\External\\other.exe',
    args: '--foreign',
    cwd: 'C:\\External',
    runLevel: 'Limited',
    user: 'current_user'
  }
  osScheduler.seedExternalTask(taskName, conflictingSpec)

  const conflictDiag = diagnoseSchedule(binding, osScheduler.inspect)
  assert.equal(conflictDiag.os.registration, 'conflict')
  assert.equal(conflictDiag.aligned, false)
  assert.equal(conflictDiag.can_unschedule_managed, false)

  const beforeStateRaw = JSON.stringify(loadSyncState(binding))
  const conflictSchedPlan = scheduleSync(binding, 'schedule')
  assert.throws(
    () => scheduleSync(binding, 'schedule', conflictSchedPlan.digest, osScheduler.execute),
    err => err instanceof Fault && err.code === 'CONFLICT' && err.exit === 3
  )
  assert.deepEqual(osScheduler.tasks.get(taskName), { ...conflictingSpec, external: true })
  assert.ok(osScheduler.tasks.has('ExternalUserBackup'))
  assert.equal(JSON.stringify(loadSyncState(binding)), beforeStateRaw)

  // Even when internal state has a schedule record, unschedule must fail closed on a conflicting OS task without mutating sync-state.json
  const cleanScheduler = new FakeOsScheduler()
  scheduleSync(binding, 'schedule', scheduleSync(binding, 'schedule').digest, cleanScheduler.execute)
  const stateWithSchedule = JSON.stringify(loadSyncState(binding))
  const conflictUnschedPlan = scheduleSync(binding, 'unschedule')
  assert.throws(
    () => scheduleSync(binding, 'unschedule', conflictUnschedPlan.digest, osScheduler.execute),
    err => err instanceof Fault && err.code === 'CONFLICT' && err.exit === 3
  )
  assert.deepEqual(osScheduler.tasks.get(taskName), { ...conflictingSpec, external: true })
  assert.ok(osScheduler.tasks.has('ExternalUserBackup'))
  assert.equal(JSON.stringify(loadSyncState(binding)), stateWithSchedule)

  // Remove the conflicting task to proceed with managed recovery tests (keeping ExternalUserBackup intact)
  osScheduler.tasks.delete(taskName)
  // Align cleanScheduler state into osScheduler
  osScheduler.tasks.set(taskName, cleanScheduler.tasks.get(taskName))
  assert.equal(diagnoseSchedule(binding, osScheduler.inspect).aligned, true)

  // --- Case B: Mid-flow failure during AGY approval -> re-diagnose & restore prior scope/schedule ---
  const priorManifestBytes = readFileSync(manifest, 'utf8')
  const unschedB = scheduleSync(binding, 'unschedule')
  scheduleSync(binding, 'unschedule', unschedB.digest, osScheduler.execute)

  const addAgyPlan = approveAgyConversations(binding, manifest, [conversationId], {
    target: 'agy_cli',
    root: agy.entry.root
  })
  approveAgyConversations(binding, manifest, [conversationId], {
    target: 'agy_cli',
    root: agy.entry.root,
    apply: addAgyPlan.digest
  })
  enableSync(binding, manifest, enableSync(binding, manifest).digest)

  // Simulate OS scheduler outage when trying to re-register schedule
  osScheduler.failNextOp = { op: 'schedule', code: 'SCHEDULER_UNAVAILABLE' }
  const failSchedPlan = scheduleSync(binding, 'schedule')
  assert.throws(
    () => scheduleSync(binding, 'schedule', failSchedPlan.digest, osScheduler.execute),
    err => err instanceof Fault && err.code === 'SCHEDULER_UNAVAILABLE' && err.exit === 3
  )

  // Re-diagnose state after failure
  const diagAfterFailB = diagnoseSchedule(binding, osScheduler.inspect)
  assert.equal(diagAfterFailB.internal_approved, false)
  assert.equal(diagAfterFailB.os.registration, 'missing')
  assert.equal(syncStatus(binding).state, 'active')

  // Restore prior scope & schedule
  writeFileSync(manifest, priorManifestBytes)
  enableSync(binding, manifest, enableSync(binding, manifest).digest)
  scheduleSync(binding, 'schedule', scheduleSync(binding, 'schedule').digest, osScheduler.execute)
  assert.equal(diagnoseSchedule(binding, osScheduler.inspect).aligned, true)
  assert.equal((await runSync(binding, {}, 'scheduled')).added_events, 2) // codex only, AGY not in scope

  // --- Case C: Mid-flow failure during revocation -> NEVER auto-restore revoked AGY consent ---
  // First bring AGY online cleanly
  scheduleSync(binding, 'unschedule', scheduleSync(binding, 'unschedule').digest, osScheduler.execute)
  save([...codexOnly, agy.entry])
  enableSync(binding, manifest, enableSync(binding, manifest).digest)
  scheduleSync(binding, 'schedule', scheduleSync(binding, 'schedule').digest, osScheduler.execute)
  assert.equal((await runSync(binding, {}, 'scheduled')).sources.agy_cli.synced_sessions, 1)

  // Now begin revocation: unschedule -> revoke manifest -> fail BEFORE enableSync
  scheduleSync(binding, 'unschedule', scheduleSync(binding, 'unschedule').digest, osScheduler.execute)
  const revPlan = revokeAgyConversations(binding, manifest, [conversationId], { target: 'agy_cli' })
  revokeAgyConversations(binding, manifest, [conversationId], { target: 'agy_cli', apply: revPlan.digest })

  // Mid-flow interruption before enableSync: re-diagnose detects reapproval_required, manifest stays revoked
  assert.equal(syncStatus(binding).approval, 'reapproval_required')
  await assert.rejects(runSync(binding, {}, 'scheduled'), { code: 'SCOPE_CHANGED' })
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).find(e => e.source === 'agy_cli').conversations, [])

  // Complete enableSync on the revoked manifest (do NOT restore revoked consent), then inject OS-only split state
  enableSync(binding, manifest, enableSync(binding, manifest).digest)
  // Simulate OS schedule succeeding while internal sync-state save fails (orphaned matched OS task)
  const splitPlan = scheduleSync(binding, 'schedule')
  osScheduler.execute('schedule', splitPlan)
  const splitDiag = diagnoseSchedule(binding, osScheduler.inspect)
  assert.equal(splitDiag.internal_approved, false)
  assert.equal(splitDiag.os.registration, 'matched')
  assert.equal(splitDiag.aligned, false)
  assert.equal(splitDiag.can_unschedule_managed, true)

  // Recover from split state: explicitly unschedule orphaned matched OS task, then schedule cleanly
  scheduleSync(binding, 'unschedule', scheduleSync(binding, 'unschedule').digest, osScheduler.execute)
  assert.equal(diagnoseSchedule(binding, osScheduler.inspect).os.registration, 'missing')
  scheduleSync(binding, 'schedule', scheduleSync(binding, 'schedule').digest, osScheduler.execute)
  assert.equal(diagnoseSchedule(binding, osScheduler.inspect).aligned, true)

  // Verify revoked consent was NEVER auto-restored and AGY stays blocked at 0 bytes
  assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')).find(e => e.source === 'agy_cli').conversations, [])
  agy.review(agy.cases.repeated)
  const afterRecoveryRun = await runSync(binding, {}, 'scheduled')
  assert.equal(afterRecoveryRun.added_events, 0)
  assert.equal(afterRecoveryRun.metrics.read_bytes, 0)
  assert.equal(afterRecoveryRun.sources.agy_cli.last_error, 'PROJECT_UNKNOWN')
  // Unrelated external OS task remained untouched across every single step
  assert.ok(osScheduler.tasks.has('ExternalUserBackup'))
})

test('Qwen preserves main conversation completion rules and keeps qwen_subagents under NOT_OBSERVED conservative guard', async t => {
  const { binding, root, temp, file } = adapterFixture(t)
  const qwenDir = join(temp, 'qwen')
  mkdirSync(join(qwenDir, 'subagents'), { recursive: true })
  const baseMs = Date.parse('2026-12-15T05:00:00.000Z')
  const ts = offsetSec => new Date(baseMs + offsetSec * 1000).toISOString()

  // 1. decideCollection contract for qwen main vs qwen_subagents (never applies Claude child rule)
  for (const child of [false, true]) {
    assert.deepEqual(
      decideCollection({
        host: 'qwen',
        child,
        unknownParent: false,
        pendingBytes: 0,
        terminalTurn: false,
        validEventCount: 2,
        hasPriorCursor: true
      }),
      { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'INCOMPLETE_TURN' }
    )
    assert.deepEqual(
      decideCollection({
        host: 'qwen',
        child,
        unknownParent: false,
        pendingBytes: 0,
        terminalTurn: true,
        validEventCount: 2
      }),
      { canStore: true, canAdvanceCursor: true, terminal: true }
    )
  }

  // 2. Qwen main conversation completion rules
  const mainPath = file('qwen/main.jsonl', lines([
    {
      type: 'user',
      uuid: 'qm-u1',
      sessionId: 'qwen-main-1',
      cwd: root,
      provenance: 'real_user',
      timestamp: ts(0),
      message: { role: 'user', parts: [{ text: '질문입니다' }] }
    },
    {
      type: 'assistant',
      uuid: 'qm-call-1',
      sessionId: 'qwen-main-1',
      cwd: root,
      timestamp: ts(1),
      message: {
        role: 'model',
        parts: [
          { text: '도구를 호출합니다' },
          { functionCall: { id: 'qfc-1', name: 'Read', args: {} } }
        ]
      }
    }
  ]))

  // Tool call + text is NOT terminal
  assert.equal((await migrateSource(binding, 'qwen', mainPath)).reason, 'INCOMPLETE_TURN')

  // Thinking-only assistant reply is NOT terminal
  appendFileSync(mainPath, lines([{
    type: 'assistant',
    uuid: 'qm-think-1',
    sessionId: 'qwen-main-1',
    cwd: root,
    timestamp: ts(2),
    message: { role: 'model', parts: [{ thought: true, text: '내부 생각' }] }
  }]))
  assert.equal((await migrateSource(binding, 'qwen', mainPath)).reason, 'INCOMPLETE_TURN')

  // Function response + text (hasResult: true) is NOT terminal
  appendFileSync(mainPath, lines([{
    type: 'assistant',
    uuid: 'qm-res-1',
    sessionId: 'qwen-main-1',
    cwd: root,
    timestamp: ts(3),
    message: {
      role: 'model',
      parts: [
        { functionResponse: { id: 'qfc-1', name: 'Read', response: { ok: true } } },
        { text: '도구 출력 동반 텍스트' }
      ]
    }
  }]))
  assert.equal((await migrateSource(binding, 'qwen', mainPath)).reason, 'INCOMPLETE_TURN')

  // Text-only assistant reply completes the Qwen main turn
  appendFileSync(mainPath, lines([{
    type: 'assistant',
    uuid: 'qm-final-1',
    sessionId: 'qwen-main-1',
    cwd: root,
    timestamp: ts(4),
    message: { role: 'model', parts: [{ text: '최종 답변입니다' }] }
  }]))
  const mainPreview = await migrateSource(binding, 'qwen', mainPath)
  assert.equal(mainPreview.terminal_turn, true)
  assert.ok(mainPreview.added > 0)

  // Image-only / empty-content user turn after completed assistant reply resets terminal_turn to false
  appendFileSync(mainPath, lines([{
    type: 'user',
    uuid: 'qm-img-1',
    sessionId: 'qwen-main-1',
    cwd: root,
    provenance: 'real_user',
    timestamp: ts(5),
    message: { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }
  }]))
  assert.equal((await migrateSource(binding, 'qwen', mainPath)).reason, 'INCOMPLETE_TURN')

  // Next completed model text reply makes it terminal again
  appendFileSync(mainPath, lines([{
    type: 'assistant',
    uuid: 'qm-final-2',
    sessionId: 'qwen-main-1',
    cwd: root,
    timestamp: ts(6),
    message: { role: 'model', parts: [{ text: '이미지 확인 완료' }] }
  }]))

  // 3. qwen_subagents conservative NOT_OBSERVED guard
  const subPath = file('qwen/subagents/qsub-1.jsonl', lines([
    {
      type: 'assistant',
      uuid: 'qs-call-1',
      sessionId: 'qwen-main-1',
      agentId: 'qagent-1',
      isSidechain: true,
      cwd: root,
      timestamp: ts(10),
      message: { role: 'model', parts: [{ functionCall: { id: 'qsfc-1', name: 'Grep', args: {} } }] }
    },
    {
      type: 'user',
      uuid: 'qs-res-1',
      sessionId: 'qwen-main-1',
      agentId: 'qagent-1',
      isSidechain: true,
      cwd: root,
      timestamp: ts(11),
      message: { role: 'user', parts: [{ functionResponse: { id: 'qsfc-1', name: 'Grep', response: { ok: true } } }] }
    }
  ]))
  const subKey = localKey(binding.project_id, 'qwen', childKey('qwen-main-1', 'qagent-1'))

  // Unfinished qwen_subagent is blocked across migrateSource, syncSource, batchSources, and runSync
  assert.equal((await migrateSource(binding, 'qwen', subPath)).reason, 'INCOMPLETE_TURN')
  await assert.rejects(syncSource(binding, 'qwen', subPath, {}), /INCOMPLETE_TURN/)

  const qManifest = file('qwen-scope.json', JSON.stringify([{ source: 'qwen', root: qwenDir }]))
  const qBatch1 = await batchSources(binding, qManifest)
  assert.equal(qBatch1.sources.qwen.new, 1)
  assert.equal(qBatch1.sources.qwen_subagents.partial, 1)
  assert.equal(qBatch1.sources.qwen_subagents.new, 0)

  enableSync(binding, qManifest, enableSync(binding, qManifest).digest)
  const qSync1 = await runSync(binding)
  assert.equal(qSync1.sources.qwen.synced_sessions, 1)
  assert.equal(qSync1.sources.qwen_subagents.synced_sessions, 0)
  assert.equal(qSync1.sources.qwen_subagents.partial_sessions, 1)
  assert.equal(checkpoint(binding, subKey), undefined)

  // Once qwen_subagent emits an actual terminal model reply, it syncs cleanly and replays 0 duplicates
  appendFileSync(subPath, lines([{
    type: 'assistant',
    uuid: 'qs-end-1',
    sessionId: 'qwen-main-1',
    agentId: 'qagent-1',
    isSidechain: true,
    cwd: root,
    timestamp: ts(12),
    message: { role: 'model', parts: [{ text: '서브에이전트 완료 답변' }] }
  }]))
  const qSync2 = await runSync(binding)
  assert.equal(qSync2.sources.qwen_subagents.synced_sessions, 1)
  assert.equal(qSync2.sources.qwen_subagents.partial_sessions, 0)
  assert.equal(checkpoint(binding, subKey)?.count, 3)
  assert.equal((await runSync(binding)).added_events, 0)
})
