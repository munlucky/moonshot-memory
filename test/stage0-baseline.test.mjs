import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { runBaseline, scoreClaims, validateClaims, verifyBaseline } from '../research/stage0/baseline.mjs'

const read = name => readFileSync(new URL('../research/' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const gold = JSON.parse(read('stage0/claims.json'))
const perfect = () => gold.cases.map(c => ({ id: c.id, claims: c.expected.map(a => a.span) }))

test('independent evidence inventory rejects missing labels, ambiguous spans and duplicate scenarios', () => {
  for (const change of [
    g => { g.cases = [] },
    g => g.cases.forEach(c => { c.expected = [] }),
    g => g.cases.pop(),
    g => g.cases.push(g.cases[0]),
    g => { g.cases[0].expected[0].scope = '' },
    g => { g.cases[4].expected[1] = g.cases[4].expected[0] }
  ]) {
    const copy = structuredClone(gold)
    change(copy)
    assert.throws(() => validateClaims(copy))
  }
  assert.throws(() => scoreClaims(gold, []))
  assert.throws(() => scoreClaims(gold, [...perfect(), perfect()[0]]))
})

test('equal claim counts cannot hide a changed target, inverted polarity or a duplicate', () => {
  const rows = perfect().reverse()
  assert.deepEqual(scoreClaims(gold, rows).totals,
    { expected: 10, outputs: 10, exact: 10, partial: 0, missing: 0, spurious: 0 })
  const byId = id => rows.find(c => c.id === id).claims
  byId('KO-DIRECT')[0] = byId('KO-DIRECT')[0].replace('청구기호', '일련번호')
  byId('EN-NEGATE')[0] = byId('EN-NEGATE')[0].replace('Never', 'Always')
  byId('EN-MULTI')[1] = byId('EN-MULTI')[0]
  const scored = scoreClaims(gold, rows)
  assert.deepEqual(scored.totals, { expected: 10, outputs: 10, exact: 7, partial: 0, missing: 3, spurious: 3 })
  for (const id of ['KO-DIRECT', 'EN-NEGATE']) {
    const c = scored.cases.find(c => c.id === id)
    assert.equal(c.spans[0].status, 'missing')
    assert.deepEqual(c.spurious, [0])
  }
})

test('two isolated product runs reproduce classification, clean path, boundary stages and controls', () => {
  const result = runBaseline()
  assert.deepEqual(runBaseline(), result)
  const { metadata, unit, pipeline, development } = result
  for (const [key, name] of Object.entries({
    dataset: 'decision-eval-dataset.json', probes: 'dev-probe-hashes.mjs', claims: 'stage0/claims.json',
    evaluator: 'stage0/baseline.mjs', legacy: 'decision-eval.mjs'
  })) {
    assert.equal(metadata.sha256LF[key], createHash('sha256').update(read(name)).digest('hex'))
  }
  assert.match(metadata.head, /^[a-f0-9]{40}$/)
  assert.deepEqual(result.overlap, { evaluated: 51, references: 12, hits: 0 })
  assert.deepEqual(unit.confusion, { TP: 14, FP: 2, TN: 14, FN: 2 })
  assert.deepEqual([unit.precision, unit.recall, unit.f1], [0.875, 0.875, 0.875])
  assert.deepEqual(unit.positiveClaims, { unit: 'claim', expected: 20, extracted: 17 })
  assert.deepEqual(unit.exactCounts, { unit: 'positive_input', equal: 13, total: 16 })
  const { clean, boundary, negative } = pipeline
  assert.deepEqual([clean.retained, clean.total, boundary.matched, boundary.total, negative.leaked, negative.total],
    [14, 16, 9, 9, 0, 4])
  assert.deepEqual(clean.cases.filter(c => c.actual).map(c => [c.id, c.actual]),
    [['DEC-05', 'decision_extraction'], ['DEC-15', 'decision_extraction']])
  const planned = JSON.parse(read('decision-eval-dataset.json')).e2e_boundary_cases
  assert.deepEqual(boundary.cases.map(c => [c.id, c.actual]), planned.map(c => [c.id, c.expected_drop_stage]))
  assert.deepEqual(development.totals, { expected: 10, outputs: 7, exact: 5, partial: 2, missing: 3, spurious: 1 })
  const dev = id => development.cases.find(c => c.id === id)
  assert.deepEqual(dev('KO-MULTI').spans.map(s => [s.status, s.output]), [['partial', 0], ['partial', 0]])
  assert.deepEqual(dev('EN-MULTI').spans.map(s => s.status), ['exact', 'missing'])
  assert.deepEqual(dev('EN-QUOTE').spurious, [0])
  assert.doesNotMatch(JSON.stringify(result), /dataset_path|[a-z]:[\\/]|extracted_claims|session_key/i)

  for (const change of [
    r => { r.status = 'SKIPPED' },
    r => { r.unit.total = 31 },
    r => { r.unit.positiveClaims.unit = 'input' },
    r => { r.metadata.sha256LF.claims = '0'.repeat(64) },
    r => { r.pipeline.clean.total = 25 },
    r => { r.pipeline.boundary.cases[0].actual = 'task_attribution' },
    r => { r.pipeline.negative.cases[0].leaked = true },
    r => r.pipeline.clean.cases.pop(),
    r => r.pipeline.clean.cases.push(r.pipeline.clean.cases[0]),
    r => { r.development.cases[0].spans[0].status = 'unknown' },
    r => { r.development.totals.expected = 0 },
    r => { r.dataset_path = '/private/example' }
  ]) {
    const copy = structuredClone(result)
    change(copy)
    assert.throws(() => verifyBaseline(copy))
  }
})
