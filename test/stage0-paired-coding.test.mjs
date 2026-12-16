import test from 'node:test'
import assert from 'node:assert/strict'
import { codingGold, codingInputs, cutoff, validateInputs } from '../research/stage0/coding-cases.mjs'
import { runPairedCoding, verifyExit, verifyPairedCoding } from '../research/stage0/execution.mjs'
import { pairedExample, pairKey, scorePairs } from '../research/stage0/paired.mjs'

const codes = {
  valid: 'STOCK_FLOOR', body: 'DOUBLE_SCALE', config: 'STALE_RATE',
  revoked: 'OLD_POLICY', family: 'CONSENT_SCOPE', unrelated: 'EMPTY_WORD'
}

test('two isolated runs execute six positive and six assertion-specific negative controls each', () => {
  const result = runPairedCoding()
  assert.equal(result.metadata.repetitions, 2)
  assert.equal(result.metadata.model, 'scripted')
  assert.equal(result.metadata.goldHash, 'b5b3584dfa44fa9faf90eb9a8bd97993e587f2f2da06234f5df72c8f69702736')
  assert.equal(result.metadata.inputHash, '1fb26a9b9c0a4f4f7d36e1e6f0f363c0524cd2544152f9d59f14f225c3dfbf97')
  assert.deepEqual(result.cases.map(c => c.id), Object.keys(codes))
  for (const { id, positive, negative } of result.cases) {
    assert.deepEqual(positive, { exit: 0, failure: null })
    assert.deepEqual(negative, { exit: 1, failure: codes[id] })
  }
  assert.deepEqual(result.scope, { primary: 'active', sibling: 'disabled',
    attribution: 'CWD_SIBLING_WORKTREE_UNAPPROVED', siblingWiki: 1, foreignWiki: 0 })
  assert.doesNotMatch(JSON.stringify(result), /module\.exports|vectors|[a-z]:[\\/]|\/home\//i)
  for (const mutate of [
    r => r.cases.pop(), r => r.cases.push(r.cases[0]),
    r => { r.scope.foreignWiki = 1 }, r => { r.scope.sibling = 'active' },
    r => { r.cases[0].negative.failure = 'WRONG' }, r => { r.arithmeticExample.N = 5 }
  ]) {
    const copy = structuredClone(result)
    mutate(copy)
    assert.throws(() => verifyPairedCoding(copy))
  }
})

test('a crash, wrong assertion, timeout or unexpected success cannot satisfy a negative control', () => {
  const run = { signal: null, status: 1, stderr: '', stdout: codes.valid }
  for (const delta of [{ stderr: 'SyntaxError' }, { signal: 'SIGTERM' }, { error: new Error('timeout') },
    { stdout: codes.config }, { stdout: '' }, { status: 0 }, { status: null }]) {
    assert.throws(() => verifyExit({ ...run, ...delta }, codes.valid))
  }
})

test('sealed inputs exclude future fixes, test vectors, commands and duplicate tasks', () => {
  const inputs = codingInputs()
  validateInputs(inputs.toReversed())
  for (const c of inputs) {
    assert.deepEqual(Object.keys(c).sort(), ['history', 'id', 'task', 'tree'])
    assert.ok(c.history.every(([time]) => time <= cutoff))
    assert.ok(!JSON.stringify(c).includes(codes[c.id]))
  }
  const hidden = codingGold().valid
  for (const change of [
    a => a.pop(), a => { a[0] = a[1] },
    a => { a[0].tree.main = hidden.positive },
    a => { a[0].history[0][0] = '2026-12-10T00:00:00.001Z' },
    a => { a[0].history[0][1] = hidden.positive },
    a => { a[0].task += JSON.stringify(hidden.vectors) },
    a => { a[0].tree.command = 'untrusted' }
  ]) {
    const copy = codingInputs()
    change(copy)
    assert.throws(() => validateInputs(copy))
  }
})

test('asymmetric transitions preserve direction, denominators and order independence', () => {
  const { plan, rows } = pairedExample()
  assert.equal(pairKey(rows[0].unit), pairKey(rows[1].unit))
  const r = scorePairs(plan, rows)
  assert.deepEqual([r.n00, r.n01, r.n10, r.n11, r.N], [1, 2, 1, 2, 6])
  assert.deepEqual(r.net, { numerator: 1, denominator: 6, value: 1 / 6, reason: null })
  assert.deepEqual(r.regression, { numerator: 1, denominator: 3, value: 1 / 3, reason: null })
  assert.deepEqual([r.xSuccess.value, r.ySuccess.value], [3 / 6, 4 / 6])
  assert.deepEqual([r.xSuccess.denominator, r.ySuccess.denominator], [6, 6])
  assert.deepEqual(scorePairs({ ...plan, scenarios: plan.scenarios.toReversed() }, rows.toReversed()), r)
  const reverse = scorePairs({ ...plan, arms: plan.arms.toReversed() }, rows)
  assert.deepEqual([reverse.n01, reverse.n10, reverse.net.value, reverse.regression.value], [1, 2, -1 / 6, 2 / 4])
  rows[1].failure = 'DISTINCT'
  const changed = scorePairs(plan, rows)
  assert.deepEqual(changed.byArm.map(a => a.recurrence.value), [1, 0])
  assert.deepEqual(changed.regression, r.regression)
})

test('no baseline successes and no valid pairs each report explicit zero denominators', () => {
  const { plan, rows } = pairedExample()
  const zero = { numerator: 0, denominator: 0, value: null, reason: 'zero_denominator' }
  const one = scorePairs({ ...plan, scenarios: plan.scenarios.slice(0, 1) }, rows.slice(0, 2))
  assert.deepEqual(one.regression, zero)
  assert.equal(one.net.value, 0)
  for (const row of rows.filter(r => r.arm.id === 'A')) Object.assign(row, { status: 'account', failure: null })
  const r = scorePairs(plan, rows)
  assert.equal(r.N, 0)
  assert.equal(r.excluded.pairs, 6)
  for (const ratio of [r.net, r.xSuccess, r.ySuccess, r.regression, r.byArm[1].recurrence]) assert.deepEqual(ratio, zero)
})

test('timeouts and exhausted task budgets are losses, infrastructure and account errors exclude pairs', () => {
  const { plan, rows } = pairedExample()
  Object.assign(rows[3], { status: 'timeout', elapsedMs: 5000 })
  Object.assign(rows[6], { status: 'budget', tokens: 1000 })
  Object.assign(rows[8], { status: 'account', failure: null })
  Object.assign(rows[11], { status: 'infrastructure' })
  const r = scorePairs(plan, rows)
  assert.deepEqual(r.excluded, { pairs: 2, account: 1, infrastructure: 1 })
  assert.deepEqual([r.N, r.n00, r.n01, r.n10, r.n11], [4, 2, 1, 1, 0])
  assert.deepEqual(r.byArm.map(a => [a.budget, a.timeout]), [[1, 0], [0, 1]])
})

test('arm configurations A through G, cost and reach use declared units and missing reasons', () => {
  for (const [x, y] of [['A', 'B'], ['C', 'D'], ['E', 'F'], ['C', 'G']]) {
    const { plan, rows } = pairedExample(x, y)
    for (const row of rows.filter(r => r.arm.id === x)) {
      Object.assign(row, { costUSD: 0.25, costReason: null, beforeEdit: false, beforeEditReason: null })
    }
    const [a, b] = scorePairs(plan, rows).byArm
    assert.equal(a.costUSD, 1.5)
    assert.equal(a.beforeEdit.value, 0)
    assert.deepEqual([b.costUSD, b.costReason, b.beforeEdit, b.beforeEditReason],
      [null, 'not_measured', null, 'not_measured'])
  }
  const { plan, rows } = pairedExample('E', 'F')
  plan.arms[1].evidenceTokens++
  assert.throws(() => scorePairs(plan, rows))
})

test('pre-registration rejects missing, duplicate, drifting, cross-split or future units', () => {
  for (const mutate of [
    ({ rows }) => rows.pop(), ({ rows }) => rows.push(rows[0]),
    ({ plan }) => plan.scenarios.push(plan.scenarios[0]),
    ({ plan }) => { plan.arms[1] = plan.arms[0] },
    ({ plan }) => { plan.scenarios[0].unit.latestInput = '2026-12-10T00:00:00.001Z' },
    ({ plan }) => { plan.scenarios[0].unit.cutoff = 'invalid' },
    ({ plan }) => Object.assign(plan.scenarios[1].unit, { family: plan.scenarios[0].unit.family, split: 'holdout' }),
    ({ rows }) => { rows[0].unit.budget.edits++ },
    ...Object.entries({ id: 'other', model: 'other', host: 'other', repeat: 2, repository: 'repo',
      family: 'related', base: 'a'.repeat(40), tree: 'b'.repeat(64), cutoff: '2026-12-09T00:00:00.000Z',
      goldVersion: 'v2', goldHash: 'c'.repeat(64), inputHash: 'd'.repeat(64) })
      .map(([key, value]) => ({ rows }) => { rows[0].unit[key] = value })
  ]) {
    const data = pairedExample()
    mutate(data)
    assert.throws(() => scorePairs(data.plan, data.rows))
  }
})

test('external observations are data only and reject malformed statuses, measurements and extra fields', () => {
  for (const mutate of [
    r => { r.command = 'untrusted' }, r => { r.unit.path = 'untrusted' },
    r => { r.arm.mode = 'unknown' }, r => { r.arm.command = 'untrusted' },
    r => { r.unit.budget.seconds = 5 }, r => { r.unit.budget.tokens = 0 },
    r => { r.unit.goldHash = r.unit.inputHash }, r => { r.unit.repeat = 0 },
    r => { delete r.elapsedMs }, r => { r.elapsedMs = NaN }, r => { r.elapsedMs = -1 },
    r => { r.elapsedMs = 5001 }, r => { r.tokens = 1001 }, r => { r.edits = 0.5 },
    r => { r.failure = null }, r => { r.status = 'skip' }, r => { r.status = 'unknown' },
    r => Object.assign(r, { status: 'timeout', failure: null, elapsedMs: 4999 }),
    r => Object.assign(r, { status: 'budget', failure: null }),
    r => Object.assign(r, { costUSD: Infinity, costReason: null }),
    r => Object.assign(r, { costUSD: -1, costReason: null }),
    r => { r.costReason = null }, r => { r.beforeEditReason = null }
  ]) {
    const { plan, rows } = pairedExample()
    mutate(rows[0])
    assert.throws(() => scorePairs(plan, rows))
  }
})
