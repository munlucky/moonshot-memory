import test from 'node:test'
import assert from 'node:assert/strict'
import { runApplicability, verifyApplicability } from '../research/stage0/applicability.mjs'

// The runner itself requires two identical observations from separate homes.
let result
function observation() {
  return result ??= runApplicability()
}

test('historical success, watched scope and current execution are separate observations', () => {
  const { metadata, fee } = observation()
  assert.equal(metadata.repetitions, 2)
  assert.equal(metadata.goldHash, 'ab1b473882479f98e8edf8a8b37f4bdd68ebfd9c3f486a5f7985af1310376719')
  assert.deepEqual(fee.past, ['passed', 'passed', 'passed'])
  assert.deepEqual(fee.cases.map(r => [r.id, r.source, r.both, r.unwatched, r.current.amount, r.current.exit]), [
    ['original', 'matched', 'matched', 'unknown', 10, 0],
    ['rate', 'matched', 'changed', 'unknown', 20, 1],
    ['comment', 'changed', 'changed', 'unknown', 10, 0],
    ['description', 'matched', 'changed', 'unknown', 10, 0]
  ])
})

test('equal titles rank by actual timestamps before comparison, diagnostics use the expanded set', () => {
  const { defaults, expanded, diagnostics } = observation().ranking
  assert.deepEqual(defaults, [['newest', 'changed'], ['third', 'changed'], ['second', 'changed']])
  assert.deepEqual(expanded, [...defaults, ['oldest', 'matched']])
  assert.deepEqual(diagnostics.target, [['oldest', 'matched']])
  assert.deepEqual(diagnostics.matchedFirst, [...diagnostics.target, ...defaults])
})

test('single-document lexical misses, false hit and homonym are visible independently of authorization', () => {
  const { single, visibility, unavailable, reverseUnavailable, correctionProof } = observation().wiki
  assert.deepEqual(single.map(c => [c.id, c.relevant, c.hits]), [
    ['literal', true, 1], ['inflected', true, 0], ['english', true, 0], ['compression', false, 1]
  ])
  const rows = Object.fromEntries(visibility)
  assert.equal(visibility.length, 12)
  for (const key of ['pending', 'foreign-only', 'pending-only', 'raw-only', 'no-answer']) {
    assert.deepEqual(rows[key], [])
  }
  assert.deepEqual(rows.homonym, ['original', 'title'])
  assert.deepEqual(rows['before-approval'], rows.homonym)
  assert.deepEqual(rows['after-approval'], ['replacement', 'title'])
  assert.deepEqual(rows.history, ['original', 'replacement', 'title'])
  assert.deepEqual(rows['reverse-project'], ['foreign'])
  assert.deepEqual([unavailable, reverseUnavailable, correctionProof], [3, 3, 'passed'])
  assert.doesNotMatch(JSON.stringify(observation()), /onlymarker|[a-z]:[\\/]|\/home\/|[0-9a-f]{8}-[0-9a-f]{4}-/i)
})

test('scope violations, missing or duplicated observations and fabricated improvements fail verification', () => {
  for (const change of [
    r => { r.status = 'NOT_RUN' },
    r => { r.metadata.repetitions = 1 },
    r => { r.fee.cases[1].current.exit = 0 },
    r => { r.fee.cases[0].unwatched = 'matched' },
    r => { r.ranking.defaults = r.ranking.diagnostics.matchedFirst.slice(0, 3) },
    r => r.ranking.expanded.pop(),
    r => { r.wiki.single[1].hits = 1 },
    r => r.wiki.visibility.push(r.wiki.visibility[0]),
    r => r.wiki.visibility.pop(),
    r => { r.wiki.reverseUnavailable = 2 },
    ...['foreign', 'pending', 'original', 'raw'].map(name => r => {
      r.wiki.visibility.find(([key]) => key === 'after-approval')[1].push(name)
    })
  ]) {
    const copy = structuredClone(observation())
    change(copy)
    assert.throws(() => verifyApplicability(copy))
  }
})
