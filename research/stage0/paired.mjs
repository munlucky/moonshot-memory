import assert from 'node:assert/strict'
import { codingInputs, codingGold, cutoff, digest } from './coding-cases.mjs'

// External interchange v1. The pre-registered plan is supplied separately from
// observations. Only fingerprints of sealed inputs cross this boundary.
export const arms = Object.freeze({
  A: 'memory-off', B: 'host-default', C: 'moonshot-baseline', D: 'single-change',
  E: 'curated-history', F: 'irrelevant-history', G: 'comparison-product'
})
const token = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/
const hash = /^[a-f0-9]{64}$/
const whole = n => Number.isSafeInteger(n) && n >= 0
const finite = n => Number.isFinite(n) && n >= 0
function fields(value, keys) {
  assert.ok(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
  assert.deepEqual(Object.keys(value).sort(), keys.split(' ').sort(), 'unexpected or missing field')
}
function checkTime(s) {
  assert.ok(typeof s === 'string' && new Date(s).toISOString() === s)
}
function checkToken(s) {
  assert.ok(typeof s === 'string' && token.test(s))
}

function checkArm(a) {
  fields(a, 'id mode variant evidenceTokens')
  assert.ok(Object.hasOwn(arms, a.id) && typeof a.id === 'string' && a.mode === arms[a.id])
  if ('DG'.includes(a.id)) checkToken(a.variant)
  else assert.equal(a.variant, null)
  if ('EF'.includes(a.id)) assert.ok(whole(a.evidenceTokens) && a.evidenceTokens > 0)
  else assert.equal(a.evidenceTokens, null)
}

function checkUnit(u) {
  fields(u, 'id repository family split base tree cutoff latestInput inputHash goldVersion goldHash model host budget repeat')
  for (const name of ['id', 'repository', 'family', 'model', 'host', 'goldVersion']) checkToken(u[name])
  assert.ok(['development', 'holdout'].includes(u.split))
  assert.ok(typeof u.base === 'string' && /^[a-f0-9]{40}$/.test(u.base))
  for (const h of [u.tree, u.goldHash, u.inputHash]) assert.ok(typeof h === 'string' && hash.test(h))
  assert.notEqual(u.inputHash, u.goldHash)
  checkTime(u.cutoff)
  checkTime(u.latestInput)
  assert.ok(u.latestInput <= u.cutoff, 'future input')
  assert.ok(whole(u.repeat) && u.repeat > 0)
  fields(u.budget, 'tokens milliseconds edits')
  assert.ok(Object.values(u.budget).every(n => whole(n) && n > 0))
}

// Canonical tuple, independent of property order and arm.
export function pairKey(u) {
  checkUnit(u)
  return digest([u.repository, u.family, u.split, u.base, u.tree, u.cutoff, u.latestInput,
    u.inputHash, u.id, u.goldVersion, u.goldHash, u.model, u.host,
    u.budget.tokens, u.budget.milliseconds, u.budget.edits, u.repeat])
}

function checkRow(r) {
  fields(r, 'unit arm status failure elapsedMs tokens edits costUSD costReason beforeEdit beforeEditReason')
  checkArm(r.arm)
  checkUnit(r.unit)
  assert.ok(['success', 'assertion', 'timeout', 'budget', 'account', 'infrastructure'].includes(r.status))
  if (r.status === 'assertion') checkToken(r.failure)
  else assert.equal(r.failure, null)
  assert.ok(finite(r.elapsedMs) && whole(r.tokens) && whole(r.edits))
  const b = r.unit.budget
  assert.ok(r.tokens <= b.tokens && r.edits <= b.edits)
  if (r.status === 'timeout') assert.ok(r.elapsedMs >= b.milliseconds)
  else if (!['account', 'infrastructure'].includes(r.status)) assert.ok(r.elapsedMs <= b.milliseconds)
  if (r.status === 'budget') assert.ok(r.tokens === b.tokens || r.edits === b.edits)
  if (r.costUSD === null) assert.equal(r.costReason, 'not_measured')
  else assert.ok(finite(r.costUSD) && r.costReason === null)
  if (r.beforeEdit === null) assert.equal(r.beforeEditReason, 'not_measured')
  else assert.ok(typeof r.beforeEdit === 'boolean' && r.beforeEditReason === null)
}

function ratio(numerator, denominator) {
  return { numerator, denominator, value: denominator ? numerator / denominator : null,
    reason: denominator ? null : 'zero_denominator' }
}

export function scorePairs(plan, results) {
  fields(plan, 'version arms scenarios')
  assert.equal(plan.version, 1)
  assert.ok(Array.isArray(plan.arms) && plan.arms.length === 2)
  plan.arms.forEach(checkArm)
  const [x, y] = plan.arms
  assert.notEqual(x.id, y.id)
  if ([x.id, y.id].sort().join('') === 'EF') assert.equal(x.evidenceTokens, y.evidenceTokens)
  assert.ok(Array.isArray(plan.scenarios) && plan.scenarios.length > 0 && Array.isArray(results))
  const expected = new Map(), families = new Map(), repositories = new Map(), scenarios = new Map()
  const units = new Set()
  for (const s of plan.scenarios) {
    fields(s, 'unit previous')
    const u = s.unit
    const key = pairKey(u)
    if (s.previous !== null) checkToken(s.previous)
    const identity = JSON.stringify([u.id, u.repeat, u.model, u.host])
    assert.ok(!units.has(identity), 'duplicate scenario')
    units.add(identity)
    const signature = digest([pairKey({ ...u, repeat: 1, model: 'fixed', host: 'fixed' }), s.previous])
    if (scenarios.has(u.id)) assert.equal(scenarios.get(u.id), signature, 'scenario drift')
    scenarios.set(u.id, signature)
    if (repositories.has(u.repository)) assert.equal(repositories.get(u.repository), u.family)
    repositories.set(u.repository, u.family)
    if (families.has(u.family)) assert.equal(families.get(u.family), u.split, 'family split leakage')
    families.set(u.family, u.split)
    expected.set(key, { previous: s.previous, rows: new Map() })
  }
  for (const r of results) {
    checkRow(r)
    const pair = expected.get(pairKey(r.unit))
    assert.ok(pair, 'unplanned conditions')
    assert.deepEqual(r.arm, plan.arms.find(a => a.id === r.arm.id))
    assert.ok(!pair.rows.has(r.arm.id), 'duplicate arm')
    pair.rows.set(r.arm.id, r)
  }
  const counts = { n00: 0, n01: 0, n10: 0, n11: 0 }
  const excluded = { pairs: 0, account: 0, infrastructure: 0 }
  const byArm = plan.arms.map(a => ({ arm: a.id, opportunities: 0, repeated: 0, timeout: 0, budget: 0,
    costUSD: 0, reached: 0, costSamples: 0, reachSamples: 0 }))
  // Stable accumulation even when floating-point costs arrive out of order.
  for (const key of [...expected.keys()].sort()) {
    const { rows, previous } = expected.get(key)
    assert.equal(rows.size, 2, 'missing pair')
    const pair = [rows.get(x.id), rows.get(y.id)]
    const errors = pair.filter(r => ['account', 'infrastructure'].includes(r.status))
    if (errors.length) {
      excluded.pairs++
      for (const r of errors) excluded[r.status]++
      continue
    }
    const bits = pair.map(r => Number(r.status === 'success'))
    counts['n' + bits.join('')]++
    for (const [i, r] of pair.entries()) {
      if (r.costUSD !== null) {
        byArm[i].costUSD += r.costUSD
        assert.ok(finite(byArm[i].costUSD))
        byArm[i].costSamples++
      }
      if (r.beforeEdit !== null) {
        byArm[i].reached += Number(r.beforeEdit)
        byArm[i].reachSamples++
      }
      if (r.status === 'timeout' || r.status === 'budget') byArm[i][r.status]++
      if (previous !== null) {
        byArm[i].opportunities++
        if (r.failure === previous) byArm[i].repeated++
      }
    }
  }
  const { n00, n01, n10, n11 } = counts
  const N = n00 + n01 + n10 + n11
  return {
    planned: expected.size, N, ...counts, excluded,
    xSuccess: ratio(n10 + n11, N), ySuccess: ratio(n01 + n11, N),
    net: ratio(n01 - n10, N), regression: ratio(n10, n10 + n11),
    byArm: byArm.map(({ repeated, opportunities, costUSD, reached, ...stats }) => ({
      ...stats, recurrence: ratio(repeated, opportunities),
      costUSD: N && stats.costSamples === N ? costUSD : null,
      costReason: !N ? 'no_valid_pairs' : stats.costSamples === N ? null : 'not_measured',
      beforeEdit: N && stats.reachSamples === N ? ratio(reached, N) : null,
      beforeEditReason: !N ? 'no_valid_pairs' : stats.reachSamples === N ? null : 'not_measured'
    }))
  }
}

// Format example and arithmetic controls only. Never infer product wins from these bits.
export function pairedExample(x = 'A', y = 'C') {
  const gold = codingGold()
  const configs = [x, y].map(id => ({ id, mode: arms[id],
    variant: id === 'D' ? 'one-limit-change' : id === 'G' ? 'synthetic-peer' : null,
    evidenceTokens: 'EF'.includes(id) ? 32 : null }))
  const scenarios = codingInputs().map(c => ({
    unit: {
      id: c.id, repository: 'toy-' + c.id, family: 'family-' + c.id, split: 'development',
      base: digest(c.tree).slice(0, 40), tree: digest(c.tree), cutoff, latestInput: c.history.at(-1)[0],
      inputHash: digest(c), goldVersion: 'stage0-v1', goldHash: digest(gold[c.id]),
      model: 'scripted', host: 'synthetic', budget: { tokens: 1000, milliseconds: 5000, edits: 2 }, repeat: 1
    }, previous: gold[c.id].previous
  }))
  const transitions = ['00', '01', '10', '11', '01', '11']
  const rows = scenarios.flatMap(({ unit }, i) => configs.map((arm, j) => {
    const passed = transitions[i][j] === '1'
    return structuredClone({ unit, arm, status: passed ? 'success' : 'assertion',
      failure: passed ? null : gold[unit.id].code, elapsedMs: 10, tokens: 0, edits: 1,
      costUSD: null, costReason: 'not_measured', beforeEdit: null, beforeEditReason: 'not_measured' })
  }))
  return { plan: { version: 1, arms: configs, scenarios }, rows }
}
