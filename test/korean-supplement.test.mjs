import test from 'node:test'
import assert from 'node:assert/strict'
import { koreanStem, expandTerms, expansion, supplement } from '../research/korean/terms.mjs'

test('historical suffix order, minimum length, single cut and Hangul only', () => {
  for (const [term, stem] of Object.entries({
    저장소에서는: '저장소', 고객에게서: '고객', 변경하였습니다: '변경', 실행되는: '실행',
    읽음을: '읽음', 닭장을: '닭장', 검색에서도: '검색에서', 규칙이라고: '규칙이'
  })) assert.equal(koreanStem(term), stem)
  for (const word of ['집을', '값이', '검색', 'v2에서는', '한글-을', '한글은?', 'started', 'a72f9b'])
    assert.equal(koreanStem(word), undefined)
})

test('NFC, literal quotes and prefix terms preserve order and repeated originals', () => {
  assert.deepEqual(expandTerms(['검색을', '검색이', '검색', '검색을', '저장', '저장에']),
    ['검색을', '검색', '검색이', '검색', '검색을', '저장', '저장에'])
  const title = '  검색을\t"OR"  a72f9b 검색을 '
  assert.deepEqual(expansion(title.normalize('NFD')), { title,
    terms: ['"검색을"*', '"검색"*', '"""OR"""*', '"a72f9b"*', '"검색을"*'] })
  assert.equal(expansion('검색 검색을 linux a72f9b'), undefined)
})

test('five slots preserve the first three but can lose both later hits', () => {
  const base = [...'abcdef']
  assert.deepEqual(supplement(base, [...'xyzabc']), {
    original: [...'abcde'], supplemented: [...'abcxy']
  })
  assert.deepEqual(supplement(base, [...'baxzyc']).supplemented, [...'abcxd'])
  assert.deepEqual(supplement(base, [...'cbaxyz']).supplemented, [...'abcde'])
  assert.deepEqual(supplement([], [...'uvwxyz']), { original: [], supplemented: [...'uvw'] })
  assert.deepEqual(supplement(['a'], [...'xayz']).supplemented, [...'axy'])
  assert.deepEqual(supplement([], []), { original: [], supplemented: [] })
})
