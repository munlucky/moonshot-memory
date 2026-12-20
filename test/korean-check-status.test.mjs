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

test('English outcome nouns recover missing checks without overriding lexical or scoped results', t => {
  const { binding } = fixture(t)
  const failed = run(binding, 1, '빌드 검사')
  const passed = run(binding, 0, '배포 검사')
  run(binding, 0, 'failed test fixture')
  const other = check(binding, 'other', [], [process.execPath, '-e', 'process.exit(1)'], undefined, '별개 검사')
  const find = query => withQuery(binding, v => recall(v, { query, task_id:'build' })).evidence.map(x=>x.id)
  for (const term of ['failure', 'FAILURES?', 'failure reason']) assert.deepEqual(find(term), [failed])
  assert.ok(evidence(binding, 'failures').includes(other.evidence_id))
  assert.ok(find('success').includes(passed))
  assert.equal(find('successes').includes(failed), false)
  assert.deepEqual(find('failure success'), [])
  assert.deepEqual(find('unrelated failure'), [])
  assert.deepEqual(find('payment failure reason'), [])
  assert.deepEqual(find('failure: cache'), [])
  assert.deepEqual(find('failure_mode'), [])
  assert.deepEqual(find('successful'), [])
  const exact = run(binding, 0, 'failure injection')
  assert.deepEqual(find('failure'), [exact])
})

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
  assert.equal(shown.later_same_label?.id, passed)
  assert.equal(shown.later_same_label.observed, 'passed')
  assert.equal(withQuery(binding, v => recall(v, { query: '통과' })).evidence[0].later_same_label, undefined)
})

test('later observations stay within task and label and never cherry-pick a pass', t => {
  const { binding } = fixture(t)
  const first = run(binding, 1, '빌드 검사')
  const lookup = () => withQuery(binding, v => recall(v, { query:'failed', limit:5 }))
    .evidence.find(x => x.id === first).later_same_label
  run(binding, 0, '다른 검사')
  check(binding, 'other', [], [process.execPath, '-e', ''], undefined, '빌드 검사')
  assert.equal(lookup(), undefined)
  run(binding, 0, '빌드 검사')
  const last = run(binding, 1, '빌드 검사')
  assert.equal(lookup().id, last)
  assert.equal(lookup().observed, 'failed')
  withProject(binding, p => {
    const twin = p.lookup(last).record
    p.save({ ...twin, id: crypto.randomUUID(), observed: 'passed', exit_code: 0, summary: '빌드 검사 passed' })
  }, false)
  assert.equal(lookup(), undefined, 'no temporal ordering for simultaneous results')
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
  assert.equal(after.prepare('SELECT version FROM search_format').get().version, 3)
  assert.match(after.prepare('SELECT body FROM search').get().body, /실패/)
  after.close()
  assert.deepEqual(withProject(binding, p => [...p.entries.keys()]).length, 1)
})

test('format 2 upgrade builds a bounded history lookup without rewriting evidence', t => {
  const { binding, db } = fixture(t)
  const failed = run(binding, 1, '빌드 검사')
  const passed = run(binding, 0, '빌드 검사'.normalize('NFD'))
  const prior = new DatabaseSync(db)
  const digests = "SELECT id,digest FROM docs ORDER BY id"
  const before = prior.prepare(digests).all()
  prior.exec('DROP INDEX check_history; ALTER TABLE docs DROP COLUMN check_label_hash; UPDATE search_format SET version=2')
  prior.exec("CREATE TRIGGER no_rebuild BEFORE DELETE ON docs BEGIN SELECT RAISE(ABORT,'rebuilt unchanged documents'); END")
  prior.close()
  const result = withQuery(binding, p=>recall(p,{query:'failure'}))
  assert.equal(result.evidence[0].id,failed)
  assert.equal(result.evidence[0].later_same_label.id,passed)
  const after = new DatabaseSync(db, {readOnly:true})
  assert.deepEqual(after.prepare(digests).all(),before)
  assert.equal(after.prepare('SELECT version FROM search_format').get().version,3)
  after.close()
  let plan
  withQuery(binding, p => {
    const prepare = p.db.prepare.bind(p.db)
    p.db.prepare = sql => {
      if (sql.includes('d.check_label_hash')) {
        plan = prepare('EXPLAIN QUERY PLAN '+sql).all('build','digest','time').map(x=>x.detail).join(' ')
      }
      return prepare(sql)
    }
    recall(p,{query:'failure'})
  })
  assert.match(plan, /SEARCH .*check_history/)
  assert.doesNotMatch(plan, /TEMP B-TREE|SCAN /)
})
