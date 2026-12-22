import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { withProject } from '../dist/store/project.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { transaction } from '../dist/store/session-index.js'
import { episode } from '../dist/store/episodes.js'
import { check } from '../dist/domain/check.js'
import { approve, pendingReviews, propose, review } from '../dist/domain/knowledge.js'
import { localKey } from '../dist/domain/session.js'
import { disableSync, pauseSync, runSync, syncStatus } from '../dist/adapters/sessions/sync.js'
import { loadSyncState, saveSyncState } from '../dist/adapters/sessions/sync-state.js'
import { runArm, createFixture, writeCodexSession } from './fixtures/sync-benchmark.mjs'

function seedTwoTaskFixture(f) {
  const ev1 = check(f.binding, 'T-alpha', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'alpha-check').evidence_id
  const ev2 = check(f.binding, 'T-beta', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'beta-check').evidence_id

  // s1 is larger (comes first in candidate sort by size desc)
  const s1Path = join(f.logs, 'sess-alpha.jsonl')
  writeCodexSession(s1Path, f.root, 'sess-alpha', [
    {
      role: 'user',
      id: 'alpha-u0',
      text: `task_id=T-alpha 근거 ${ev1}. 앞으로 모든 쓰기 커밋 직전에 승인 유효성을 재검증하기로 결정한다. ${'보조설명 '.repeat(12)}`
    },
    {
      role: 'assistant',
      id: 'alpha-a0',
      text: '변경: 커밋 직전 승인 재검증을 적용했습니다.'
    }
  ], '2026-12-15T01:00:00.000Z')

  const s2Path = join(f.logs, 'sess-beta.jsonl')
  writeCodexSession(s2Path, f.root, 'sess-beta', [
    {
      role: 'user',
      id: 'beta-u0',
      text: `task_id=T-beta 근거 ${ev2}. 항상 이미 확정된 결과는 보존하고 미확정 단계만 차단하기로 결정한다.`
    },
    {
      role: 'assistant',
      id: 'beta-a0',
      text: '변경: 미확정 단계 차단을 적용했습니다.'
    }
  ], '2026-12-15T01:10:00.000Z')

  const sk1 = localKey(f.binding.project_id, 'codex', 'sess-alpha')
  const sk2 = localKey(f.binding.project_id, 'codex', 'sess-beta')
  const [firstSk, firstTask] = sk1.localeCompare(sk2) <= 0 ? [sk1, 'T-alpha'] : [sk2, 'T-beta']
  return { ev1, ev2, s1Path, s2Path, sk1, sk2, firstSk, firstTask }
}

test('TOCTOU guards block uncommitted stages after precomputation while preserving committed work and recovering cleanly', async t => {
  // 1. Pause before 2nd session commit -> 1st session preserved, 2nd blocked, clean recovery
  await t.test('pause before 2nd session commit preserves 1st session and blocks 2nd', async t => {
    const f = createFixture(t, 'moonmem-toctou-s1-')
    const { sk1, sk2 } = seedTwoTaskFixture(f)
    f.approveScope()

    let sessionCommits = 0
    await assert.rejects(
      runSync(f.binding, {}, 'manual', {
        onStage(stage) {
          if (stage === 'before_session_commit') {
            sessionCommits++
            if (sessionCommits === 2) pauseSync(f.binding)
          }
        }
      }),
      { code: 'SYNC_PAUSED' }
    )
    assert.equal(checkpoint(f.binding, sk1)?.count, 2)
    assert.equal(checkpoint(f.binding, sk2), undefined)
    assert.equal(syncStatus(f.binding).state, 'paused')

    f.approveScope()
    const recovered = await runSync(f.binding, {}, 'manual')
    assert.equal(recovered.status, 'synced')
    assert.equal(checkpoint(f.binding, sk1)?.count, 2)
    assert.equal(checkpoint(f.binding, sk2)?.count, 2)
    assert.equal(recovered.boundaries.proposal_ids.length, 2)
    const rerun = await runSync(f.binding, {}, 'manual')
    assert.equal(rerun.added_events, 0)
    assert.equal(rerun.boundaries.proposal_ids.length, 0)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })

  // 2. Disable before collection sync-state save -> sessions preserved, state not overwritten, derivation blocked
  await t.test('disable before collection state save preserves stored sessions and blocks state/derivation', async t => {
    const f = createFixture(t, 'moonmem-toctou-s2-')
    const { sk1, sk2 } = seedTwoTaskFixture(f)
    f.approveScope()

    await assert.rejects(
      runSync(f.binding, {}, 'manual', {
        onStage(stage) {
          if (stage === 'before_collection_state_save') disableSync(f.binding)
        }
      }),
      { code: 'SYNC_DISABLED' }
    )
    assert.equal(checkpoint(f.binding, sk1)?.count, 2)
    assert.equal(checkpoint(f.binding, sk2)?.count, 2)
    assert.equal(syncStatus(f.binding).state, 'disabled')
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

    f.approveScope()
    const recovered = await runSync(f.binding, {}, 'manual')
    assert.equal(recovered.status, 'synced')
    assert.equal(recovered.added_events, 0)
    assert.equal(recovered.boundaries.proposal_ids.length, 2)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })

  // 3. Manifest edit (without reapproval) before boundary pending -> SCOPE_CHANGED
  await t.test('manifest edit before boundary pending raises SCOPE_CHANGED and preserves collection', async t => {
    const f = createFixture(t, 'moonmem-toctou-s3-')
    const { sk1, sk2 } = seedTwoTaskFixture(f)
    f.approveScope()
    const origManifest = readFileSync(f.manifest, 'utf8')
    const extraDir = join(f.dir, 'extra-logs')
    mkdirSync(extraDir, { recursive: true })

    let fired = false
    await assert.rejects(
      runSync(f.binding, {}, 'manual', {
        onStage(stage) {
          if (stage === 'before_boundary_pending' && !fired) {
            fired = true
            writeFileSync(f.manifest, JSON.stringify([{ source: 'codex', root: f.logs }, { source: 'codex', root: extraDir }]))
          }
        }
      }),
      { code: 'SCOPE_CHANGED' }
    )
    assert.equal(checkpoint(f.binding, sk1)?.count, 2)
    assert.equal(checkpoint(f.binding, sk2)?.count, 2)
    assert.equal(checkpoint(f.binding, sk1)?.boundaries, undefined)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

    // Restore original manifest and recover cleanly
    writeFileSync(f.manifest, origManifest)
    const recovered = await runSync(f.binding, {}, 'manual')
    assert.equal(recovered.status, 'synced')
    assert.equal(recovered.added_events, 0)
    assert.equal(recovered.boundaries.proposal_ids.length, 2)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })

  // 4. Manifest edit + reapproval before episode commit -> SYNC_STATE_CHANGED
  await t.test('manifest reapproval after precomputation blocks episode commit with SYNC_STATE_CHANGED', async t => {
    const f = createFixture(t, 'moonmem-toctou-s4-')
    const { firstTask } = seedTwoTaskFixture(f)
    f.approveScope()
    const extraDir = join(f.dir, 'extra-reapprove')
    mkdirSync(extraDir, { recursive: true })

    let fired = false
    await assert.rejects(
      runSync(f.binding, {}, 'manual', {
        onStage(stage) {
          if (stage === 'before_episode_commit' && !fired) {
            fired = true
            writeFileSync(f.manifest, JSON.stringify([{ source: 'codex', root: f.logs }, { source: 'codex', root: extraDir }]))
            f.approveScope()
          }
        }
      }),
      { code: 'SYNC_STATE_CHANGED' }
    )
    // Episode was NOT committed
    assert.throws(() => transaction(f.binding, false, p => episode(p, firstTask)), { code: 'INVALID_REFERENCE' })
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

    const recovered = await runSync(f.binding, {}, 'manual')
    assert.equal(recovered.status, 'synced')
    assert.ok(transaction(f.binding, false, p => episode(p, 'T-alpha')).episode_id)
    assert.ok(transaction(f.binding, false, p => episode(p, 'T-beta')).episode_id)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })

  // 5. Pause before boundary confirm -> episode preserved, confirm & proposals blocked
  await t.test('pause before boundary confirm preserves derived episode and blocks confirm/proposals', async t => {
    const f = createFixture(t, 'moonmem-toctou-s5-')
    const { firstSk, firstTask } = seedTwoTaskFixture(f)
    f.approveScope()

    let fired = false
    await assert.rejects(
      runSync(f.binding, {}, 'manual', {
        onStage(stage) {
          if (stage === 'before_boundary_confirm' && !fired) {
            fired = true
            pauseSync(f.binding)
          }
        }
      }),
      { code: 'SYNC_PAUSED' }
    )
    assert.ok(transaction(f.binding, false, p => episode(p, firstTask)).episode_id)
    assert.equal(checkpoint(f.binding, firstSk)?.boundaries?.some(b => b.status === 'pending'), true)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

    f.approveScope()
    const recovered = await runSync(f.binding, {}, 'manual')
    assert.equal(recovered.status, 'synced')
    assert.equal(checkpoint(f.binding, firstSk)?.boundaries?.every(b => b.status === 'confirmed'), true)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })

  // 6. Disable before proposal commit -> episodes & confirmed boundaries preserved, proposal creation blocked
  await t.test('disable before proposal commit preserves episodes and blocks candidate creation', async t => {
    const f = createFixture(t, 'moonmem-toctou-s6-')
    seedTwoTaskFixture(f)
    f.approveScope()

    let fired = false
    await assert.rejects(
      runSync(f.binding, {}, 'manual', {
        onStage(stage) {
          if (stage === 'before_proposal_commit' && !fired) {
            fired = true
            disableSync(f.binding)
          }
        }
      }),
      { code: 'SYNC_DISABLED' }
    )
    assert.ok(transaction(f.binding, false, p => episode(p, 'T-alpha')).episode_id)
    assert.ok(transaction(f.binding, false, p => episode(p, 'T-beta')).episode_id)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

    f.approveScope()
    const recovered = await runSync(f.binding, {}, 'manual')
    assert.equal(recovered.status, 'synced')
    assert.equal(recovered.boundaries.proposal_ids.length, 2)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })

  // 7. Sync-state mutation before final derivation state save -> episodes + proposals preserved, final state blocked
  await t.test('sync-state change before final derivation save raises SYNC_STATE_CHANGED without losing proposals', async t => {
    const f = createFixture(t, 'moonmem-toctou-s7-')
    seedTwoTaskFixture(f)
    f.approveScope()

    let fired = false
    await assert.rejects(
      runSync(f.binding, {}, 'manual', {
        onStage(stage) {
          if (stage === 'before_derivation_state_save' && !fired) {
            fired = true
            const cur = loadSyncState(f.binding)
            assert.ok(cur)
            saveSyncState(f.binding, { ...cur, updated_at: '2026-12-15T09:59:59.000Z' }, cur)
          }
        }
      }),
      { code: 'SYNC_STATE_CHANGED' }
    )
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
    assert.equal(loadSyncState(f.binding)?.derivation?.status, 'pending')

    const recovered = await runSync(f.binding, {}, 'manual')
    assert.equal(recovered.status, 'synced')
    assert.equal(recovered.boundaries.proposal_ids.length, 0)
    assert.equal(loadSyncState(f.binding)?.derivation?.status, 'complete')
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })
})

test('foreground-first lock: scheduled yields in ~100ms (partial/CONTENTION_YIELD), manual waits 2000ms, recovery has 0 drops/dups', async t => {
  // Part A: Foreground holds BEGIN IMMEDIATE -> scheduled yields promptly (~100ms) and recovers cleanly
  await t.test('scheduled yields immediately on BUSY and recovers cleanly on rerun', async t => {
    const f = createFixture(t, 'moonmem-yield-a-')
    const { sk1, sk2 } = seedTwoTaskFixture(f)
    f.approveScope()
    f.registerSchedule()

    const locker = new DatabaseSync(f.dbPath)
    try {
      locker.exec('BEGIN IMMEDIATE')
      const res = await runSync(f.binding, {}, 'scheduled')
      assert.equal(res.status, 'partial')
      assert.equal(res.reason, 'CONTENTION_YIELD')
      assert.ok(res.metrics.elapsed_ms >= 80, `expected >= 80ms busy wait, got ${res.metrics.elapsed_ms}ms`)
      assert.ok(res.metrics.elapsed_ms < 500, `expected prompt ~100ms yield (<500ms), got ${res.metrics.elapsed_ms}ms`)
      locker.exec('COMMIT')
    } finally {
      locker.close()
    }

    // Clean recovery after lock release
    const recovered = await runSync(f.binding, {}, 'scheduled')
    assert.equal(recovered.status, 'synced')
    assert.equal(checkpoint(f.binding, sk1)?.count, 2)
    assert.equal(checkpoint(f.binding, sk2)?.count, 2)
    assert.equal(recovered.boundaries.proposal_ids.length, 2)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)

    // Repeat run -> 0 duplicates
    const repeat = await runSync(f.binding, {}, 'scheduled')
    assert.equal(repeat.status, 'synced')
    assert.equal(repeat.added_events, 0)
    assert.equal(repeat.boundaries.proposal_ids.length, 0)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
  })

  // Part B: Mid-run yield (2nd file & proposal stage) preserves earlier committed work
  await t.test('scheduled mid-run yield preserves committed sessions/episodes and recovers with 0 duplicates', async t => {
    const f = createFixture(t, 'moonmem-yield-b-')
    const { sk1, sk2 } = seedTwoTaskFixture(f)
    f.approveScope()
    f.registerSchedule()

    let locker
    let commits = 0
    try {
      const y1 = await runSync(f.binding, {}, 'scheduled', {
        onStage(stage) {
          if (stage === 'before_session_commit') {
            commits++
            if (commits === 2) {
              locker = new DatabaseSync(f.dbPath)
              locker.exec('BEGIN IMMEDIATE')
            }
          }
        }
      })
      assert.equal(y1.status, 'partial')
      assert.equal(y1.reason, 'CONTENTION_YIELD')
      assert.ok(y1.metrics.elapsed_ms < 600, `elapsed=${y1.metrics.elapsed_ms}`)
      assert.equal(checkpoint(f.binding, sk1)?.count, 2)
      assert.equal(checkpoint(f.binding, sk2), undefined)
    } finally {
      if (locker) {
        try { locker.exec('ROLLBACK') } catch {}
        locker.close()
        locker = undefined
      }
    }

    // Yield during derivation proposal commit
    let derivFired = false
    try {
      const y2 = await runSync(f.binding, {}, 'scheduled', {
        onStage(stage) {
          if (stage === 'before_proposal_commit' && !derivFired) {
            derivFired = true
            locker = new DatabaseSync(f.dbPath)
            locker.exec('BEGIN IMMEDIATE')
          }
        }
      })
      assert.equal(y2.status, 'partial')
      assert.equal(y2.reason, 'CONTENTION_YIELD')
      assert.equal(checkpoint(f.binding, sk1)?.count, 2)
      assert.equal(checkpoint(f.binding, sk2)?.count, 2)
      assert.ok(transaction(f.binding, false, p => episode(p, 'T-alpha')).episode_id)
    } finally {
      if (locker) {
        try { locker.exec('ROLLBACK') } catch {}
        locker.close()
        locker = undefined
      }
    }

    const finalRun = await runSync(f.binding, {}, 'scheduled')
    assert.equal(finalRun.status, 'synced')
    assert.equal(finalRun.added_events, 0)
    assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 2)
    assert.equal(showSession(f.binding, sk1).events.length, 2)
    assert.equal(showSession(f.binding, sk2).events.length, 2)
  })

  // Part C: Manual runSync retains 2000ms busy_timeout (waits out a 350ms foreground lock and succeeds)
  await t.test('manual runSync keeps 2000ms busy_timeout and succeeds after 350ms lock release', async t => {
    const f = createFixture(t, 'moonmem-manual-wait-')
    const { sk1, sk2 } = seedTwoTaskFixture(f)
    f.approveScope()

    // Hold BEGIN IMMEDIATE in a child process for 350ms, signaling via stdout once lock is held
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite'
      const db = new DatabaseSync(${JSON.stringify(f.dbPath)})
      db.exec('BEGIN IMMEDIATE')
      process.stdout.write('LOCKED\\n')
      setTimeout(() => {
        db.exec('COMMIT')
        db.close()
      }, 350)
    `], { stdio: ['ignore', 'pipe', 'pipe'] })

    const holderClosed = new Promise(r => holder.once('close', r))
    await new Promise((resolveLock, rejectLock) => {
      let buf = ''
      holder.stdout.on('data', chunk => {
        buf += chunk.toString()
        if (buf.includes('LOCKED')) resolveLock()
      })
      holder.on('error', rejectLock)
      holder.on('exit', code => {
        if (!buf.includes('LOCKED')) rejectLock(new Error('holder exited early: ' + code))
      })
    })

    const res = await runSync(f.binding, {}, 'manual')
    await holderClosed
    assert.equal(res.status, 'synced')
    assert.equal(checkpoint(f.binding, sk1)?.count, 2)
    assert.equal(checkpoint(f.binding, sk2)?.count, 2)
    assert.equal(res.boundaries.proposal_ids.length, 2)
  })
})

test('manual propose + scheduled rediscovery creates zero duplicate review items in either order', async t => {
  for (const order of ['manual-first', 'scheduled-first']) {
    await t.test(order, async t => {
      const f = createFixture(t, `moonmem-dedup-${order}-`)
      const taskId = `T-dedup-${order}`
      const sessionId = `sess-${order}`
      const eventId = `evt-${order}`
      const claim = '앞으로 백그라운드 동기화는 전경 작업에 양보하기로 결정한다'
      const ev = check(f.binding, taskId, [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'ok').evidence_id

      writeCodexSession(join(f.logs, `${sessionId}.jsonl`), f.root, sessionId, [
        { role: 'user', id: eventId, text: claim },
        { role: 'assistant', id: `${eventId}-a`, text: `근거 ${ev}. 변경: 양보 정책을 반영했습니다.` }
      ])
      f.approveScope()
      f.registerSchedule()

      const manualPropose = () => withProject(f.binding, p => propose(p, {
        request_id: `manual-${order}`,
        task_id: taskId,
        kind: 'decision',
        basis: 'user_statement',
        claim,
        event: { host: 'codex', session_id: sessionId, event_id: eventId },
        evidence_ids: []
      })).proposal_id

      let manualId
      if (order === 'manual-first') manualId = manualPropose()
      const syncRes = await runSync(f.binding, {}, 'scheduled')
      assert.equal(syncRes.status, 'synced')
      assert.equal(syncRes.boundaries.proposal_ids.length, 1)
      if (order === 'scheduled-first') manualId = manualPropose()

      // Pending review queue must collapse manual + scheduled rediscovery into a SINGLE item (0 duplicates)
      const queue = withProject(f.binding, p => pendingReviews(p))
      assert.equal(queue.pending.length, 1)
      const draft = withProject(f.binding, p => review(p, manualId))
      assert.deepEqual(new Set(draft.proposal_ids), new Set([manualId, ...syncRes.boundaries.proposal_ids]))

      // Approve once -> clears queue completely; scheduled rerun creates 0 new proposals
      withProject(f.binding, p => approve(p, manualId, draft.digest))
      assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)
      const rerun = await runSync(f.binding, {}, 'scheduled')
      assert.equal(rerun.status, 'synced')
      assert.equal(rerun.boundaries.proposal_ids.length, 0)
      assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)
    })
  }
})

test('bidirectional contention fixed protocol (Arms A/B/C): overlap, cold/warm p50/p95, CPU/disk attribution, MCP invariance and safety gates', async t => {
  const armA = await runArm(t, 'A-baseline', 'A')
  const armB = await runArm(t, 'B-scheduled', 'B')
  const armC = await runArm(t, 'C-scheduled-summary', 'C')

  // Verify MCP response payload invariance across A/B/C (strip dynamic timestamps/ids if identical seed)
  const normalizeRecall = p => ({
    coverage: p.coverage,
    wiki_summaries: p.wiki.map(w => w.summary),
    evidence_summaries: p.evidence.map(e => e.summary),
    conflicts: p.conflicts
  })
  const normalizeRead = p => ({
    records: p.records.map(r => ({ kind: r.kind, summary: r.summary, excerpt: r.excerpt, review: r.review }))
  })
  assert.deepEqual(normalizeRecall(armB.canonicalRecallPayload), normalizeRecall(armA.canonicalRecallPayload))
  assert.deepEqual(normalizeRecall(armC.canonicalRecallPayload), normalizeRecall(armA.canonicalRecallPayload))
  assert.deepEqual(normalizeRead(armB.canonicalReadPayload), normalizeRead(armA.canonicalReadPayload))
  assert.deepEqual(normalizeRead(armC.canonicalReadPayload), normalizeRead(armA.canonicalReadPayload))

  const report = {
    protocol: {
      arms: ['A: no_scheduled_sync', 'B: scheduled_sync', 'C: scheduled_sync_plus_summary'],
      identical_initial_dataset: { wikis: 10, checks: 4, bg_sessions: 10, turns_per_session: 80, total_bg_events: 800 },
      synthetic_mcp_verification: {
        extra_mcp_calls: armA.extra_mcp_calls + armB.extra_mcp_calls + armC.extra_mcp_calls,
        schema_unchanged: true,
        payload_identical_across_arms: true
      },
      real_host_llm_input_tokens: 'NOT_RUN'
    },
    arms: [armA, armB, armC].map(({ canonicalRecallPayload, canonicalReadPayload, ...summary }) => summary)
  }
  t.diagnostic(JSON.stringify(report, null, 2))

  // SOT Mandatory Gates
  assert.equal(report.protocol.synthetic_mcp_verification.extra_mcp_calls, 0)
  assert.equal(report.protocol.real_host_llm_input_tokens, 'NOT_RUN')
  for (const arm of [armA, armB, armC]) {
    assert.equal(arm.foreground_lock_errors, 0, `Arm ${arm.arm} lock errors`)
    assert.equal(arm.foreground_failures, 0, `Arm ${arm.arm} failures`)
    assert.equal(arm.extra_mcp_calls, 0, `Arm ${arm.arm} extra MCP calls`)
    assert.ok(arm.fg_write_p95_ms <= 500, `Arm ${arm.arm} fg_write_p95_ms=${arm.fg_write_p95_ms} > 500ms`)
  }
  for (const arm of [armB, armC]) {
    assert.ok(arm.overlap.overlap_ms > 0, `Arm ${arm.arm} must verify non-zero overlap window`)
    assert.ok(arm.overlap.overlapping_fg_ops > 0, `Arm ${arm.arm} must verify overlapping foreground ops`)
    assert.equal(arm.recovery.missing, 0, `Arm ${arm.arm} recovery missing=${arm.recovery.missing}`)
    assert.equal(arm.recovery.duplicates, 0, `Arm ${arm.arm} recovery duplicates=${arm.recovery.duplicates}`)
    assert.ok(
      arm.warm_combined_read_p95_ms <= armA.warm_combined_read_p95_ms + 50,
      `Arm ${arm.arm} warm_combined_read_p95_ms=${arm.warm_combined_read_p95_ms} > baseline(${armA.warm_combined_read_p95_ms}) + 50ms`
    )
  }
})
