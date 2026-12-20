import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bind } from '../dist/store/bindings.js'
import { withQuery } from '../dist/store/recall-index.js'
import { check } from '../dist/domain/check.js'
import { recall } from '../dist/retrieval/query.js'

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'moonmem-language-hint-'))
  const old = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = join(temp, 'home')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = join(temp, 'work')
  mkdirSync(root)
  return bind(root)
}
const run = (binding, task, code, label) =>
  check(binding, task, [], [process.execPath, '-e', `process.exit(${code})`], undefined, label).evidence_id
const ask = (binding, input, history = true) => withQuery(binding, v => recall(v, input, undefined, history))

// P3 실제 CLI 시험(6452d1b): 한국어 기록에 영어 문장으로 물은 Claude 2회가 0건을 받고 "기록 없음"으로 답했다.
test('zero hits in the other script add one retry hint without changing results', t => {
  const binding = fixture(t)
  run(binding, 'build', 1, '빌드 검사')
  run(binding, 'build', 0, '빌드 검사')
  const english = ask(binding, { query: 'last task initial failure cause and later verification result' })
  assert.deepEqual([english.wiki, english.evidence], [[], []])
  assert.equal(english.retry_hint.reason, 'query_language')
  assert.equal(english.retry_hint.records_language, 'ko')
  assert.match(english.retry_hint.message, /Korean/)
  assert.equal(ask(binding, { query: '실패' }).retry_hint, undefined)
  assert.equal(ask(binding, { query: '결제 오류' }).retry_hint, undefined)
  assert.equal(ask(binding, { query: 'build 결제 오류' }).retry_hint, undefined)
  assert.equal('retry_hint' in ask(binding, { query: 'payment failure cause' }, false), false)
})

test('Korean status words in check bodies do not make an English project look Korean', t => {
  const binding = fixture(t)
  run(binding, 'deploy', 1, 'deploy smoke')
  run(binding, 'deploy', 0, 'deploy smoke')
  run(binding, 'deploy', 0, 'lint')
  assert.equal(ask(binding, { query: 'payment outage' }).retry_hint, undefined)
  const korean = ask(binding, { query: '결제 장애 원인' })
  assert.deepEqual([korean.wiki, korean.evidence], [[], []])
  assert.equal(korean.retry_hint.records_language, 'en')
})

test('the language share follows the requested task scope', t => {
  const binding = fixture(t)
  run(binding, 'ko-task', 1, '빌드 검사')
  run(binding, 'ko-task', 1, '배포 검사')
  run(binding, 'en-task', 1, 'deploy smoke')
  assert.equal(ask(binding, { query: 'payment outage' }).retry_hint.records_language, 'ko')
  assert.equal(ask(binding, { query: 'payment outage', task_id: 'en-task' }).retry_hint, undefined)
  assert.equal(ask(binding, { query: '결제 장애', task_id: 'en-task' }).retry_hint.records_language, 'en')
})
