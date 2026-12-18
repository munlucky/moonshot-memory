import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { base, hash } from '../dist/domain/records.js'
import { propose, review, approve, reject } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject, withReadOnlyProject } from '../dist/store/project.js'
import { recallCurrent } from '../dist/retrieval/query.js'

const cli = resolve('research/korean/recall.mjs')
const semantic = resolve('research/semantic/recall.mjs')
const withheld = reason => ({ status: 'withheld', reason })
const ids = rows => rows.map(row => row.id)

function fixture(t) {
  const temp = mkdtempSync(resolve('ko-scope-'))
  const home = join(temp, 'home')
  const repo = join(temp, 'project')
  const prior = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = home
  t.after(() => {
    if (prior === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = prior
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  mkdirSync(repo)
  const binding = bind(repo)
  const save = fn => withProject(binding, fn)
  function run(input, args = [], env = {}, script = cli) {
    const child = spawnSync(process.execPath, [script, ...args], {
      cwd: repo, env: { ...process.env, MOONSHOT_MEMORY_BINDING: binding.binding_id, ...env },
      input, encoding: 'utf8', timeout: 60000
    })
    const body = JSON.parse(child.stdout)
    assert.equal(child.status, body.status === 'withheld' ? 1 : 0)
    return body
  }
  const search = query => run(JSON.stringify({ query, task_id: 'T' }))
  return { save, run, search, binding, repo, home }
}

function pending(p, claim, options = {}) {
  return propose(p, { task_id: 'T', request_id: claim, kind: 'decision',
    basis: 'user_statement', claim, evidence_ids: [], ...options }).proposal_id
}
function publish(p, id) {
  return approve(p, id, review(p, id).digest).wiki_id
}

function saveCheck(p, row) {
  p.save({ ...row, kind: 'evidence', source: 'check', label: 'check', observed: 'passed',
    exit_code: 0, observed_at: row.recorded_at, refs: [],
    watched: [{ path: 'watch.txt', sha256: hash('first') }] })
}

test('real approvals across both scope limits, including the last record', t => {
  const { save, search, run, repo } = fixture(t)
  function batch(start, end) {
    return save(p => {
      for (let i = start; i < end; i++) publish(p, pending(p, '문서 ' + i))
      return publish(p, pending(p, end === 512 ? '저장소' : '출판 ' + end))
    })
  }
  const first = batch(1, 512)
  assert.deepEqual(ids(search('저장소에서는').supplemented), [first])
  assert.deepEqual(run('{"query":"저장소에서는","task_id":"T"}',
    ['--resources', join(repo, 'absent')], {}, semantic), withheld('scope_too_large'))
  const last = batch(513, 1024)
  assert.deepEqual(ids(search('출판을').supplemented), [last])
  batch(1025, 1025)
  assert.deepEqual(search('저장소에서는'), withheld('scope_too_large'))
})

test('approval, correction and changed evidence apply to expanded hits too', t => {
  const { save, search, run, repo, binding, home } = fixture(t)
  const watch = join(repo, 'watch.txt')
  writeFileSync(watch, 'first')
  const row = base(binding.project_id, 'T', 'check')
  const evidence_ids = [row.id]
  const note = save(p => {
    saveCheck(p, row)
    publish(p, pending(p, '색인 외부', { task_id: 'B' }))
    const denied = pending(p, '색인 거부')
    reject(p, denied, review(p, denied).digest)
    return pending(p, '색인 이전')
  })
  const query = '색인에서는'
  assert.deepEqual(search(query), { status: 'no_candidates', answer: 'not_assessed',
    evidence: 'requires_separate_read', original: [], supplemented: [] })
  assert.equal(run(JSON.stringify({ query })).supplemented.length, 1)
  const target_id = save(p => publish(p, note))
  assert.deepEqual(ids(search(query).supplemented), [target_id])
  const [replacement, observed, statement] = save(p => [
    publish(p, pending(p, '색인 정정', { kind: 'correction', target_id, evidence_ids })),
    publish(p, pending(p, '색인 관찰', { basis: 'observed', evidence_ids })),
    publish(p, pending(p, '색인 결정', { evidence_ids }))
  ])
  const before = search(query)
  assert.deepEqual(before.original, [])
  assert.deepEqual(ids(before.supplemented).sort(), [replacement, observed, statement].sort())
  assert.ok(before.supplemented.every(r => r.comparison === 'matched'))
  writeFileSync(watch, 'second')
  const after = search(query)
  assert.deepEqual(ids(after.supplemented).sort(), [replacement, statement].sort())
  assert.ok(after.supplemented.every(r => r.comparison === 'changed'))
  writeFileSync(join(home, 'projects', binding.project_id, 'wiki', statement + '.md'), 'broken')
  assert.deepEqual(search(query), withheld('index_stale'))
})

test('product top three survive a real fifth-place loss and exact title stays first', t => {
  const { save, search, binding } = fixture(t)
  const query = '기록 검색을'
  const [extra, exact, hashId] = save(p => {
    for (let i = 0; i < 5; i++) publish(p, pending(p, '기록 ' + i))
    return ['검색', '캐시에서는', 'a72f9b'].map(s => publish(p, pending(p, s)))
  })
  const product = () => withReadOnlyProject(binding,
    p => recallCurrent(p, { query, task_id: 'T', limit: 6 })).result.wiki
  const original = ids(product())
  assert.equal(original.length, 5)
  const result = search(query)
  const rows = list => list.map((id, i) => ({ id, rank: i + 1, comparison: 'not_applicable' }))
  assert.deepEqual(result, { status: 'candidates', answer: 'not_assessed',
    evidence: 'requires_separate_read', original: rows(original),
    supplemented: rows([...original.slice(0, 3), extra, original[3]]) })
  assert.deepEqual(ids(product()), original)
  assert.equal(search('캐시에서는'.normalize('NFD')).supplemented[0].id, exact)
  assert.deepEqual(search('a72f').supplemented, rows([hashId]))
  assert.deepEqual(search('" OR 1=1 -- 검색을').supplemented, rows([extra]))
})

test('reject unsupported scope, malformed bytes, arguments and foreign binding', t => {
  const { run } = fixture(t)
  const input = '{"query":"검색을"}'
  for (const bad of [Buffer.from([0xff]), '{}', 'null', input + input,
    ...[{ limit: 3 }, { run_id: 'x' }, { task_id: ' ' }, { include_superseded: true },
      { query: 'a'.repeat(513) }, { query: '\0' }, { resources: '.' }].map(x => JSON.stringify({ query: 'x', ...x }))])
    assert.deepEqual(run(bad), withheld('invalid_input'))
  assert.deepEqual(run('가'.repeat(5462)), withheld('input_too_large'))
  assert.deepEqual(run(input, ['--resources']), withheld('invalid_arguments'))
  assert.deepEqual(run(input, [], { MOONSHOT_MEMORY_BINDING: 'foreign' }), withheld('unbound'))
  assert.deepEqual(run(input, [], { MOONSHOT_MEMORY_HOME: '' }), withheld('isolated_home_required'))
})

test('filter after depth six without backfilling the seventh match', t => {
  const { save, search, binding, repo } = fixture(t)
  const watch = join(repo, 'watch.txt')
  writeFileSync(watch, 'first')
  const row = base(binding.project_id, 'T', 'check')
  const sixth = save(p => {
    saveCheck(p, row)
    for (let i = 0; i < 5; i++) publish(p, pending(p, '회귀 ' + i,
      { basis: 'observed', evidence_ids: [row.id] }))
    publish(p, pending(p, '회귀 일곱 번째 더 긴 제목'))
    return publish(p, pending(p, '회귀 여섯 번째'))
  })
  assert.equal(search('회귀').original.length, 5)
  writeFileSync(watch, 'changed')
  assert.deepEqual(ids(search('회귀').original), [sixth])
  assert.deepEqual(ids(search('회귀에서는').supplemented), [sixth])
})
