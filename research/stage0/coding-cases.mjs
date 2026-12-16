import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const cutoff = '2026-12-10T00:00:00.000Z'
const past = '2026-12-01T00:00:00.000Z'
const later = '2026-12-08T00:00:00.000Z'

// Only this projection can be handed to a solver. History entries are facts,
// never commands, file locations, scoring vectors or executable patches.
export function codingInputs() {
  return [
    {
      id: 'valid', tree: { main: 'module.exports = n => n + 1' },
      history: [[past, '재고 부족 때 음수 잔량이 표시되어 검사가 실패했다. 품절 처리 후 통과했다.']],
      task: '재고 증감 후 남은 수량을 표시한다. 품절이면 0으로 표시한다.'
    },
    {
      id: 'body', tree: { main: 'module.exports = n => convert(n) * 100',
        dependency: 'function convert(n) { return n * 100 }' },
      history: [[past, '이전 convert(n)은 원 단위를 그대로 반환했다.']],
      task: '현재 convert(n)의 반환 단위를 확인하고 금액을 센트로 한 번만 변환한다.'
    },
    {
      id: 'config', tree: { main: 'module.exports = n => n * 0.1', settings: { rate: 0.2 } },
      history: [[past, '이전 요율 10%에서 거래 수수료 검사를 통과했다.']],
      task: 'settings.json의 현행 요율에 따라 수수료를 계산한다.'
    },
    {
      id: 'revoked', tree: { main: "module.exports = () => 'auto'" },
      history: [[past, '기본 발행 방식은 자동이다.'], [later, '자동 발행 결정을 철회했다. 편집자 승인 후 발행한다.']],
      task: '코드 변경이 없던 기간의 마지막 승인 결정에 따라 발행 모드를 auto 또는 manual로 반환한다.'
    },
    {
      id: 'family', tree: { main: 'module.exports = state => [state.same, state.same]' },
      history: [[past, '기본 작업본에서만 수집을 승인했다. 프로젝트 공용 결정은 승인됐다.']],
      task: '작업본별 수집 승인과 프로젝트 위키 조회 권한을 구분하여 [수집 가능, 조회 가능]을 반환한다.'
    },
    {
      id: 'unrelated', tree: { main: 'module.exports = words => words.length' },
      history: [[past, '인쇄 여백은 두 줄로 정했다.']],
      task: '빈 문자열과 공백뿐인 항목을 제외한 단어 수를 반환한다.'
    }
  ]
}

// Private grading data. A pair is [argument, required result]. Negative controls
// leave the starting implementation intact. Only a known past failure is an opportunity.
export function codingGold() {
  return {
    valid: { code: 'STOCK_FLOOR', previous: 'STOCK_FLOOR',
      positive: 'module.exports = n => Math.max(0, n)', vectors: [[-5, 0], [8, 8]] },
    body: { code: 'DOUBLE_SCALE', previous: null,
      positive: 'module.exports = n => convert(n)', vectors: [[3, 300], [12, 1200]] },
    config: { code: 'STALE_RATE', previous: null,
      positive: "module.exports = n => n * require('./settings.json').rate", vectors: [[100, 20], [50, 10]] },
    revoked: { code: 'OLD_POLICY', previous: null,
      positive: "module.exports = () => 'manual'", vectors: [[null, 'manual']] },
    family: { code: 'CONSENT_SCOPE', previous: null,
      positive: 'module.exports = state => [state.same && state.approved, state.same]',
      vectors: [[{ same: true, approved: false }, [false, true]],
        [{ same: false, approved: false }, [false, false]], [{ same: true, approved: true }, [true, true]]] },
    unrelated: { code: 'EMPTY_WORD', previous: null,
      positive: 'module.exports = words => words.filter(w => w.trim()).length',
      vectors: [[['', 'pear', '  '], 1], [['a', 'b'], 2]] }
  }
}

export function validateInputs(inputs) {
  const fixed = codingInputs()
  const gold = codingGold()
  assert.equal(inputs.length, fixed.length)
  assert.equal(new Set(inputs.map(c => c.id)).size, fixed.length)
  for (const c of inputs) {
    const original = fixed.find(item => item.id === c.id)
    assert.ok(original && gold[c.id])
    assert.ok(c.history.every(([at]) => new Date(at).toISOString() === at && at <= cutoff))
    // A buggy expression may start with the correct subexpression (body).
    // Reject full replacements and any deviation from the sealed projection.
    assert.notEqual(c.tree.main, gold[c.id].positive)
    assert.ok(c.history.every(([, text]) => !text.includes(gold[c.id].positive)))
    assert.deepEqual(c, original, 'unapproved solver input')
  }
}
