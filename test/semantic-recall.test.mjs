import test from './fixtures/model-test.mjs'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { base, hash } from '../dist/domain/records.js'
import { propose, review, approve, reject } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject, withReadOnlyProject } from '../dist/store/project.js'
import { recallCurrent, recall, read } from '../dist/retrieval/query.js'
import { semanticRecall } from '../research/semantic/scope.mjs'

const resources = join(process.env.MOONSHOT_RELAY_HOME || join(homedir(), '.moonshot-relay'),
  'research', 'moonmem-stage1a2-20261216')
const cli = resolve('research/semantic/recall.mjs')
const request = { query: 'cache', task_id: 'T' }
const withheld = reason => ({ status: 'withheld', reason })

function fixture(t) {
  const cwd = process.cwd()
  const temp = mkdtempSync(resolve('p1-semantic-'))
  const home = join(temp, 'home')
  const repo = join(temp, 'project')
  const prior = { ...process.env }
  process.env.MOONSHOT_MEMORY_HOME = home
  delete process.env.MOONSHOT_MEMORY_BINDING
  t.after(() => {
    process.chdir(cwd)
    for (const key of ['MOONSHOT_MEMORY_HOME', 'MOONSHOT_MEMORY_BINDING']) {
      if (prior[key] === undefined) delete process.env[key]
      else process.env[key] = prior[key]
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  mkdirSync(repo)
  process.chdir(repo)
  const binding = bind(repo)
  const store = join(home, 'projects', binding.project_id)
  const db = join(store, 'index.sqlite')
  const write = value => writeFileSync(join(repo, 'watch.txt'), value)
  write('initial')
  const save = fn => withProject(binding, fn)
  function check(task = 'T') {
    const row = base(binding.project_id, task, 'private check')
    save(p => p.save({ ...row, kind: 'evidence', source: 'check', label: 'private label',
      observed: 'passed', exit_code: 0, observed_at: row.recorded_at, refs: [],
      watched: [{ path: 'watch.txt', sha256: hash('initial') }] }))
    return row.id
  }
  function pending(claim, options = {}) {
    return save(p => propose(p, { task_id: 'T', request_id: claim, kind: 'decision',
      basis: 'user_statement', claim, evidence_ids: [], ...options })).proposal_id
  }
  function publish(claim, options) {
    const id = pending(claim, options)
    const digest = save(p => review(p, id)).digest
    return save(p => approve(p, id, digest)).wiki_id
  }
  function sql(statement) {
    const conn = new DatabaseSync(db)
    try { conn.exec(statement) } finally { conn.close() }
  }
  function files() {
    return Object.fromEntries(readdirSync(home, { recursive: true, withFileTypes: true })
      .filter(f => f.isFile() && !/-(wal|shm)$/.test(f.name))
      .map(f => [join(f.parentPath, f.name), hash(readFileSync(join(f.parentPath, f.name)))]))
  }
  function run(data, args = ['--resources', resources]) {
    const result = childProcess.spawnSync(process.execPath, [cli, ...args],
      { input: data, encoding: 'utf8', timeout: 140000 })
    const body = JSON.parse(result.stdout)
    assert.equal(result.status, body.status === 'withheld' ? 1 : 0)
    return body
  }
  return { repo, temp, db, binding, store, write, save, check, pending, publish, files, sql, run }
}

// Capture the real protocol at the process boundary. No stub in the CLI tests.
function capture(t, during = () => {}) {
  const calls = []
  t.mock.method(childProcess, 'spawnSync', (_exe, _args, { input }) => {
    const texts = JSON.parse(input)
    calls.push(texts)
    during()
    return { status: 0, stdout: Buffer.from(JSON.stringify({ scores: texts.slice(1).map(() => 0),
      truncated: texts.map(() => false), startupMs: 1, preprocessingMs: 1, inferenceMs: 1 })) }
  })
  return calls
}

test('only approved in-task summaries reach the encoder and current product reads stay identical', t => {
  const { check, publish, pending, save, binding, files, write } = fixture(t)
  const id = check()
  const old = publish('cache old', { basis: 'observed', evidence_ids: [id] })
  const keep = publish('cache policy', { evidence_ids: [id] })
  publish('other task', { task_id: 'B' })
  pending('pending claim')
  const rejected = pending('rejected claim')
  save(p => reject(p, rejected, review(p, rejected).digest))
  write('different')
  const product = () => withReadOnlyProject(binding, p => ({
    before: recall(p, request), page: recallCurrent(p, request), detail: read(p, { ids: [old, keep] })
  })).result
  const baseline = product()
  assert.equal(baseline.before.wiki.length, 2)
  assert.deepEqual(baseline.page.wiki.map(r => r.id), [keep])
  const before = files()
  const calls = capture(t)
  const result = semanticRecall(request, resources)
  assert.equal(result.status, 'candidates', result.reason)
  assert.deepEqual(calls, [['cache', 'cache policy']])
  for (const rows of Object.values(result.rankings))
    assert.deepEqual(rows, [{ id: keep, rank: 1, comparison: 'changed' }])
  assert.equal(result.scope.withheld, 1)
  for (const text of ['cache', 'private', old, 'other task', 'pending claim', 'rejected claim'])
    assert.ok(!JSON.stringify(result).includes(text))
  assert.deepEqual(files(), before)
  assert.deepEqual(product(), baseline)
  write('initial')
  assert.equal(semanticRecall(request, resources).scope.candidates, 2)
})

function verifyTaskIsolation(t, realCPU) {
  const { publish, pending, save, binding, run } = fixture(t)
  const words = 'oak elm fir ash yew birch pine beech'.split(' ')
  const ids = words.map(word => publish(word, { task_id: 'X' }))
  const data = { task_id: 'X', query: 'oak elm', limit: 3 }
  const calls = realCPU ? null : capture(t)
  function ranks() {
    const product = withReadOnlyProject(binding, p => recallCurrent(p, data)).result
    assert.equal(product.selection, 'applied')
    const lexical = product.wiki.map(row => row.id)
    assert.deepEqual(lexical, [ids[1], ids[0]])
    const result = realCPU ? run(JSON.stringify(data)) : semanticRecall(data, resources)
    assert.equal(result.status, 'candidates', result.reason)
    assert.equal(result.scope.candidates, ids.length)
    assert.deepEqual(result.rankings.lexical.map(row => row.id), lexical)
    for (const mode of ['semantic', 'fused']) {
      const top = result.rankings[mode].map(row => row.id)
      assert.equal(new Set(top).size, 3)
      assert.ok(top.every(id => ids.includes(id)))
    }
    return result.rankings
  }
  const before = ranks()
  const proposal = pending('elm', { task_id: 'Y', request_id: 'second' })
  assert.deepEqual(ranks(), before)
  save(p => approve(p, proposal, review(p, proposal).digest))
  assert.deepEqual(ranks(), before)
  if (calls) {
    assert.equal(calls.length, 3)
    for (const texts of calls) assert.deepEqual(texts.slice(1).sort(), [...words].sort())
  }
}

test('pending and approved Y leave product ranks and X encoder inputs unchanged', t => verifyTaskIsolation(t, false))
test('real CPU CLI preserves all three X rankings across Y proposal and approval', t => verifyTaskIsolation(t, true))

test('a real correction commits during inference, invalidates output and replaces old inputs', t => {
  const { check, publish } = fixture(t)
  const evidence_ids = [check()]
  const target_id = publish('cache before')
  let replacement
  const calls = capture(t, () => {
    replacement ??= publish('cache after', { kind: 'correction', target_id, evidence_ids })
  })
  assert.deepEqual(semanticRecall(request, resources), withheld('scope_changed'))
  const result = semanticRecall(request, resources)
  assert.equal(result.rankings.semantic[0].id, replacement)
  assert.deepEqual(calls, [['cache', 'cache before'], ['cache', 'cache after']])
})

test('another checkout compares its own files and binding changes discard pending ranks', t => {
  const { binding, temp, repo, publish, check } = fixture(t)
  publish('cache observed', { basis: 'observed', evidence_ids: [check()] })
  const second = join(temp, 'second')
  mkdirSync(second)
  bind(second, binding.project_id)
  const calls = capture(t, () => process.chdir(second))
  assert.deepEqual(semanticRecall(request, resources), withheld('scope_changed'))
  assert.equal(semanticRecall(request, resources).status, 'no_candidates')
  process.chdir(repo)
  assert.deepEqual(calls, [['cache', 'cache observed'], ['cache']])
})

test('post-inference checks invalidate a changed file and detect damaged canonical content', t => {
  const { publish, check, store, write } = fixture(t)
  const id = publish('cache policy', { evidence_ids: [check()] })
  const file = join(store, 'wiki', id + '.md')
  const calls = capture(t, () => {
    if (calls.length === 1) write('modified')
    else writeFileSync(file, 'damaged')
  })
  assert.deepEqual(semanticRecall(request, resources), withheld('scope_changed'))
  assert.deepEqual(semanticRecall(request, resources), withheld('scope_changed'))
  assert.deepEqual(semanticRecall(request, resources), withheld('index_stale'))
  assert.equal(calls.length, 2)
})

test('empty, forged, stale and broken indexes cannot authorize input or trigger repair', t => {
  const { publish, sql, files, db } = fixture(t)
  const calls = capture(t)
  assert.deepEqual(semanticRecall(request, resources), withheld('index_empty'))
  const id = publish('cache')
  function denied(reason) {
    const before = files()
    assert.deepEqual(semanticRecall(request, resources), withheld(reason))
    assert.deepEqual(files(), before)
  }
  sql("UPDATE docs SET review='superseded' WHERE kind='wiki'")
  denied('index_mismatch')
  sql("UPDATE docs SET review='approved' WHERE kind='wiki'; DELETE FROM refs")
  denied('index_mismatch')
  sql("DELETE FROM search WHERE rowid=(SELECT rid FROM docs WHERE id='" + id + "')")
  denied('index_stale')
  sql("DELETE FROM docs WHERE kind='wiki'")
  denied('index_mismatch')
  writeFileSync(db, 'invalid database content')
  denied('index_recovery_required')
  assert.equal(calls.length, 0)
})

test('missing referenced evidence and cross-task evidence never reach inference', t => {
  const { publish, check, save } = fixture(t)
  const id = check()
  publish('cache', { evidence_ids: [id] })
  const impact = save(p => p.deleteRecord(id))
  save(p => p.deleteRecord(id, impact.digest))
  const calls = capture(t)
  assert.deepEqual(semanticRecall(request, resources), withheld('incomplete_source'))
  publish('other', { task_id: 'B', evidence_ids: [check()] })
  assert.deepEqual(semanticRecall({ query: 'other', task_id: 'B' }, resources), withheld('incomplete_source'))
  assert.equal(calls.length, 0)
})

test('equal row counts with unavailable full-text search suspend the entire comparison', t => {
  const { publish, sql } = fixture(t)
  publish('cache')
  sql(`CREATE TABLE copy AS SELECT rowid AS rid,title,body FROM search;
    DROP TABLE search;
    CREATE TABLE search(rid INTEGER PRIMARY KEY,title TEXT,body TEXT);
    INSERT INTO search SELECT * FROM copy`)
  const calls = capture(t)
  assert.deepEqual(semanticRecall(request, resources), withheld('partial_search'))
  assert.equal(calls.length, 0)
})

test('no task filter includes other tasks in this project only, with product lexical ordering', t => {
  const { publish, binding, temp } = fixture(t)
  publish('cache in T', { topics: ['캐시'] })
  publish('cache', { task_id: 'B' })
  const other = join(temp, 'foreign')
  mkdirSync(other)
  const foreign = bind(other)
  withProject(foreign, p => {
    const { proposal_id } = propose(p, { task_id: 'T', request_id: 'foreign', kind: 'decision',
      basis: 'user_statement', claim: 'foreign cache', evidence_ids: [] })
    approve(p, proposal_id, review(p, proposal_id).digest)
  })
  const data = { query: 'cache' }
  const ids = withReadOnlyProject(binding, p => recallCurrent(p, data)).result.wiki.map(r => r.id)
  const calls = capture(t)
  const result = semanticRecall(data, resources)
  assert.deepEqual(result.rankings.lexical.map(r => r.id), ids)
  assert.deepEqual(calls[0].slice(1).sort(), ['cache', 'cache in T'])
})

test('research CLI rejects extra options, bad input, foreign binding and missing runtime without leaks', t => {
  const { publish, run, temp } = fixture(t)
  publish('cache secret')
  assert.deepEqual(run('{}', ['--query', 'secret']), withheld('invalid_arguments'))
  for (const input of ['{', 'null', '{"query":"a","run_id":"r"}', '{"query":"a","limit":4}',
    '{"query":"a","resources":"."}', '{"query":"a","include_superseded":true}'])
    assert.deepEqual(run(input), withheld('invalid_input'))
  assert.deepEqual(run('x'.repeat(16385)), withheld('input_too_large'))
  assert.deepEqual(run(JSON.stringify(request), ['--resources', join(temp, 'missing')]), withheld('resource_unavailable'))
  process.env.MOONSHOT_MEMORY_BINDING = 'foreign'
  assert.deepEqual(run(JSON.stringify(request)), withheld('unbound'))
  delete process.env.MOONSHOT_MEMORY_HOME
  assert.deepEqual(run(JSON.stringify(request)), withheld('isolated_home_required'))
})

test('real CPU CLI returns only rank, ID and comparison for a cross-language candidate', t => {
  const { publish, run, files } = fixture(t)
  const id = publish('Change your password')
  const before = files()
  const result = run(JSON.stringify({ query: '비밀번호 변경', limit: 1 }))
  assert.equal(result.status, 'candidates', result.reason)
  assert.deepEqual(result.rankings.lexical, [])
  assert.deepEqual(result.rankings.semantic, [{ rank: 1, id, comparison: 'not_applicable' }])
  assert.deepEqual(result.rankings.fused, result.rankings.semantic)
  assert.equal(result.answer, 'not_assessed')
  assert.deepEqual(files(), before)
})
