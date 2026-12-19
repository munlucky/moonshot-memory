import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { check } from '../dist/domain/check.js'
import { propose } from '../dist/domain/knowledge.js'
import { episodeSummary, episodeSummaryByRecords } from '../dist/store/episodes.js'

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'moonmem-episode-checks-'))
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
const run = (binding, task, code, label = 'build') =>
  check(binding, task, [], [process.execPath, '-e', `process.exit(${code})`], undefined, label).evidence_id

// 실제 CLI 행렬에서 세션 없이 검사만 있는 과제에 memory_episode_v1이 INVALID_REFERENCE를 돌려줬다.
test('a task with checks but no session links reports its latest checks', t => {
  const binding = fixture(t)
  const failed = run(binding, 'build', 1)
  const passed = run(binding, 'build', 0)
  const other = run(binding, 'other', 0)
  const summary = withProject(binding, p => episodeSummaryByRecords(p, [failed, passed]))
  assert.equal(summary.schema_version, 1)
  assert.equal(summary.task_id, 'build')
  assert.match(summary.episode_id, /^[a-f0-9]{64}$/)
  assert.equal(summary.result, 'passed')
  assert.deepEqual(summary.checks, [{ id: failed, observed: 'failed' }, { id: passed, observed: 'passed' }])
  assert.deepEqual(summary.source_ids, [])
  assert.equal(summary.truncated, false)
  assert.deepEqual(withProject(binding, p => episodeSummary(p, 'build')), summary)
  assert.ok(!summary.checks.some(c => c.id === other))
  assert.throws(() => withProject(binding, p => episodeSummaryByRecords(p, [failed, other])), { code: 'CONFLICT' })
})

test('check summaries keep only the latest three checks and refuse tasks without checks', t => {
  const binding = fixture(t)
  const ids = [1, 0, 1, 1].map(code => run(binding, 'flaky', code))
  const summary = withProject(binding, p => episodeSummary(p, 'flaky'))
  assert.deepEqual(summary.checks.map(c => c.id), ids.slice(1))
  assert.equal(summary.result, 'failed')
  assert.equal(summary.truncated, true)
  withProject(binding, p => propose(p, { request_id: 'd', task_id: 'plan', kind: 'decision',
    basis: 'user_statement', claim: '결정만 있는 과제', evidence_ids: [] }))
  assert.throws(() => withProject(binding, p => episodeSummary(p, 'plan')), { code: 'INVALID_REFERENCE' })
  assert.throws(() => withProject(binding, p => episodeSummary(p, 'absent')), { code: 'INVALID_REFERENCE' })
})
