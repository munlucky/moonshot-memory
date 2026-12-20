// node compare.mjs <results.jsonl> [repeat count] [comma-separated task list]
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const [, , file, repetitions = '3', selection] = process.argv
const rows = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
const tasks = selection ? selection.split(',') : [...new Set(rows.map(r => r.instance))]
const count = Number(repetitions)
assert(Number.isInteger(count) && count > 0 && tasks.length && new Set(tasks).size === tasks.length)
const arms = rows[0]?.design
assert(['AC', 'ACE', 'CD'].includes(arms))
const index = new Map()
const key = (id, k, arm) => JSON.stringify([id, k, arm])
for (const r of rows) {
  assert(r.design === arms && [...arms].includes(r.arm) && tasks.includes(r.instance))
  assert(r.model === rows[0].model && r.minutes === rows[0].minutes)
  assert(Number.isInteger(r.repeat) && r.repeat > 0 && r.repeat <= count)
  assert(r.status === 'ok' && !r.outside.length)
  assert(r.arm === 'C' || r.arm === 'D' || (!r.memoryCalls.length && !r.pastPrReturned))
  assert(['graded', 'no_edit', 'error'].includes(r.grade))
  assert(r.grade === 'error' ? r.resolved === null : typeof r.resolved === 'boolean')
  const id = key(r.instance, r.repeat, r.arm)
  assert(!index.has(id), 'duplicate trial ' + id)
  index.set(id, r)
}
const pairs = arms === 'ACE' ? ['AC', 'AE', 'EC'] : [arms]
const totals = Object.fromEntries(pairs.map(p => [p, { both: 0, neither: 0, leftOnly: 0, rightOnly: 0, excluded: 0 }]))
const results = {}
const clusters = new Map()
for (const id of tasks) {
  const repo = id.replace(/-\d+$/, '')
  if (!clusters.has(repo)) clusters.set(repo, Object.fromEntries(pairs.map(p => [p, { net: 0, n: 0 }])))
  const trials = []
  for (let k = 1; k <= count; k++) {
    const group = [...arms].map(a => index.get(key(id, k, a)))
    trials.push(group.map(r => !r ? '-' : r.grade === 'error' ? '?' : Number(r.resolved)).join(''))
    // Use the same denominator for all comparisons. Report missing or unmatched trials.
    const valid = group.every(r => r && r.resolved !== null && r.models.length === 1 &&
      r.models[0] === group[0].models[0])
    for (const p of pairs) {
      if (!valid) { totals[p].excluded++; continue }
      const [left, right] = [...p].map(a => index.get(key(id, k, a)).resolved)
      totals[p][left ? right ? 'both' : 'leftOnly' : right ? 'rightOnly' : 'neither']++
      const cluster = clusters.get(repo)[p]
      cluster.net += Number(right) - Number(left)
      cluster.n++
    }
  }
  results[id] = trials
}
// Resample whole repositories, keeping repetitions and arms paired.
for (const p of pairs) {
  const t = totals[p]
  const n = t.both + t.neither + t.leftOnly + t.rightOnly
  const successes = t.leftOnly + t.both
  t.valid = n
  t.netGain = n ? (t.rightOnly - t.leftOnly) / n : null
  t.regressionRate = successes ? t.leftOnly / successes : null
  const groups = [...clusters.values()].map(c => c[p]).filter(c => c.n)
  t.repositories = groups.length
  if (groups.length < 2) continue
  let seed = 20261221
  const samples = Array.from({ length: 10000 }, () => {
    let net = 0, total = 0
    for (let i = 0; i < groups.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const g = groups[Math.floor(seed / 2 ** 32 * groups.length)]
      net += g.net
      total += g.n
    }
    return net / total
  }).sort((a, b) => a - b)
  t.netGainInterval95 = [samples[249], samples[9749]]
}
function retrieval(arm) {
  const runs = rows.filter(r => r.arm === arm)
  return { runs: runs.length, called: runs.filter(r => r.memoryCalls.length).length,
    pastPrReturned: runs.filter(r => r.pastPrReturned).length }
}
console.log(JSON.stringify({ arms, models: [...new Set(rows.flatMap(r => r.models))],
  expected: tasks.length * count * arms.length, observed: rows.length,
  gradingErrors: rows.filter(r => r.grade === 'error').length,
  moonshot: retrieval('C'), withoutLocations: arms === 'CD' ? retrieval('D') : undefined,
  results, totals }, null, 2))
