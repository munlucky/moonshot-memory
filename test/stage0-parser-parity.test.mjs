import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { resolve } from 'node:path'
import { PRIVACY_SENTINELS } from './fixtures/real-session-shapes.mjs'
import { parserGold } from '../research/stage0/parser-cases.mjs'
import { compareEvents, runParserParity, verifyParserParity, watchReads } from '../research/stage0/parser-parity.mjs'

test('read guard fails closed on sync and asynchronous body access even if the caller catches', () => {
  const path = resolve('synthetic-denied.jsonl')
  const guard = watchReads(path)
  try {
    guard.assertUntouched()
    assert.throws(() => readFileSync(path), /unauthorized transcript read/)
    assert.throws(() => open(path), /unauthorized transcript read/)
    assert.throws(() => guard.assertUntouched(), /unauthorized opens/)
  } finally {
    guard.restore()
  }
})

test('event scorer distinguishes missing, extra, repeated, wrong owner, order, mask and body', () => {
  const expected = parserGold()[0].events
  const events = expected.map(e => [...e, undefined, true])
  assert.equal(compareEvents(expected, events), 2)
  assert.throws(() => compareEvents(expected, events.slice(1)), /missing/)
  assert.throws(() => compareEvents(expected, [...events, ['extra']]), /extra/)
  assert.throws(() => compareEvents(expected, [...events, events[0]]), /duplicate/)
  assert.throws(() => compareEvents(expected, events.toReversed()), /order/)
  for (const [column, value, reason] of [[5, false, /attribution/], [2, 'clear', /masking/], [3, 'wrong', /content/]]) {
    const copy = structuredClone(events)
    copy[0][column] = value
    assert.throws(() => compareEvents(expected, copy), reason)
  }
})

test('four isolated synthetic hosts reproduce audit, selected events, persisted L0 and incremental replay', () => {
  const report = runParserParity()
  assert.deepEqual(runParserParity(), report)
  assert.equal(report.metadata.goldHash, '3dcdae8ee52866fd6698901b30e12a6cd5e9f4c19618ac7f53c0810f2dff07b7')
  assert.equal(report.metadata.qwenChildren, 'synthetic_unobserved')
  assert.deepEqual(report.hosts.map(({ host, files: f, sessions: s, events: e }) =>
    [host, f.discovered, f.analyzed, f.allowed, s.eligible, s.stored, e.expected, e.parserMatched, e.eligible, e.l0]), [
    ['codex', 2, 2, 1, 1, 1, 2, 2, 2, 2],
    ['claude', 4, 3, 2, 2, 2, 7, 7, 5, 5],
    ['agy', 3, 2, 2, 2, 2, 4, 3, 4, 4],
    ['qwen', 3, 3, 1, 1, 1, 3, 3, 2, 2]
  ])
  const row = id => report.cases.find(c => c.id === id)
  assert.equal(row('CX-other').reason, 'PROJECT_MISMATCH')
  assert.equal(row('CL-meta').reason, 'SIDECAR_META_JSON')
  assert.equal(report.metaInspected, 1)
  assert.equal(row('CL-child').audit, 'partial:INCOMPLETE_TURN')
  assert.equal(row('CL-child').terminal, false)
  assert.equal(row('CL-child').stored, 3)
  assert.equal(row('CL-tail').stored, 0)
  assert.equal(row('AG-denied').reason, 'PROJECT_UNKNOWN')
  assert.equal(report.unauthorizedBytes, 0)
  assert.equal(row('AG-cli').maskingDifference, 'masked_to_held')
  assert.equal(row('QW-orphan').reason, 'PARENT_UNKNOWN')
  assert.equal(row('QW-child').reason, 'INCOMPLETE_TURN')
  assert.equal(row('QW-main').duplicates, 1)
  assert.deepEqual([report.incrementalReads, report.appended, report.replayAdded], [1, 2, 0])
  const serialized = JSON.stringify(report)
  assert.doesNotMatch(serialized, /PUBLIC_FIXTURE|SENTINEL|transcript\.jsonl|session_key|binding_id/)
  for (const marker of Object.values(PRIVACY_SENTINELS.syntheticSecretsInBody)) {
    assert.ok(!serialized.includes(marker))
    assert.throws(() => verifyParserParity({ ...report, marker }), /sensitive marker/)
  }
  for (const change of [
    r => r.cases.pop(),
    r => r.cases.push(r.cases[0]),
    r => { r.cases[0].status = 'SKIPPED' },
    r => { r.hosts[2].events.parserMatched++ },
    r => { r.hosts[0].files.discovered = 1277 },
    r => { r.unauthorizedBytes = 1 },
    r => { r.replayAdded = 1 }
  ]) {
    const copy = structuredClone(report)
    change(copy)
    assert.throws(() => verifyParserParity(copy))
  }
})
