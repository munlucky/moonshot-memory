import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check } from '../dist/domain/check.js'
import { localKey } from '../dist/domain/session.js'
import { checkpoint, sessionStatus, showSession } from '../dist/store/sessions.js'
import { rebuildSessions, transaction } from '../dist/store/session-index.js'
import { batchSources, buildReconciliationRows } from '../dist/adapters/sessions/batch.js'
import { decideCollection, resolveTerminalHint, TERMINAL_CONFIRMED_REASON } from '../dist/adapters/sessions/decision.js'
import { discoverEntries } from '../dist/adapters/sessions/discover.js'
import { migrateSource } from '../dist/adapters/sessions/read.js'
import { enableSync, reconcileBoundaries, runSync, syncSource, syncStatus } from '../dist/adapters/sessions/sync.js'
import { buildSyncSummary, loadSyncState, saveSyncState } from '../dist/adapters/sessions/sync-state.js'
import { childKey } from '../dist/adapters/sessions/transcript.js'
import { fixture, lines } from './fixtures/session-adapters.mjs'

function claudeRow(root, extra) {
  return {
    type: 'assistant',
    sessionId: 'parent-main',
    cwd: root,
    timestamp: '2026-12-15T01:00:00.000Z',
    ...extra
  }
}

function claudeSubToolPair(root, sessionId, agentId, taskId, idx, baseMs) {
  const callId = `tc-${idx}`
  const callTs = new Date(baseMs + idx * 2).toISOString()
  const resTs = new Date(baseMs + idx * 2 + 1).toISOString()
  return [
    {
      type: 'assistant',
      uuid: `u-call-${idx}`,
      sessionId,
      agentId,
      isSidechain: true,
      cwd: root,
      task_id: taskId,
      timestamp: callTs,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: callId, name: 'Read', input: { file: `f-${idx}.ts` } }],
        stop_reason: 'tool_use'
      }
    },
    {
      type: 'user',
      uuid: `u-res-${idx}`,
      sessionId,
      agentId,
      isSidechain: true,
      cwd: root,
      task_id: taskId,
      timestamp: resTs,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: callId, content: 'ok', is_error: false }]
      }
    }
  ]
}

test('decideCollection enforces unified collection rules across all hosts and subagent modes', () => {
  // unknownParent always holds regardless of host/child
  for (const host of ['codex', 'claude', 'qwen', 'agy']) {
    assert.deepEqual(
      decideCollection({
        host,
        child: true,
        unknownParent: true,
        pendingBytes: 0,
        terminalTurn: true,
        validEventCount: 3
      }),
      { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'PARENT_UNKNOWN' }
    )
  }

  // AGY contract: pendingBytes holds; otherwise canStore: true, canAdvanceCursor: false, terminal: false
  assert.deepEqual(
    decideCollection({
      host: 'agy',
      child: false,
      unknownParent: false,
      pendingBytes: 5,
      terminalTurn: false,
      validEventCount: 2
    }),
    { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'AGY_INCOMPLETE_TURN' }
  )
  assert.deepEqual(
    decideCollection({
      host: 'agy',
      child: false,
      unknownParent: false,
      pendingBytes: 0,
      terminalTurn: false,
      validEventCount: 2
    }),
    { canStore: true, canAdvanceCursor: false, terminal: false }
  )
  assert.deepEqual(
    decideCollection({
      host: 'agy',
      child: false,
      unknownParent: false,
      pendingBytes: 0,
      terminalTurn: false,
      validEventCount: 0
    }),
    { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'NO_PUBLIC_EVENTS' }
  )

  // pendingBytes > 0 forbids both store and cursor advance even for claude_subagents
  assert.deepEqual(
    decideCollection({
      host: 'claude',
      child: true,
      unknownParent: false,
      pendingBytes: 1,
      terminalTurn: false,
      validEventCount: 2,
      hasPriorCursor: true
    }),
    { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'INCOMPLETE_TURN' }
  )

  // claude_subagents decouples L0 storage from terminalTurn
  assert.deepEqual(
    decideCollection({
      host: 'claude',
      child: true,
      unknownParent: false,
      pendingBytes: 0,
      terminalTurn: false,
      validEventCount: 2
    }),
    { canStore: true, canAdvanceCursor: true, terminal: false }
  )
  assert.deepEqual(
    decideCollection({
      host: 'claude',
      child: true,
      unknownParent: false,
      pendingBytes: 0,
      terminalTurn: true,
      validEventCount: 2
    }),
    { canStore: true, canAdvanceCursor: true, terminal: true }
  )
  // Initial 0 valid events cannot be stored
  assert.deepEqual(
    decideCollection({
      host: 'claude',
      child: true,
      unknownParent: false,
      pendingBytes: 0,
      terminalTurn: false,
      validEventCount: 0,
      hasPriorCursor: false
    }),
    { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'NO_PUBLIC_EVENTS' }
  )
  // Incremental metadata/ignored/duplicate-only chunk advances cursor without L0 store
  assert.deepEqual(
    decideCollection({
      host: 'claude',
      child: true,
      unknownParent: false,
      pendingBytes: 0,
      terminalTurn: false,
      validEventCount: 0,
      hasPriorCursor: true
    }),
    { canStore: false, canAdvanceCursor: true, terminal: false }
  )

  // Other hosts (codex, claude main, qwen main, qwen_subagents) require terminalTurn === true
  for (const [host, child] of [
    ['codex', false],
    ['codex', true],
    ['claude', false],
    ['qwen', false],
    ['qwen', true]
  ]) {
    assert.deepEqual(
      decideCollection({
        host,
        child,
        unknownParent: false,
        pendingBytes: 0,
        terminalTurn: false,
        validEventCount: 2,
        hasPriorCursor: true
      }),
      { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'INCOMPLETE_TURN' },
      `${host} child=${child} must reject non-terminal turn`
    )
    assert.deepEqual(
      decideCollection({
        host,
        child,
        unknownParent: false,
        pendingBytes: 0,
        terminalTurn: true,
        validEventCount: 2
      }),
      { canStore: true, canAdvanceCursor: true, terminal: true }
    )
    assert.deepEqual(
      decideCollection({
        host,
        child,
        unknownParent: false,
        pendingBytes: 0,
        terminalTurn: true,
        validEventCount: 0,
        hasPriorCursor: true
      }),
      { canStore: false, canAdvanceCursor: true, terminal: true }
    )
  }
})

test('resolveTerminalHint enforces AGY false, parser.finished preservation, and snapshot-less Claude child fail-closed', () => {
  // AGY is always false even if synced or observedTerminal is passed
  assert.deepEqual(
    resolveTerminalHint({ host: 'agy', source: 'agy_cli', status: 'synced', observedTerminal: true }),
    { terminal: false, archived: false }
  )

  // parser.finished: false is preserved even when status === 'synced'
  assert.deepEqual(
    resolveTerminalHint({
      host: 'claude',
      source: 'claude_subagents',
      status: 'synced',
      parser: { finished: false, child: true }
    }),
    { terminal: false, archived: false }
  )
  assert.deepEqual(
    resolveTerminalHint({
      host: 'codex',
      source: 'codex_jsonl',
      status: 'synced',
      parser: { finished: false, child: false }
    }),
    { terminal: false, archived: false }
  )

  // Non-synced status always yields terminal: false even if prior parser was finished
  assert.deepEqual(
    resolveTerminalHint({
      host: 'codex',
      source: 'codex_jsonl',
      status: 'partial',
      parser: { finished: true, child: false }
    }),
    { terminal: false, archived: false }
  )

  // Snapshot-less Claude child is false without actual termination evidence (synced alone is not evidence)
  assert.deepEqual(
    resolveTerminalHint({ host: 'claude', source: 'claude_subagents', status: 'synced' }),
    { terminal: false, archived: false }
  )
  assert.deepEqual(
    resolveTerminalHint({ host: 'claude', child: true, status: 'synced' }),
    { terminal: false, archived: false }
  )
  assert.deepEqual(
    resolveTerminalHint({ host: 'claude', child: true, status: 'synced', observedTerminal: true }),
    { terminal: true, archived: false }
  )
  assert.deepEqual(
    resolveTerminalHint({ host: 'claude', child: true, status: 'synced', reason: TERMINAL_CONFIRMED_REASON }),
    { terminal: true, archived: false }
  )

  // Snapshot-less general sessions with guaranteed terminal precondition restore compatibly
  assert.deepEqual(
    resolveTerminalHint({ host: 'codex', source: 'codex_archive_zst', status: 'synced' }),
    { terminal: true, archived: true }
  )
  assert.deepEqual(
    resolveTerminalHint({ host: 'claude', source: 'claude', child: false, status: 'synced' }),
    { terminal: true, archived: false }
  )
  assert.deepEqual(
    resolveTerminalHint({ host: 'qwen', source: 'qwen_subagents', child: true, status: 'synced' }),
    { terminal: true, archived: false }
  )
})

test('paired metadata and other non-transcripts are excluded from batch and sync', async t => {
  const { binding, root, temp, file } = fixture(t)
  const claudeDir = join(temp, 'claude')
  mkdirSync(join(claudeDir, 'subagents'), { recursive: true })

  // 1. Clean workspace with main.jsonl + unfinished subagents/agent-1.jsonl + paired subagents/agent-1.meta.json
  file('claude/main.jsonl', lines([
    claudeRow(root, {
      uuid: 'm-1',
      message: { role: 'assistant', content: [{ type: 'text', text: '메인 완료' }], stop_reason: 'end_turn' }
    })
  ]))
  file('claude/subagents/agent-1.jsonl', lines([
    ...claudeSubToolPair(root, 'parent-main', 'agent-1', 'T-sidecar', 0, Date.parse('2026-12-15T01:00:00.000Z'))
  ]))
  file('claude/subagents/agent-1.meta.json', JSON.stringify({ agentType: 'Explore', finished: false }))

  const manifest = file('scope.json', JSON.stringify([{ source: 'claude', root: claudeDir }]))
  const discovered = discoverEntries([{ source: 'claude', root: claudeDir }])
  const pairedSidecar = discovered.find(c => c.path.endsWith('agent-1.meta.json'))
  assert.ok(pairedSidecar)
  assert.equal(pairedSidecar.sidecar, true)
  assert.equal(pairedSidecar.reason, 'SIDECAR_META_JSON')

  // enableSync excludes sidecar from inventory counts
  const enablePreview = enableSync(binding, manifest)
  assert.equal(enablePreview.inventory.claude.files, 1)
  assert.equal(enablePreview.inventory.claude_subagents.files, 1)

  // batchSources + buildReconciliationRows silently exclude paired sidecar and collect unfinished Claude subagent
  const batchPreview = await batchSources(binding, manifest)
  assert.equal(batchPreview.totals.files, 2)
  assert.equal(batchPreview.totals.unidentified_files, 0)
  assert.equal(batchPreview.totals.held, 0)
  assert.equal(batchPreview.sources.claude_subagents.files, 1)
  assert.equal(batchPreview.sources.claude_subagents.unidentified_files, 0)
  assert.equal(batchPreview.sources.claude_subagents.new, 1)
  const sidecarFileRow = batchPreview.files.find(f => f.reason === 'SIDECAR_META_JSON')
  assert.ok(sidecarFileRow && sidecarFileRow.sidecar === true)
  const recon = buildReconciliationRows(batchPreview)
  assert.equal(recon.sources.claude.remaining_reason, 'NONE')
  assert.equal(recon.sources.claude_subagents.remaining_reason, 'NONE')
  assert.ok(!recon.totals.remaining_reason.includes('SIDECAR_META_JSON'))
  assert.ok(!recon.totals.remaining_reason.includes('UNSUPPORTED_FORMAT'))

  // runSync silently excludes paired sidecar (0 held, 0 held_files, alert_line null)
  enableSync(binding, manifest, enablePreview.digest)
  const synced = await runSync(binding, { now: Date.parse('2026-12-15T01:05:00.000Z') })
  assert.equal(synced.held, 0)
  assert.equal(synced.deferred, 0)
  assert.equal(synced.excluded, 1)
  assert.equal(synced.sources.claude_subagents.files, 1)
  assert.equal(synced.sources.claude_subagents.held_files, 0)
  assert.equal(synced.sources.claude_subagents.synced_sessions, 1)
  const diskState = loadSyncState(binding)
  const trackedSidecar = diskState.files[pairedSidecar.file_key]
  assert.equal(trackedSidecar.status, 'excluded')
  assert.equal(trackedSidecar.reason, 'SIDECAR_META_JSON')
  const summary = buildSyncSummary(syncStatus(binding), 'ready', 0)
  assert.equal(summary.has_held, false)
  assert.equal(summary.alert_line, null)

  // 2. Add orphan .meta.json, main-level .meta.json, other .json, and other extension -> all 4 are excluded
  file('claude/subagents/orphan.meta.json', JSON.stringify({ agentType: 'Explore' }))
  file('claude/main.meta.json', JSON.stringify({ agentType: 'Main' }))
  file('claude/subagents/extra.json', JSON.stringify({ foo: 'bar' }))
  file('claude/subagents/notes.txt', 'plain text')

  const mixedBatch = await batchSources(binding, manifest)
  assert.equal(mixedBatch.totals.unidentified_files, 0)
  assert.equal(
    mixedBatch.files.filter(f => f.sidecar && f.reason === 'UNSUPPORTED_FORMAT').length,
    4
  )

  const mixedSync = await runSync(binding, { now: Date.parse('2026-12-15T01:06:00.000Z') })
  assert.equal(mixedSync.held, 0)
  assert.equal(mixedSync.excluded, 5)
  assert.equal(mixedSync.sources.claude.held_files, 0)
  assert.equal(mixedSync.sources.claude_subagents.held_files, 0)
})

test('incremental zero-event metadata/ignored/duplicate advances cursor without L0 writes while incomplete trailing line and parse errors forbid both', async t => {
  const { binding, root, temp, file } = fixture(t)
  const claudeDir = join(temp, 'claude')
  mkdirSync(join(claudeDir, 'subagents'), { recursive: true })
  const baseMs = Date.parse('2026-12-15T02:00:00.000Z')

  // Case A: initial 0 valid events -> held as NO_PUBLIC_EVENTS, nothing stored in L0
  file('claude/subagents/meta-only.jsonl', lines([
    { type: 'progress', sessionId: 'p0', agentId: 'a0', isSidechain: true, cwd: root, timestamp: new Date(baseMs).toISOString() },
    { type: 'user', isMeta: true, uuid: 'm0', sessionId: 'p0', agentId: 'a0', isSidechain: true, cwd: root,
      timestamp: new Date(baseMs + 1000).toISOString(), message: { role: 'user', content: [{ type: 'text', text: 'meta' }] } }
  ]))

  // Case B: valid initial Claude subagent (unfinished)
  const pair0 = claudeSubToolPair(root, 'parent-inc', 'agent-inc', 'T-inc', 0, baseMs)
  const subPath = file('claude/subagents/agent-inc.jsonl', lines(pair0))
  const subKey = localKey(binding.project_id, 'claude', childKey('parent-inc', 'agent-inc'))

  const manifest = file('scope.json', JSON.stringify([{ source: 'claude', root: claudeDir }]))
  enableSync(binding, manifest, enableSync(binding, manifest).digest)

  const run1 = await runSync(binding, { now: baseMs + 30_000 })
  assert.equal(run1.held, 1) // meta-only.jsonl
  assert.equal(run1.added_events, 2)
  assert.equal(sessionStatus(binding).sessions.length, 1)
  const cp1 = checkpoint(binding, subKey)
  assert.equal(cp1.count, 2)
  assert.equal(cp1.parser.finished, false)
  const pos1 = cp1.cursor.position

  // Case B1: append only verified metadata, ignored row, and exact duplicate -> 0 L0 added, cursor advances
  appendFileSync(subPath, lines([
    { type: 'progress', sessionId: 'parent-inc', agentId: 'agent-inc', isSidechain: true, cwd: root,
      timestamp: new Date(baseMs + 10_000).toISOString() },
    { type: 'system', subtype: 'stop_hook_summary', sessionId: 'parent-inc', agentId: 'agent-inc', isSidechain: true,
      cwd: root, timestamp: new Date(baseMs + 11_000).toISOString() },
    pair0[0]
  ]))
  const run2 = await runSync(binding, { now: baseMs + 40_000 })
  assert.equal(run2.added_events, 0)
  assert.equal(run2.deferred, 0)
  assert.equal(run2.boundaries.recovered, 0)
  const cp2 = checkpoint(binding, subKey)
  assert.equal(cp2.count, 2)
  assert.ok(cp2.cursor.position > pos1, 'cursor must advance across verified metadata/ignored/duplicate lines')
  assert.equal(cp2.parser.finished, false)
  const pos2 = cp2.cursor.position

  // Case B2: append valid line + incomplete trailing line (no newline) -> forbid BOTH store and cursor advance
  const pair1 = claudeSubToolPair(root, 'parent-inc', 'agent-inc', 'T-inc', 1, baseMs + 20_000)
  const fullPair1Bytes = lines(pair1)
  const incompleteTail = Buffer.concat([
    Buffer.from(lines([pair1[0]]), 'utf8'),
    Buffer.from(JSON.stringify(pair1[1]).slice(0, -5), 'utf8')
  ])
  appendFileSync(subPath, incompleteTail)
  const run3 = await runSync(binding, { now: baseMs + 50_000 })
  assert.equal(run3.added_events, 0)
  assert.equal(run3.deferred, 1)
  assert.equal(checkpoint(binding, subKey).count, 2)
  assert.equal(checkpoint(binding, subKey).cursor.position, pos2)

  // Complete the trailing line -> incremental read stores pair1 and advances cursor
  appendFileSync(subPath, JSON.stringify(pair1[1]).slice(-5) + '\n')
  const run4 = await runSync(binding, { now: baseMs + 60_000 })
  assert.equal(run4.added_events, 2)
  assert.equal(run4.deferred, 0)
  assert.equal(run4.metrics.incremental_reads, 1)
  const cp4 = checkpoint(binding, subKey)
  assert.equal(cp4.count, 4)
  assert.equal(cp4.cursor.position, pos2 + Buffer.byteLength(fullPair1Bytes, 'utf8'))
  const pos4 = cp4.cursor.position

  // Case B3: append parse-failing JSON line -> forbid BOTH store and cursor advance
  const goodBytesBeforeBroken = readFileSync(subPath)
  appendFileSync(subPath, '{"type":"assistant", not-valid-json\n')
  const run5 = await runSync(binding, { now: baseMs + 70_000 })
  assert.equal(run5.added_events, 0)
  assert.equal(run5.held, 2) // meta-only.jsonl + broken agent-inc.jsonl
  assert.equal(checkpoint(binding, subKey).count, 4)
  assert.equal(checkpoint(binding, subKey).cursor.position, pos4)

  // Case B4: fix broken tail with valid event -> resumes cleanly from preserved cursor and stores event
  const validAppend = {
    type: 'assistant',
    uuid: 'u-valid-after-fix',
    sessionId: 'parent-inc',
    agentId: 'agent-inc',
    isSidechain: true,
    cwd: root,
    task_id: 'T-inc',
    timestamp: new Date(baseMs + 30_000).toISOString(),
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '중간 진행 메시지' }],
      stop_reason: null
    }
  }
  writeFileSync(subPath, Buffer.concat([goodBytesBeforeBroken, Buffer.from(lines([validAppend]), 'utf8')]))
  const run6 = await runSync(binding, { now: baseMs + 80_000 })
  assert.equal(run6.added_events, 1)
  assert.equal(run6.metrics.incremental_reads, 1)
  assert.equal(run6.boundaries.recovered, 0)
  const cp6 = checkpoint(binding, subKey)
  assert.equal(cp6.count, 5)
  assert.ok(cp6.cursor.position > pos4)
  assert.equal(cp6.parser.finished, false)
  assert.equal(showSession(binding, subKey, 4, 1).events[0].body, '중간 진행 메시지')
})

for (const [label, toolCallCount, expectSnapshot] of [
  ['2048 tool calls (parser snapshot present)', 2048, true],
  ['2049 tool calls (parser snapshot absent)', 2049, false]
]) {
  test(`6-step unfinished Claude subagent regression + real end_turn transition: ${label}`, async t => {
    const { binding, root, temp, file } = fixture(t)
    const claudeDir = join(temp, 'claude')
    mkdirSync(join(claudeDir, 'subagents'), { recursive: true })

    const taskId = `T-sub-${toolCallCount}`
    const sessionId = `parent-${toolCallCount}`
    const agentId = `agent-${toolCallCount}`
    const subKey = localKey(binding.project_id, 'claude', childKey(sessionId, agentId))
    const ev = check(binding, taskId, [], [process.execPath, '-e', 'process.exit(0)'], undefined, `chk-${toolCallCount}`)

    const baseMs = Date.parse('2026-12-15T03:00:00.000Z')
    const rows = [
      {
        type: 'assistant',
        uuid: 'u-intro',
        sessionId,
        agentId,
        isSidechain: true,
        cwd: root,
        task_id: taskId,
        timestamp: new Date(baseMs).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `작업 시작 근거 ${ev.evidence_id}` }],
          stop_reason: null
        }
      }
    ]
    for (let i = 0; i < toolCallCount; i++) {
      rows.push({
        type: 'assistant',
        uuid: `u-tc-${i}`,
        sessionId,
        agentId,
        isSidechain: true,
        cwd: root,
        task_id: taskId,
        timestamp: new Date(baseMs + 1000 + i).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: `call-${i}`, name: 'Read', input: {} }],
          stop_reason: 'tool_use'
        }
      })
    }
    rows.push({
      type: 'user',
      uuid: 'u-last-res',
      sessionId,
      agentId,
      isSidechain: true,
      cwd: root,
      task_id: taskId,
      timestamp: new Date(baseMs + 1000 + toolCallCount).toISOString(),
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `call-${toolCallCount - 1}`, content: 'ok', is_error: false }]
      }
    })

    const subPath = file(`claude/subagents/agent-${toolCallCount}.jsonl`, lines(rows))
    file(`claude/subagents/agent-${toolCallCount}.meta.json`, JSON.stringify({ agentType: 'Explore' }))
    const manifest = file('scope.json', JSON.stringify([{ source: 'claude', root: claudeDir }]))
    enableSync(binding, manifest, enableSync(binding, manifest).digest)

    const initialCount = 1 + toolCallCount + 1
    const withinIdleNow = baseMs + 1000 + toolCallCount + 60_000

    // Step 1: Initial unfinished subagent store -> L0 synced, 0 implicit end boundaries
    const step1 = await runSync(binding, { now: withinIdleNow })
    assert.equal(step1.status, 'synced')
    assert.equal(step1.held, 0)
    assert.equal(step1.deferred, 0)
    assert.equal(step1.added_events, initialCount)
    assert.equal(step1.boundaries.recovered, 0)
    assert.equal(step1.boundaries.events.length, 0)
    const cp1 = checkpoint(binding, subKey)
    assert.equal(cp1.count, initialCount)
    if (expectSnapshot) {
      assert.ok(cp1.parser, '2048 tool calls must retain parser snapshot')
      assert.equal(cp1.parser.finished, false)
      assert.equal(cp1.parser.child, true)
    } else {
      assert.equal(cp1.parser, undefined, '2049 tool calls must omit parser snapshot')
    }

    // Step 2: Same file re-sync (Fast Path 1 -> 0 bytes read) -> 0 implicit end boundaries
    const step2 = await runSync(binding, { now: withinIdleNow + 1000 })
    assert.equal(step2.unchanged_files, 1)
    assert.equal(step2.metrics.read_bytes, 0)
    assert.equal(step2.boundaries.recovered, 0)
    assert.equal(step2.boundaries.events.length, 0)

    // Step 3: Process restart (standalone reconcileBoundaries without terminalBySession) -> 0 implicit end boundaries
    const step3 = reconcileBoundaries(binding, { now: withinIdleNow + 2000 })
    assert.equal(step3.recovered, 0)
    assert.equal(step3.events.length, 0)

    // Step 4: Mid-failure & recovery (rebuildSessions + failed derivation state save hook) -> 0 implicit end boundaries
    transaction(binding, true, p => rebuildSessions(p))
    const afterRebuild = reconcileBoundaries(binding, { now: withinIdleNow + 3000 })
    assert.equal(afterRebuild.recovered, 0)
    assert.equal(afterRebuild.events.length, 0)
    await assert.rejects(
      runSync(binding, { now: withinIdleNow + 4000 }, 'manual', {
        onStage(stage) {
          if (stage === 'before_derivation_state_save') throw new Error('INJECTED_CRASH')
        }
      }),
      /INJECTED_CRASH/
    )
    const step4Recovered = await runSync(binding, { now: withinIdleNow + 5000 })
    assert.equal(step4Recovered.status, 'synced')
    assert.equal(step4Recovered.boundaries.recovered, 0)
    assert.equal(step4Recovered.boundaries.events.length, 0)

    // Step 5: Append additional non-terminal message -> stored to L0, still 0 implicit end boundaries
    appendFileSync(subPath, lines([
      {
        type: 'assistant',
        uuid: 'u-step5-mid',
        sessionId,
        agentId,
        isSidechain: true,
        cwd: root,
        task_id: taskId,
        timestamp: new Date(baseMs + 1000 + toolCallCount + 10_000).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '추가 중간 분석 결과' }],
          stop_reason: null
        }
      }
    ]))
    const step5 = await runSync(binding, { now: withinIdleNow + 15_000 })
    assert.equal(step5.added_events, 1)
    assert.equal(step5.boundaries.recovered, 0)
    assert.equal(step5.boundaries.events.length, 0)
    const cp5 = checkpoint(binding, subKey)
    assert.equal(cp5.count, initialCount + 1)
    if (expectSnapshot) {
      assert.equal(step5.metrics.incremental_reads, 1)
      assert.equal(cp5.parser?.finished, false)
    } else {
      assert.equal(cp5.parser, undefined)
    }

    // Step 6: Actual termination signal (stop_reason: 'end_turn') arrives -> transitions to end boundary
    appendFileSync(subPath, lines([
      {
        type: 'assistant',
        uuid: 'u-step6-end',
        sessionId,
        agentId,
        isSidechain: true,
        cwd: root,
        task_id: taskId,
        timestamp: new Date(baseMs + 1000 + toolCallCount + 20_000).toISOString(),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '서브에이전트 최종 완료' }],
          stop_reason: 'end_turn'
        }
      }
    ]))
    const step6 = await runSync(binding, { now: withinIdleNow + 25_000 })
    assert.equal(step6.added_events, 1)
    assert.equal(step6.boundaries.recovered, 1)
    assert.equal(step6.boundaries.events.length, 1)
    assert.equal(step6.boundaries.events[0].boundary, 'end')
    assert.equal(step6.boundaries.events[0].task_id, taskId)
    assert.equal(checkpoint(binding, subKey).count, initialCount + 2)
    if (expectSnapshot) {
      assert.equal(checkpoint(binding, subKey).parser?.finished, true)
    } else {
      const diskState = loadSyncState(binding)
      const tracked = Object.values(diskState.files).find(f => f.session_key === subKey)
      assert.equal(tracked?.reason, TERMINAL_CONFIRMED_REASON)
    }

    // Re-running after Step 6 is idempotent (already_confirmed, 0 duplicate boundaries)
    const afterEnd = await runSync(binding, { now: withinIdleNow + 30_000 })
    assert.equal(afterEnd.added_events, 0)
    assert.equal(afterEnd.boundaries.recovered, 0)
    assert.equal(afterEnd.boundaries.already_confirmed, 1)

    // Standalone reconcileBoundaries also remains idempotent after Step 6
    const standaloneAfterEnd = reconcileBoundaries(binding, { now: withinIdleNow + 31_000 })
    assert.equal(standaloneAfterEnd.recovered, 0)
    assert.equal(standaloneAfterEnd.already_confirmed, 1)
  })
}

test('single-file migrateSource/syncSource share decideCollection and preserve Qwen subagents NOT_OBSERVED guard', async t => {
  const { binding, root, temp, file } = fixture(t)
  mkdirSync(join(temp, 'claude', 'subagents'), { recursive: true })
  mkdirSync(join(temp, 'qwen', 'subagents'), { recursive: true })
  const baseMs = Date.parse('2026-12-15T04:00:00.000Z')

  // Unfinished Claude subagent is accepted by migrateSource and syncSource when pendingBytes === 0
  const claudeSub = file('claude/subagents/sub-single.jsonl', lines(
    claudeSubToolPair(root, 'p-single', 'a-single', 'T-single', 0, baseMs)
  ))
  const migPreview = await migrateSource(binding, 'claude', claudeSub)
  assert.equal(migPreview.added, 2)
  assert.equal(migPreview.terminal_turn, false)
  const syncPreview = await syncSource(binding, 'claude', claudeSub, {})
  assert.equal(syncPreview.added, 2)
  const syncApplied = await syncSource(binding, 'claude', claudeSub, {}, syncPreview.digest)
  assert.equal(syncApplied.added, 2)

  // Trailing incomplete bytes on Claude subagent are rejected across migrateSource and syncSource
  appendFileSync(claudeSub, '{"type":"assistant"')
  assert.equal((await migrateSource(binding, 'claude', claudeSub)).reason, 'INCOMPLETE_TURN')
  await assert.rejects(syncSource(binding, 'claude', claudeSub, {}), /INCOMPLETE_TURN/)

  // Qwen subagent without terminal completion remains rejected (NOT_OBSERVED conservative guard)
  const qwenSub = file('qwen/subagents/q-sub.jsonl', lines([
    {
      type: 'assistant',
      uuid: 'q-call-1',
      sessionId: 'q-parent',
      agentId: 'q-agent',
      isSidechain: true,
      cwd: root,
      timestamp: new Date(baseMs).toISOString(),
      message: {
        role: 'model',
        parts: [{ functionCall: { id: 'fc-1', name: 'Read', args: {} } }]
      }
    }
  ]))
  assert.equal((await migrateSource(binding, 'qwen', qwenSub)).reason, 'INCOMPLETE_TURN')
  await assert.rejects(syncSource(binding, 'qwen', qwenSub, {}), /INCOMPLETE_TURN/)
  const qManifest = file('qwen-scope.json', JSON.stringify([{ source: 'qwen', root: join(temp, 'qwen') }]))
  const qBatch = await batchSources(binding, qManifest)
  assert.equal(qBatch.sources.qwen_subagents.partial, 1)
  assert.equal(qBatch.sessions[0].reason, 'INCOMPLETE_TURN')
  enableSync(binding, qManifest, enableSync(binding, qManifest).digest)
  const qSync = await runSync(binding)
  assert.equal(qSync.deferred, 1)
  assert.equal(qSync.added_events, 0)
})

test('sync corrects an unchanged held side file and keeps malformed JSONL held', async t => {
  const { binding, temp, file } = fixture(t)
  const entry = { source: 'claude', root: join(temp, 'claude') }
  mkdirSync(entry.root)
  file('claude/notes.pdf', 'notes')
  file('claude/broken.jsonl', 'broken\n')
  const manifest = file('scope.json', JSON.stringify([entry]))
  enableSync(binding, manifest, enableSync(binding, manifest).digest)
  const { file_key, host, source, mark } = discoverEntries([entry]).find(c => c.path.endsWith('notes.pdf'))
  const saved = loadSyncState(binding)
  const next = structuredClone(saved)
  next.files[file_key] = { file_key, host, source, mark, status: 'held', reason: 'UNSUPPORTED_FORMAT' }
  saveSyncState(binding, next, saved)
  const result = await runSync(binding, {})
  assert.equal(loadSyncState(binding).files[file_key].status, 'excluded')
  assert.equal(result.held, 1)
  assert.equal(result.excluded, 1)
})
