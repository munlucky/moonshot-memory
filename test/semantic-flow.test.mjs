import test from './fixtures/model-test.mjs'
import assert from 'node:assert/strict'
import { digest, score, verifyCorpus, verifyFlow } from '../research/semantic/run.mjs'

test('fixed bilingual cases and eligibility sets are pinned before replay', () => {
  assert.equal(digest, '94f6c3c146fd1184547c6209c0d3f874ac71ee3c11ebc88b13825f47fb1adeb2')
  assert.equal(verifyCorpus(), 30)
})

test('paired top-three scoring separates partial support, losses, misses and unanswered candidates', () => {
  const pair = (expected, lexical, semantic) => ({ expected, rankings: { lexical, semantic } })
  const pairs = [
    pair(['a', 'b'], [], ['x', 'a']),
    pair(['c'], ['c'], ['x', 'y', 'z', 'c']),
    pair(['d', 'e'], ['d'], ['d', 'e']),
    pair(['f'], [], []),
    pair([], [], ['g']),
    pair([], [], [])
  ]
  assert.deepEqual(score(pairs, 'semantic'), {
    supported: 4, hit3: 2, all3: 1, found: 3, required: 6, mrr3: 0.375,
    gains: 1, losses: 1, net: 0, unsupported: 2, returned: 1, empty: 1, supportedEmpty: 1
  })
  assert.equal(score(pairs.slice(-2), 'lexical').mrr3, null)
  assert.equal(score(pairs, 'lexical').net, 0)
})

test('real CLI and CPU: approved results change after correction and watched-file change', () => {
  assert.equal(verifyFlow(), true)
})
