import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { check } from '../dist/domain/check.js'
import { recall } from '../dist/retrieval/query.js'

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'moonmem-korean-status-'))
  const old = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(temp, 'home')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = join(temp, 'work')
  mkdirSync(root)
  const binding = bind(root)
  return { binding, db: join(home, 'projects', binding.project_id, 'index.sqlite') }
}
const run = (binding, code, label) =>
  check(binding, 'build', [], [process.execPath, '-e', `process.exit(${code})`], undefined, label).evidence_id
const evidence = (binding, query) => withQuery(binding, v => recall(v, { query, limit: 5 })).evidence.map(e => e.id)

// P3 실제 CLI 시험에서 검사 요약의 영어 결과(failed) 때문에 한국어 "실패" 검색이 0건이었다.
test('Korean status words find checks without changing stored summaries', t => {
  const { binding } = fixture(t)
  const failed = run(binding, 1, '빌드 검사')
  const passed = run(binding, 0, '빌드 검사')
  assert.deepEqual(evidence(binding, '실패'), [failed])
  assert.deepEqual(evidence(binding, '통과'), [passed])
  assert.ok(evidence(binding, 'failed').includes(failed))
  const shown = withQuery(binding, v => recall(v, { query: '실패' })).evidence[0]
  assert.equal(shown.summary, '빌드 검사 failed')
})

test('an index written by the previous search format is rebuilt once', t => {
  const { binding, db } = fixture(t)
  const failed = run(binding, 1, '빌드 검사')
  // Simulate an index from before the format marker: old body and no marker table.
  const raw = new DatabaseSync(db)
  raw.exec("UPDATE search SET body='빌드 검사 failed'; DROP TABLE search_format")
  raw.close()
  assert.deepEqual(evidence(binding, '실패'), [failed])
  const after = new DatabaseSync(db, { readOnly: true })
  assert.equal(after.prepare('SELECT version FROM search_format').get().version, 2)
  assert.match(after.prepare('SELECT body FROM search').get().body, /실패/)
  after.close()
  assert.deepEqual(withProject(binding, p => [...p.entries.keys()]).length, 1)
})
