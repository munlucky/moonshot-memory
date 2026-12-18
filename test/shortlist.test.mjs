import test from 'node:test'
import assert from 'node:assert/strict'
import { refine, shortlist } from '../research/semantic/shortlist.mjs'
import { compare } from '../research/semantic/rank.mjs'

test('code symbols split into unique quoted prefixes in first occurrence order', () => {
  assert.deepEqual(refine('How does HTTP_Parser::load#A1b2C3("LOAD") + http.42 x 7?'), {
    title: 'http parser load a1b2c3 42',
    terms: ['"http"*', '"parser"*', '"load"*', '"a1b2c3"*', '"42"*']
  })
  assert.equal(refine('값수 값수 한 𐐀 café CAFE\u0301').title, '값수 𐐨 café')
  assert.equal(refine('will not be this?').title, 'will not be this')
})

test('fixed exclusions, symbols alone and unchanged requests reuse lexical search', () => {
  for (const q of ['a an the or and of on for in to i it is was what who when do how does you ' +
    'would did that by which my as me if were have had can with am are at there', '#! + $ x', 'cache miss'])
    assert.equal(refine(q), undefined)
})

test('lowercase expansion can exceed 512 code points and never cuts a surrogate pair', () => {
  const result = refine('İ'.repeat(255) + '𐐀𐐀more')
  assert.equal(result.title, '𐐨𐐨more')
  const long = refine('a'.repeat(509) + 'İ𐐀z')
  assert.equal(long.title, 'a'.repeat(509) + 'i 𐐨')
  assert.equal(long.terms.at(-1), '"𐐨"*')
})

test('each list stops at six before union, ties retain original then refined insertion order', () => {
  const ids = Array.from({ length: 14 }, (_, i) => String(i))
  const docs = ids.toReversed().map(id => ({ id }))
  const select = (...args) => shortlist(docs, ...args).map(d => d.id)
  assert.deepEqual(select(ids, ids.slice(7)), [...ids.slice(0, 6), ...ids.slice(7, 13)])
  assert.deepEqual(select(['3', '0'], ['0', '4', '3', '5']), ['3', '0', '4', '5'])
  assert.deepEqual(select([]), [])
  const order = select(['3', '0'], ['4', '3'])
  assert.deepEqual(compare(['3', '0'], order.map(id => ({ id, score: 0 }))).semantic, order)
  assert.deepEqual(compare(['3', '0'], [{ id: '0', score: 1 }, { id: '3', score: 0 }]).fused, ['3', '0'])
})
