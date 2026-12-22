import test from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { storeSession } from '../dist/store/sessions.js'
import { derive } from '../dist/store/episodes.js'
import { decisionFingerprint, loadRejected, rejectedPath } from '../dist/store/rejected.js'
import { check } from '../dist/domain/check.js'
import { localKey } from '../dist/domain/session.js'
import {
  applyBatchReview, approve, pendingIds, pendingReviews, projectStatus,
  propose, reject, review, reviewTask, unreject
} from '../dist/domain/knowledge.js'
import { enableSync, runSync } from '../dist/adapters/sessions/sync.js'

const entry = resolve('dist/cli/main.js')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'moonmem-review-reject-'))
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
  const env = { ...process.env, MOONSHOT_MEMORY_HOME: home }
  delete env.MOONSHOT_MEMORY_BINDING

  const cliRaw = (args, input, exit = 0) => {
    const res = spawnSync(process.execPath, [entry, ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      input: input === undefined ? undefined : (typeof input === 'string' ? input : JSON.stringify(input)),
      timeout: 15000
    })
    assert.equal(res.status, exit, `args=${args.join(' ')}\nstdout=${res.stdout}\nstderr=${res.stderr}`)
    return res
  }
  const cliJson = (args, input, exit = 0) => JSON.parse(cliRaw(args, input, exit).stdout)

  return { dir, home, root, binding, data, env, cliRaw, cliJson }
}

function makeCodexSession(filePath, cwd, sessionId, turns, baseIso = '2026-12-15T01:00:00.000Z') {
  const baseMs = Date.parse(baseIso)
  const lines = [
    JSON.stringify({
      timestamp: new Date(baseMs).toISOString(),
      type: 'session_meta',
      payload: { id: sessionId, cwd, runtime_workspace_roots: [cwd] }
    })
  ]
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]
    const ts = new Date(baseMs + (i + 1) * 1000).toISOString()
    lines.push(JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: turn.role === 'user' ? 'UserMessage' : 'AgentMessage',
          id: turn.id ?? `${sessionId}-m-${i}`,
          content: [{ type: turn.role === 'user' ? 'text' : 'Text', text: turn.text }]
        }
      }
    }))
  }
  lines.push(JSON.stringify({
    timestamp: new Date(baseMs + (turns.length + 1) * 1000).toISOString(),
    type: 'event_msg',
    payload: { type: 'task_complete' }
  }))
  writeFileSync(filePath, lines.join('\n') + '\n')
}

function storeUserTurn(binding, sessionId, text, baseIso = '2026-12-15T01:00:00.000Z') {
  const sk = localKey(binding.project_id, 'codex', sessionId)
  storeSession(binding, {
    project_id: binding.project_id,
    session_id: sessionId,
    host: 'codex',
    start: 0,
    cursor: { format: 'jsonl', position: 128, fingerprint: 'a'.repeat(64) },
    events: [{
      project_id: binding.project_id,
      role: 'user',
      observed_at: baseIso,
      visibility: 'public',
      body: text
    }]
  })
  return sk
}

function applyDerive(binding, taskId, input) {
  const preview = derive(binding, taskId, input)
  return derive(binding, taskId, input, preview.digest)
}

test('P0-5: rejected-proposals.json is stored under MOONSHOT_MEMORY_HOME/projects/<id>/collection and never pollutes binding.root', t => {
  const f = setup(t)
  const rootBefore = readdirSync(f.root)

  const { proposal_id } = withProject(f.binding, p => propose(p, {
    request_id: 'path-check-1',
    task_id: 'T-path',
    kind: 'decision',
    basis: 'user_statement',
    claim: '앞으로 JSON 출력만 유지하기로 결정한다',
    evidence_ids: []
  }))
  const notePath = join(f.data, 'notes', proposal_id + '.json')
  assert.ok(existsSync(notePath))
  const noteBytesBefore = readFileSync(notePath, 'utf8')

  const draft = withProject(f.binding, p => review(p, proposal_id))
  const rej = f.cliJson(['reject', proposal_id, '--digest', draft.digest, '--reason', '불필요한 초안'])
  assert.equal(rej.status, 'rejected')
  assert.equal(rej.proposal_id, proposal_id)
  assert.match(rej.decision_fingerprint, /^[a-f0-9]{64}$/)
  assert.match(rej.evidence_fingerprint, /^[a-f0-9]{64}$/)

  const expectedFile = join(f.home, 'projects', f.binding.project_id, 'collection', 'rejected-proposals.json')
  assert.equal(rejectedPath(f.data), expectedFile)
  assert.ok(existsSync(expectedFile), 'rejected-proposals.json must exist under MOONSHOT_MEMORY_HOME')

  const store = loadRejected(f.data, f.binding.project_id)
  assert.equal(store.schema_version, 1)
  assert.equal(store.project_id, f.binding.project_id)
  assert.equal(store.entries.length, 1)
  assert.equal(store.entries[0].proposal_id, proposal_id)
  assert.equal(store.entries[0].reason, '불필요한 초안')

  // Original note file must be preserved verbatim (soft-reject)
  assert.ok(existsSync(notePath))
  assert.equal(readFileSync(notePath, 'utf8'), noteBytesBefore)

  // binding.root must have zero added files
  assert.deepEqual(readdirSync(f.root), rootBefore)
})

test('P0-1 & P0-2: soft-reject preserves sessions & notes, suppresses identical decision+evidence on resync, allows new verified evidence, opposite polarity, and explicit propose', async t => {
  const f = setup(t)
  const logs = join(f.dir, 'logs')
  mkdirSync(logs, { recursive: true })
  const manifest = join(f.dir, 'scope.json')
  writeFileSync(manifest, JSON.stringify([{ source: 'codex', root: logs }]))
  const plan = enableSync(f.binding, manifest)
  enableSync(f.binding, manifest, plan.digest)

  // 1. Initial sync discovers durable user decision
  const claimPos = '앞으로 캐시 마이그레이션을 진행한다'
  makeCodexSession(join(logs, 's1.jsonl'), f.root, 'sess-1', [
    { role: 'user', id: 'u1', text: `task_id=T-fp\n${claimPos}` },
    { role: 'assistant', id: 'a1', text: '확인했습니다.' }
  ], '2026-12-15T01:00:00.000Z')

  const sync1 = await runSync(f.binding)
  assert.equal(sync1.boundaries.proposal_ids.length, 1)
  const firstId = sync1.boundaries.proposal_ids[0]
  const noteFile = join(f.data, 'notes', firstId + '.json')
  const sk1 = localKey(f.binding.project_id, 'codex', 'sess-1')
  const segDir = join(f.data, 'sessions', sk1)
  const segFilesBefore = readdirSync(segDir).sort()
  const noteBytesBefore = readFileSync(noteFile, 'utf8')

  // Reject the discovered decision
  const draft1 = withProject(f.binding, p => review(p, firstId))
  withProject(f.binding, p => reject(p, firstId, draft1.digest))

  // Verify original session segment & notes/ preserved
  assert.deepEqual(readdirSync(segDir).sort(), segFilesBefore)
  assert.equal(readFileSync(noteFile, 'utf8'), noteBytesBefore)
  assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

  // 2. Resync same session + a NEW session repeating exact same claim (with whitespace/NFKC variation) & no new evidence -> 0 re-proposals
  makeCodexSession(join(logs, 's2.jsonl'), f.root, 'sess-2', [
    { role: 'user', id: 'u2', text: 'task_id=T-fp\n앞으로   캐시  마이그레이션을 진행한다' },
    { role: 'assistant', id: 'a2', text: '동일 결정 확인했습니다.' }
  ], '2026-12-15T02:00:00.000Z')

  const sync2 = await runSync(f.binding)
  assert.equal(sync2.boundaries.proposal_ids.length, 0)
  assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

  // Direct discover preview confirms skipped_rejected
  const previewDup = derive(f.binding, 'T-fp', {
    ranges: [{ session_key: sk1, first_seq: 0, last_seq: 0 }],
    discover: true
  })
  assert.equal(previewDup.proposal_ids.length, 0)
  assert.equal(previewDup.skipped_rejected.length, 1)
  assert.equal(previewDup.skipped_rejected[0].rejected_proposal_id, firstId)

  // 3. Opposite decision ("진행한다" vs "진행하지 않는다") -> MUST be allowed for review!
  const claimNeg = '앞으로 캐시 마이그레이션을 진행하지 않는다'
  assert.notEqual(
    decisionFingerprint({ project_id: f.binding.project_id, task_id: 'T-fp', category: 'decision', claim: claimPos }),
    decisionFingerprint({ project_id: f.binding.project_id, task_id: 'T-fp', category: 'decision', claim: claimNeg })
  )
  makeCodexSession(join(logs, 's3.jsonl'), f.root, 'sess-3', [
    { role: 'user', id: 'u3', text: `task_id=T-fp\n${claimNeg}` },
    { role: 'assistant', id: 'a3', text: '반대 결정을 기록했습니다.' }
  ], '2026-12-15T03:00:00.000Z')

  const sync3 = await runSync(f.binding)
  assert.equal(sync3.boundaries.proposal_ids.length, 1)
  const negId = sync3.boundaries.proposal_ids[0]
  assert.equal(withProject(f.binding, p => review(p, negId).diff.after), claimNeg)

  // Reject the opposite decision too so pending goes back to 0 before testing new evidence
  const draftNeg = withProject(f.binding, p => review(p, negId))
  withProject(f.binding, p => reject(p, negId, draftNeg.digest))
  assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

  // 4. Same decision sentence + substantively NEW verified evidence (new evidence_id) -> MUST allow re-review!
  const { evidence_id: ev1 } = check(f.binding, 'T-fp', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'verify-cache-1')
  const reReviewRes = applyDerive(f.binding, 'T-fp', {
    ranges: [{ session_key: sk1, first_seq: 0, last_seq: 0 }],
    evidence_ids: [ev1],
    discover: true
  })
  assert.equal(reReviewRes.status, 'pending_review')
  assert.equal(reReviewRes.proposal_ids.length, 1)
  const newEvPropId = reReviewRes.proposal_ids[0]
  assert.notEqual(newEvPropId, firstId)
  assert.deepEqual(reReviewRes.discovered[0].evidence_ids, [ev1])
  assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 1)

  // Reject the new-evidence proposal too -> resync with same [ev1] must now suppress again!
  const draftEv1 = withProject(f.binding, p => review(p, newEvPropId))
  withProject(f.binding, p => reject(p, newEvPropId, draftEv1.digest))
  assert.equal(withProject(f.binding, p => pendingReviews(p).pending.length), 0)

  const suppressedWithEv1 = derive(f.binding, 'T-fp', {
    ranges: [{ session_key: sk1, first_seq: 0, last_seq: 0 }],
    evidence_ids: [ev1],
    discover: true
  })
  assert.equal(suppressedWithEv1.proposal_ids.length, 0)
  assert.equal(suppressedWithEv1.skipped_rejected.length, 1)

  // Adding an even newer ev2 allows re-review once more
  const { evidence_id: ev2 } = check(f.binding, 'T-fp', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'verify-cache-2')
  const reReviewEv2 = derive(f.binding, 'T-fp', {
    ranges: [{ session_key: sk1, first_seq: 0, last_seq: 0 }],
    evidence_ids: [ev1, ev2],
    discover: true
  })
  assert.equal(reReviewEv2.proposal_ids.length, 1)
  assert.deepEqual(reReviewEv2.discovered[0].evidence_ids, [ev1, ev2].sort())

  // 5. Explicit manual memory_propose re-proposal is ALWAYS allowed even with exact same claim & same evidence
  const manual = f.cliJson(['propose'], {
    request_id: 'explicit-repropose-1',
    task_id: 'T-fp',
    kind: 'decision',
    basis: 'user_statement',
    claim: claimPos,
    evidence_ids: [ev1]
  })
  assert.equal(manual.status, 'pending_review')
  assert.ok(withProject(f.binding, p => pendingIds(p, 'T-fp')).includes(manual.proposal_id))
  const manualDraft = withProject(f.binding, p => review(p, manual.proposal_id))
  const approvedManual = withProject(f.binding, p => approve(p, manual.proposal_id, manualDraft.digest))
  assert.equal(approvedManual.status, 'approved')
})

test('P0-2 correction & lesson: new verified evidence allows re-review while identical evidence stays suppressed', t => {
  const f = setup(t)
  const taskId = 'T-corr'

  // Seed an approved base wiki
  const baseProp = withProject(f.binding, p => propose(p, {
    request_id: 'base-w',
    task_id: taskId,
    kind: 'decision',
    basis: 'user_statement',
    claim: '앞으로 JSON 출력만 유지하기로 결정한다',
    evidence_ids: []
  })).proposal_id
  const baseWiki = withProject(f.binding, p => approve(p, baseProp, review(p, baseProp).digest)).wiki_id

  const ev1 = check(f.binding, taskId, [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'c1').evidence_id
  const sk = storeUserTurn(f.binding, 'corr-s1', '기존 JSON 대신 XML 출력으로 변경한다', '2026-12-15T04:00:00.000Z')
  const firstCorr = applyDerive(f.binding, taskId, {
    ranges: [{ session_key: sk, first_seq: 0, last_seq: 0 }],
    evidence_ids: [ev1],
    discover: true
  })
  assert.equal(firstCorr.proposal_ids.length, 1)
  assert.equal(firstCorr.discovered[0].kind, 'correction')
  assert.equal(firstCorr.discovered[0].target_id, baseWiki)

  const corrId = firstCorr.proposal_ids[0]
  withProject(f.binding, p => reject(p, corrId, review(p, corrId).digest))

  // Same evidence -> suppressed
  const retrySame = derive(f.binding, taskId, {
    ranges: [{ session_key: sk, first_seq: 0, last_seq: 0 }],
    evidence_ids: [ev1],
    discover: true
  })
  assert.equal(retrySame.proposal_ids.length, 0)
  assert.equal(retrySame.skipped_rejected.length, 1)

  // Add new verified evidence ev2 -> allowed!
  const ev2 = check(f.binding, taskId, [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'c2').evidence_id
  const retryNewEv = applyDerive(f.binding, taskId, {
    ranges: [{ session_key: sk, first_seq: 0, last_seq: 0 }],
    evidence_ids: [ev1, ev2],
    discover: true
  })
  assert.equal(retryNewEv.proposal_ids.length, 1)
  assert.equal(retryNewEv.discovered[0].kind, 'correction')
  assert.deepEqual(retryNewEv.discovered[0].evidence_ids, [ev1, ev2].sort())
})

test('P0-6: all 5 pending aggregation paths stay consistent across reject, reindex, read-only status lock, and undo/unreject', t => {
  const f = setup(t)
  const ev = check(f.binding, 'T1', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'ok').evidence_id

  // Seed 2 pending proposals (T1 has 2 grouped duplicates -> 1 pending group; T2 has 1 pending group => total 2)
  const p1a = withProject(f.binding, p => propose(p, {
    request_id: 'g-1a',
    task_id: 'T1',
    kind: 'decision',
    basis: 'user_statement',
    claim: '앞으로 일관 집계를 유지한다',
    evidence_ids: [ev]
  })).proposal_id
  const p1b = withProject(f.binding, p => propose(p, {
    request_id: 'g-1b',
    task_id: 'T1',
    kind: 'decision',
    basis: 'user_statement',
    claim: '앞으로   일관  집계를 유지한다',
    evidence_ids: [ev]
  })).proposal_id
  const p2 = withProject(f.binding, p => propose(p, {
    request_id: 'g-2',
    task_id: 'T2',
    kind: 'decision',
    basis: 'user_statement',
    claim: '항상 로컬 우선 저장을 유지한다',
    evidence_ids: []
  })).proposal_id

  const assertAllFivePaths = (expectedTotal, expectedT1, expectedT2) => {
    const inMem = withProject(f.binding, p => ({
      pendingReviews: pendingReviews(p),
      pendingIdsT1: pendingIds(p, 'T1'),
      pendingIdsT2: pendingIds(p, 'T2'),
      projectStatus: projectStatus(p),
      reviewTaskT1: reviewTask(p, 'T1'),
      reviewTaskT2: reviewTask(p, 'T2')
    }))
    const cliStatus = f.cliJson(['status'])
    const cliStatusSummary = f.cliJson(['status', '--summary', '--json'])
    const cliSyncSummary = f.cliJson(['session', 'sync', 'status', '--summary', '--json'])

    // 1. pendingReviews
    assert.equal(inMem.pendingReviews.pending.length, expectedTotal)
    assert.equal(inMem.pendingReviews.items.length, expectedTotal)
    // 2. pendingIds
    assert.equal(inMem.pendingIdsT1.length, expectedT1)
    assert.equal(inMem.pendingIdsT2.length, expectedT2)
    assert.equal(inMem.pendingIdsT1.length + inMem.pendingIdsT2.length, expectedTotal)
    // 3. projectStatus (+ CLI status)
    assert.equal(inMem.projectStatus.pending, expectedTotal)
    assert.equal(cliStatus.pending, expectedTotal)
    // 4. reviewTask
    assert.equal(inMem.reviewTaskT1.pending.length, expectedT1)
    assert.equal(inMem.reviewTaskT2.pending.length, expectedT2)
    // Original history events MUST remain intact regardless of rejection!
    assert.ok(inMem.reviewTaskT1.events.some(e => e.id === p1a))
    assert.ok(inMem.reviewTaskT1.events.some(e => e.id === p1b))
    assert.ok(inMem.reviewTaskT2.events.some(e => e.id === p2))
    // 5. status --summary (+ session sync status --summary)
    assert.equal(cliStatusSummary.pending_reviews, expectedTotal)
    assert.equal(cliSyncSummary.pending_reviews, expectedTotal)
  }

  // Initial: total=2 (T1=1, T2=1)
  assertAllFivePaths(2, 1, 1)

  // Reject T1 group via CLI `moonmem reject <id> --digest <d>`
  const d1 = f.cliJson(['review', p1a]).digest
  const rej1 = f.cliJson(['reject', p1a, '--digest', d1])
  assert.equal(rej1.status, 'rejected')
  assert.deepEqual(rej1.proposal_ids.sort(), [p1a, p1b].sort())

  // After rejecting T1: total=1 (T1=0, T2=1)
  assertAllFivePaths(1, 0, 1)

  // Verify rejected note still appears in reviewTask events with rejected: true
  const task1AfterReject = f.cliJson(['review', '--task', 'T1'])
  assert.equal(task1AfterReject.pending.length, 0)
  assert.equal(task1AfterReject.events.find(e => e.id === p1a).rejected, true)

  // Verify status & status --summary remain lock-free read-only while another SQLite connection holds BEGIN IMMEDIATE
  const locker = new DatabaseSync(join(f.data, 'index.sqlite'))
  try {
    locker.exec('BEGIN IMMEDIATE')
    assert.equal(f.cliJson(['status']).pending, 1)
    assert.equal(f.cliJson(['status', '--summary', '--json']).pending_reviews, 1)
    locker.exec('ROLLBACK')
  } finally {
    locker.close()
  }

  // Verify reindex preserves rejected state across all 5 paths
  f.cliJson(['reindex'])
  assertAllFivePaths(1, 0, 1)

  // Reject T2 as well -> total=0
  const d2 = f.cliJson(['review', p2]).digest
  f.cliJson(['reject', p2, '--digest', d2])
  assertAllFivePaths(0, 0, 0)

  // Undo T1 via `moonmem reject --undo <id>` (using sibling p1b ID!) -> total=1 (T1=1, T2=0)
  const undo1 = f.cliJson(['reject', '--undo', p1b])
  assert.equal(undo1.status, 'unrejected')
  assertAllFivePaths(1, 1, 0)

  // Undo T2 via `moonmem unreject <id>` -> total=2 (T1=1, T2=1)
  const undo2 = f.cliJson(['unreject', p2])
  assert.equal(undo2.status, 'unrejected')
  assertAllFivePaths(2, 1, 1)

  // Undoing an already-unrejected note fails with CONFLICT (exit 3)
  assert.equal(f.cliJson(['unreject', p2], undefined, 3).code, 'CONFLICT')

  // Rejecting with wrong digest fails with CONFLICT (exit 3)
  assert.equal(f.cliJson(['reject', p2, '--digest', '0'.repeat(64)], undefined, 3).code, 'CONFLICT')

  // CLI invalid flag combinations fail with INVALID_INPUT (exit 2)
  assert.equal(f.cliJson(['reject', p2], undefined, 2).code, 'INVALID_INPUT')
  assert.equal(f.cliJson(['reject', '--undo', p2, '--digest', d2], undefined, 2).code, 'INVALID_INPUT')

  // Explicit manual re-propose into the SAME group after rejecting p1a/p1b surfaces as pending!
  f.cliJson(['reject', p1a, '--digest', d1])
  assertAllFivePaths(1, 0, 1)
  const p1c = withProject(f.binding, p => propose(p, {
    request_id: 'g-1c-explicit',
    task_id: 'T1',
    kind: 'decision',
    basis: 'user_statement',
    claim: '앞으로 일관 집계를 유지한다',
    evidence_ids: [ev]
  })).proposal_id
  assertAllFivePaths(2, 1, 1)
  assert.deepEqual(withProject(f.binding, p => pendingIds(p, 'T1')), [p1c])
})

test('P0-7: batch review partial failure (approve 2 + reject 1 + STALE_TARGET hold 1), missing evidence hold, and no auto-reapproval on modified candidate', t => {
  const f = setup(t)
  const ev = check(f.binding, 'T-batch', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'batch-ok').evidence_id

  // Base wiki W that will be superseded
  const baseProp = withProject(f.binding, p => propose(p, {
    request_id: 'b-base',
    task_id: 'T-batch',
    kind: 'decision',
    basis: 'user_statement',
    claim: '초기 정책 V1',
    evidence_ids: [ev]
  })).proposal_id
  const wikiW = withProject(f.binding, p => approve(p, baseProp, review(p, baseProp).digest)).wiki_id

  // 4 batch candidates:
  // A: correction superseding wikiW (will succeed -> approve #1)
  const candA = withProject(f.binding, p => propose(p, {
    request_id: 'b-A',
    task_id: 'T-batch',
    kind: 'correction',
    basis: 'observed',
    target_id: wikiW,
    claim: '개정 정책 V2',
    evidence_ids: [ev]
  })).proposal_id
  // B: independent decision (will succeed -> approve #2)
  const candB = withProject(f.binding, p => propose(p, {
    request_id: 'b-B',
    task_id: 'T-batch',
    kind: 'decision',
    basis: 'user_statement',
    claim: '독립 정책 B',
    evidence_ids: []
  })).proposal_id
  // C: decision to reject (will succeed -> reject #1)
  const candC = withProject(f.binding, p => propose(p, {
    request_id: 'b-C',
    task_id: 'T-batch',
    kind: 'decision',
    basis: 'user_statement',
    claim: '거절 대상 정책 C',
    evidence_ids: []
  })).proposal_id
  // D: competing correction ALSO targeting wikiW (becomes STALE_TARGET after A approves! -> hold #1)
  const candD = withProject(f.binding, p => propose(p, {
    request_id: 'b-D',
    task_id: 'T-batch',
    kind: 'correction',
    basis: 'observed',
    target_id: wikiW,
    claim: '경합 개정 정책 V2-alt',
    evidence_ids: [ev]
  })).proposal_id

  // Capture review digests BEFORE batch execution
  const [dA, dB, dC, dD] = withProject(f.binding, p => [
    review(p, candA).digest,
    review(p, candB).digest,
    review(p, candC).digest,
    review(p, candD).digest
  ])

  const batchResult = withProject(f.binding, p => applyBatchReview(p, [
    { proposal_id: candA, action: 'approve', digest: dA },
    { proposal_id: candD, action: 'approve', digest: dD },
    { proposal_id: candB, action: 'approve', digest: dB },
    { proposal_id: candC, action: 'reject', digest: dC }
  ]))

  assert.deepEqual(batchResult.counts, { approved: 2, rejected: 1, held: 1 })
  assert.deepEqual(batchResult.approved.map(x => x.proposal_id), [candA, candB])
  assert.deepEqual(batchResult.rejected.map(x => x.proposal_id), [candC])
  assert.equal(batchResult.held.length, 1)
  assert.equal(batchResult.held[0].proposal_id, candD)
  assert.equal(batchResult.held[0].reason, 'STALE_TARGET')
  assert.deepEqual(batchResult.held_by_reason, { STALE_TARGET: 1 })
  assert.equal(batchResult.summary_line, '승인 2건 / 거절 1건 / 보류 1건 (STALE_TARGET 1건)')

  // Verify persisted state: A & B approved, C soft-rejected (note kept), D still not approved
  assert.ok(existsSync(join(f.data, 'notes', candC + '.json')))
  const remaining = withProject(f.binding, p => pendingReviews(p))
  assert.deepEqual(remaining.pending, [candD])
  assert.equal(remaining.items[0].blocked, 'STALE_TARGET')

  const badReject = withProject(f.binding, p => applyBatchReview(p, [
    { proposal_id: candD, action: 'reject', digest: dD }
  ]))
  assert.deepEqual(badReject.held_by_reason, { DIGEST_MISMATCH: 1 })
  assert.equal(withProject(f.binding, p => pendingReviews(p)).pending.includes(candD), true)

  // Verify missing evidence + modified/mismatched digest are held and NEVER auto-reapproved
  const candMissing = withProject(f.binding, p => propose(p, {
    request_id: 'b-missing',
    task_id: 'T-batch',
    kind: 'lesson',
    basis: 'hypothesis',
    claim: '가설 기반 교훈 초안',
    evidence_ids: []
  })).proposal_id
  const candModified = withProject(f.binding, p => propose(p, {
    request_id: 'b-mod',
    task_id: 'T-batch',
    kind: 'decision',
    basis: 'user_statement',
    claim: '검토 시점 이후 변경 감시 대상',
    evidence_ids: []
  })).proposal_id

  const dMissing = withProject(f.binding, p => review(p, candMissing).digest)
  const staleDigest = 'f'.repeat(64) // simulates candidate changed since review

  const guardResult = withProject(f.binding, p => applyBatchReview(p, [
    { proposal_id: candMissing, action: 'approve', digest: dMissing },
    { proposal_id: candModified, action: 'approve', digest: staleDigest }
  ]))
  assert.deepEqual(guardResult.counts, { approved: 0, rejected: 0, held: 2 })
  assert.equal(guardResult.held.find(h => h.proposal_id === candMissing).reason, 'MISSING_EVIDENCE')
  assert.ok(guardResult.held.find(h => h.proposal_id === candMissing).missing.length > 0)
  assert.equal(guardResult.held.find(h => h.proposal_id === candModified).reason, 'DIGEST_MISMATCH')
  assert.match(guardResult.summary_line, /승인 0건 \/ 거절 0건 \/ 보류 2건/)

  // Neither candMissing nor candModified was auto-approved
  assert.ok(withProject(f.binding, p => pendingIds(p, 'T-batch')).includes(candMissing))
  assert.ok(withProject(f.binding, p => pendingIds(p, 'T-batch')).includes(candModified))
})

test('CLI review --interactive executes batch choices with partial failure separation', t => {
  const f = setup(t)
  const ev = check(f.binding, 'T-cli', [], [process.execPath, '-e', 'process.exit(0)'], undefined, 'cli-ok').evidence_id

  const wProp = withProject(f.binding, p => propose(p, {
    request_id: 'cli-base',
    task_id: 'T-cli',
    kind: 'decision',
    basis: 'user_statement',
    claim: 'CLI 초기 정책',
    evidence_ids: [ev]
  })).proposal_id
  const wikiId = withProject(f.binding, p => approve(p, wProp, review(p, wProp).digest)).wiki_id

  // Create 1 valid decision, 1 decision to reject, and 1 hypothesis (missing evidence -> hold on approve)
  const id1 = withProject(f.binding, p => propose(p, {
    request_id: 'cli-1',
    task_id: 'T-cli',
    kind: 'decision',
    basis: 'user_statement',
    claim: 'CLI 일괄 승인 항목',
    evidence_ids: [ev]
  })).proposal_id
  const id2 = withProject(f.binding, p => propose(p, {
    request_id: 'cli-2',
    task_id: 'T-cli',
    kind: 'decision',
    basis: 'user_statement',
    claim: 'CLI 일괄 거절 항목',
    evidence_ids: []
  })).proposal_id
  const id3 = withProject(f.binding, p => propose(p, {
    request_id: 'cli-3',
    task_id: 'T-cli',
    kind: 'correction',
    basis: 'observed',
    target_id: wikiId,
    claim: 'CLI 가설 정정',
    evidence_ids: [ev]
  })).proposal_id
  // Add a competing correction also targeting wikiId so approving id3 makes id4 STALE_TARGET
  const id4 = withProject(f.binding, p => propose(p, {
    request_id: 'cli-4',
    task_id: 'T-cli',
    kind: 'correction',
    basis: 'observed',
    target_id: wikiId,
    claim: 'CLI 경합 정정',
    evidence_ids: [ev]
  })).proposal_id

  const order = withProject(f.binding, p => pendingReviews(p).pending)
  assert.equal(order.length, 4)

  // Map choices according to pendingReviews order: approve id1, reject id2, approve id3, approve id4 (becomes STALE_TARGET if id3 precedes id4, or vice versa)
  const choices = order.map(id => id === id2 ? 'r' : 'a').join('\n') + '\n'
  const res = f.cliJson(['review', '--interactive', '--json'], choices)

  assert.deepEqual(res.counts, { approved: 2, rejected: 1, held: 1 })
  assert.deepEqual(res.rejected.map(x => x.proposal_id), [id2])
  assert.equal(res.held[0].reason, 'STALE_TARGET')
  assert.equal(res.summary_line, '승인 2건 / 거절 1건 / 보류 1건 (STALE_TARGET 1건)')
  assert.ok([id1, id3, id4].includes(res.approved[0].proposal_id))
  assert.ok([id3, id4].includes(res.held[0].proposal_id))
})

test('existing linked check does not revive a rejected decision on the next unchanged sync', async t => {
  const f = setup(t)
  const logs = join(f.dir, 'logs')
  mkdirSync(logs)
  const manifest = join(f.dir, 'scope.json')
  writeFileSync(manifest, JSON.stringify([{ source:'codex', root:logs }]))
  const ev = check(f.binding,'T-fp',[],[process.execPath,'-e','process.exit(0)'],undefined,'cache').evidence_id
  makeCodexSession(join(logs,'s.jsonl'),f.root,'s1',[
    {role:'user',text:'task_id=T-fp\n앞으로 캐시 마이그레이션을 진행한다'},
    {role:'assistant',text:'검증 완료 '+ev}
  ])
  enableSync(f.binding,manifest,enableSync(f.binding,manifest).digest)
  const first = await runSync(f.binding)
  const [id] = first.boundaries.proposal_ids
  assert.ok(id)
  withProject(f.binding,p=>reject(p,id,review(p,id).digest))
  const second = await runSync(f.binding)
  assert.equal(second.added_events,0)
  assert.deepEqual(second.boundaries.proposal_ids,[])
  assert.equal(withProject(f.binding,p=>projectStatus(p).pending),0)
})

test('bulk approval previews remaining decisions and requires confirmation', t => {
  const f = setup(t)
  for (const claim of ['first decision','second decision']) {
    f.cliJson(['propose'],{request_id:claim.replace(' ','-'),task_id:'T',kind:'decision',
      basis:'user_statement',claim,evidence_ids:[]})
  }
  const cancelled = f.cliRaw(['review','--interactive'],'A\nn\n')
  assert.match(cancelled.stdout,/second decision[\s\S]*위 선택/)
  assert.equal(f.cliJson(['status']).pending,2)
  f.cliRaw(['review','--interactive'],'A\ny\n')
  assert.equal(f.cliJson(['status']).approved,2)
})

for (const phase of ['dirty','seg','clean']) test(`failed ${phase} publication cleans unconsumed staged files`, t => {
  const f = setup(t)
  withProject(f.binding,()=>{})
  const batch = {project_id:f.binding.project_id,session_id:'tmp-test',host:'codex',start:0,
    cursor:{format:'jsonl',position:128,fingerprint:'a'.repeat(64)},
    events:[{project_id:f.binding.project_id,role:'user',observed_at:'2026-12-15T01:00:00.000Z',
      visibility:'public',body:'저장 실패 시험'}]}
  const original=fs.renameSync
  let injected=false
  t.mock.method(fs,'renameSync',(src,dest)=>{
    if (String(src).includes(`.session-${phase}-`)) {
      injected=true
      throw new Error('injected rename failure')
    }
    return original(src,dest)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(()=>storeSession(f.binding,batch))
    assert.ok(injected)
    assert.deepEqual(readdirSync(f.data).filter(name=>name.endsWith('.tmp')),[])
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('pending correction identifies another active copy before interactive confirmation', t => {
  const f = setup(t)
  const task = 'transport'
  const ev = check(f.binding, task, [], [process.execPath, '-e', 'process.exit(0)']).evidence_id
  const claim = 'Always use TLS for external requests.'
  const submit = (request_id, task_id, text, target_id) => withProject(f.binding, p => propose(p, {
    request_id, task_id, claim: text, kind: target_id ? 'correction' : 'decision',
    basis: target_id ? 'observed' : 'user_statement', target_id, evidence_ids: target_id ? [ev] : []
  }).proposal_id)
  const publish = id => withProject(f.binding, p => approve(p, id, review(p, id).digest).wiki_id)
  const target = publish(submit('old', task, 'Never use TLS for loopback requests.'))
  const id = submit('replace', task, claim, target)
  const pending = () => withProject(f.binding, p => pendingReviews(p).items.find(x => x.proposal_id === id))
  const digest = pending().digest
  publish(submit('unrelated', 'another', claim))
  assert.equal(pending().duplicate_wiki_id, undefined)
  const copy = publish(submit('copy', task, claim.replace('TLS', 'ＴＬＳ')))
  assert.equal(pending().duplicate_wiki_id, copy)
  assert.equal(pending().digest, digest)
  const out = f.cliRaw(['review', '--interactive'], 'A\nn\n').stdout
  assert.ok(out.includes(copy) && out.indexOf(copy) < out.indexOf('[y/N]'))
  assert.equal(pending().target_id, target)
  publish(submit('retire', task, 'Always use TLS for internal requests.', copy))
  assert.equal(pending().duplicate_wiki_id, undefined)
  const latest = publish(id)
  submit('same-target', task, claim, latest)
  const [same] = withProject(f.binding, p => pendingReviews(p).items)
  assert.equal(same.target_id, latest)
  assert.equal(same.duplicate_wiki_id, undefined)
})

test('keeping both rules publishes a reviewed correction without retiring its target', t => {
  const f = setup(t)
  const task = 'config'
  const old = 'Never use YAML for test configuration.'
  const next = 'Always use YAML for production configuration.'
  const run = fn => withProject(f.binding, fn)
  const publish = (request_id, claim) => run(p => {
    const { proposal_id: id } = propose(p, { request_id, task_id: task, claim, kind: 'decision', basis: 'user_statement', evidence_ids: [] })
    return approve(p, id, review(p, id).digest).wiki_id
  })
  const passed = label => check(f.binding, task, [], [process.execPath, '-e', 'process.exit(0)'], undefined, label).evidence_id
  const target = publish('old', old)
  const first = passed('first')
  const { session_key } = storeSession(f.binding, {
    project_id: f.binding.project_id, session_id: 'scope', host: 'codex', start: 0,
    cursor: { format: 'jsonl', position: 500, fingerprint: 'a'.repeat(64) },
    events: [{ project_id: f.binding.project_id, role: 'user', observed_at: '2026-12-22T01:00:00.000Z', visibility: 'public', body: next }]
  })
  const discover = evidence_ids => {
    const input = { ranges: [{ session_key, first_seq: 0, last_seq: 0 }], evidence_ids, discover: true }
    return derive(f.binding, task, input, derive(f.binding, task, input).digest)
  }
  discover([first])
  const [item] = run(p => pendingReviews(p).items)
  assert.deepEqual([item.category, item.target_id], ['correction', target])
  const id = item.proposal_id
  const active = () => f.cliJson(['recall', '--json'], { query: 'YAML' }).wiki.map(w => w.id).sort()

  // The choice is offered only for corrections and still needs the reviewed digest.
  const plain = run(p => propose(p, { request_id: 'plain', task_id: task, claim: 'Store logs in UTC.', kind: 'decision', basis: 'user_statement', evidence_ids: [] }).proposal_id)
  assert.throws(() => run(p => approve(p, plain, review(p, plain).digest, true)), /CONFLICT/)
  assert.throws(() => run(p => approve(p, id, 'b'.repeat(64), true)), /CONFLICT/)
  assert.deepEqual(active(), [target])
  const order = run(p => pendingReviews(p).pending)
  const out = f.cliRaw(['review', '--interactive'], order.map(x => x === id ? 'k' : 'k\ns').join('\n') + '\n').stdout
  assert.equal(out.split('k:둘 다 유지').length, 2)
  assert.match(out, /승인 1건 \/ 거절 0건 \/ 보류 1건/)

  const kept = run(p => approve(p, id, item.digest, true).wiki_id)
  assert.throws(() => run(p => approve(p, id, item.digest)), /CONFLICT/)
  const both = [target, kept].sort()
  assert.deepEqual(active(), both)
  f.cliJson(['reindex', '--json'])
  assert.deepEqual(active(), both)
  run(p => {
    const wiki = p.entries.get(kept).record
    assert.equal(wiki.type, 'decision')
    assert.deepEqual(wiki.refs.map(r => r.relation), ['proposal', 'evidence'])
  })

  // Neither the same span nor a later check offers the replacement again.
  discover([first])
  discover([first, passed('second')])
  assert.deepEqual(run(p => pendingReviews(p).items.filter(x => x.category === 'correction')), [])
})

test('ordinary and bulk approval of a correction still replace its target', t => {
  const f = setup(t)
  const ev = check(f.binding, 'mode', [], [process.execPath, '-e', 'process.exit(0)']).evidence_id
  const submit = (request_id, claim, target_id) => withProject(f.binding, p => propose(p, {
    request_id, task_id: 'mode', claim, kind: target_id ? 'correction' : 'decision',
    basis: target_id ? 'observed' : 'user_statement', target_id, evidence_ids: target_id ? [ev] : []
  }).proposal_id)
  const digest = id => withProject(f.binding, p => review(p, id).digest)
  const base = submit('base', 'Never use YAML here.')
  const first = f.cliJson(['approve', base, '--digest', digest(base), '--json']).wiki_id
  const one = submit('one', 'Always use YAML here.', first)
  const second = f.cliJson(['approve', one, '--digest', digest(one), '--json']).wiki_id
  submit('two', 'Never use YAML here again.', second)
  assert.equal(f.cliJson(['review', '--interactive', '--json'], 'A\ny\n').counts.approved, 1)
  const [latest, ...rest] = f.cliJson(['recall', '--json'], { query: 'YAML' }).wiki
  assert.deepEqual(rest, [])
  // The flag reaches the same path; a retired target cannot be kept.
  const three = submit('three', 'Use YAML for release files.', latest.id)
  const reviewed = digest(three)
  const rival = submit('rival', 'Use TOML here.', latest.id)
  const late = submit('late', 'Use JSON here.', latest.id)
  const stale = digest(late)
  f.cliJson(['approve', three, '--digest', reviewed, '--keep-target', '--json'])
  assert.equal(f.cliJson(['recall', '--json'], { query: 'YAML' }).wiki.length, 2)
  f.cliJson(['approve', rival, '--digest', digest(rival), '--json'])
  const held = withProject(f.binding, p => applyBatchReview(p, [{ proposal_id: late, action: 'keep_both', digest: stale }]))
  assert.deepEqual([held.counts, held.held[0].reason], [{ approved: 0, rejected: 0, held: 1 }, 'STALE_TARGET'])
})

test('a rule queued by the host and by session discovery is marked as the same text without merging', t => {
  const f = setup(t)
  const claim = 'Never use tree.set() from client code.'
  const submit = (request_id, task_id, text = claim) => withProject(f.binding, p => propose(p, {
    request_id, task_id, claim: text, kind: 'preference', basis: 'user_statement', evidence_ids: []
  }).proposal_id)
  const { session_key } = storeSession(f.binding, {
    project_id: f.binding.project_id, session_id: 'rule', host: 'claude', start: 0,
    cursor: { format: 'jsonl', position: 500, fingerprint: 'c'.repeat(64) },
    events: [{ project_id: f.binding.project_id, role: 'user', observed_at: '2026-12-22T01:00:00.000Z', visibility: 'public', body: 'Edit greet.js please. ' + claim }]
  })
  const host = submit('host', 'client')
  submit('elsewhere', 'another')
  const input = { ranges: [{ session_key, first_seq: 0, last_seq: 0 }], discover: true }
  const found = derive(f.binding, 'client', input, derive(f.binding, 'client', input).digest).proposal_ids[0]
  const items = () => withProject(f.binding, p => pendingReviews(p).items)
  const marks = () => Object.fromEntries(items().map(i => [i.proposal_id, [i.duplicate_proposal_id, i.duplicate_wiki_id]]))
  const before = marks()
  assert.equal(Object.keys(before).length, 3)
  // Whichever is listed later points at the earlier one. Another task stays unmarked.
  const [first, second] = items().filter(i => i.task_id === 'client').map(i => i.proposal_id)
  assert.deepEqual([before[first], before[second]], [[undefined, undefined], [first, undefined]])
  assert.equal(Object.values(before).filter(([p, w]) => p || w).length, 1)
  const out = f.cliRaw(['review', '--interactive', '--task', 'client'], 's\ns\n').stdout
  assert.equal(out.split('앞의 대기 항목과 같은 문안입니다').length, 2)

  const digest = items().find(i => i.proposal_id === found).digest
  const wiki = withProject(f.binding, p => approve(p, host, review(p, host).digest).wiki_id)
  assert.deepEqual(marks()[found], [undefined, wiki])
  assert.equal(items().find(i => i.proposal_id === found).digest, digest)
  assert.match(f.cliRaw(['review', '--interactive', '--task', 'client'], 's\n').stdout, /같은 기록이 하나 더 생깁니다/)
  assert.ok(Object.values(marks()).filter(([, w]) => w).length === 1)
})
