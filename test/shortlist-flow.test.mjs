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
import { withProject } from '../dist/store/project.js'
import { score } from '../research/semantic/run.mjs'
import { rerankRecall } from '../research/semantic/scope.mjs'

const resources = join(process.env.MOONSHOT_RELAY_HOME || join(homedir(), '.moonshot-relay'),
  'research', 'moonmem-stage1a2-20261216')
const baseline = resolve('research/semantic/recall.mjs')
const rerank = resolve('research/semantic/rerank.mjs')
const withheld = reason => ({ status: 'withheld', reason })

function fixture(t) {
  const cwd = process.cwd()
  const temp = mkdtempSync(resolve('p3-rerank-'))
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
  function run(data, args = ['--resources', resources], cli = rerank) {
    const result = childProcess.spawnSync(process.execPath, [cli, ...args],
      { input: data, encoding: 'utf8', timeout: 140000 })
    const body = JSON.parse(result.stdout)
    assert.equal(result.status, body.status === 'withheld' ? 1 : 0)
    return body
  }
  return { temp, write, save, check, pending, publish, files, sql, run }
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

const request = { query: 'the Parser::load', task_id: 'T' }

test('two disjoint top sixes cost one encoding in lexical then refined order', t => {
  const { publish, files } = fixture(t)
  for (let i = 0; i < 8; i++) {
    publish('the item ' + i)
    publish('parser item ' + i)
  }
  const before = files()
  const calls = capture(t)
  const result = rerankRecall(request, resources)
  assert.equal(result.status, 'candidates', result.reason)
  assert.equal(result.scope.eligible, 16)
  assert.equal(result.scope.candidates, 12)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], request.query)
  assert.equal(new Set(calls[0].slice(1)).size, 12)
  assert.ok(calls[0].slice(1, 7).every(s => s.startsWith('the item')))
  assert.ok(calls[0].slice(7).every(s => s.startsWith('parser item')))
  assert.deepEqual(result.rankings.lexical, result.rankings.semantic)
  assert.equal(result.rankings.fused.length, 3)
  assert.deepEqual(files(), before)
})

test('refined only hit with pending, rejected, withheld and other-task matches', t => {
  const { check, save, pending, publish, write } = fixture(t)
  const evidence_ids = [check()]
  publish('parser observation', { basis: 'observed', evidence_ids })
  const id = publish('parser slow load', { evidence_ids })
  publish('parser foreign', { task_id: 'Y' })
  pending('parser pending')
  const denied = pending('parser rejected')
  save(p => reject(p, denied, review(p, denied).digest))
  write('changed')
  const calls = capture(t)
  const result = rerankRecall({ ...request, limit: 1 }, resources)
  assert.deepEqual(calls, [[request.query, 'parser slow load']])
  assert.equal(result.scope.withheld, 1)
  assert.equal(result.scope.eligible, 1)
  assert.equal(result.answer, 'not_assessed')
  assert.equal(result.evidence, 'requires_separate_read')
  assert.deepEqual(result.rankings.lexical, [])
  assert.deepEqual(result.rankings.semantic, [{ rank: 1, id, comparison: 'changed' }])
  assert.deepEqual(result.rankings.fused, result.rankings.semantic)
  assert.doesNotMatch(JSON.stringify(result), /parser|load|score|private/i)
})

test('neither prefix search refills from seventh place after current projection', t => {
  const { publish, check, write } = fixture(t)
  const evidence_ids = [check()]
  publish('the lengthy description of broken code')
  publish('parser lengthy description of broken code')
  for (let i = 0; i < 6; i++) {
    for (const word of ['the', 'parser'])
      publish(word + ' ' + i, { basis: 'observed', evidence_ids })
  }
  write('changed')
  const calls = capture(t)
  const result = rerankRecall(request, resources)
  assert.equal(result.status, 'no_candidates', result.reason)
  assert.equal(result.scope.eligible, 2)
  assert.equal(result.scope.candidates, 0)
  assert.deepEqual(calls, [[request.query]])
  assert.deepEqual(result.rankings, { lexical: [], semantic: [], fused: [] })
})

test('correction and changes outside shortlist invalidate ranks, forged index denies inference', t => {
  const { publish, check, write, sql } = fixture(t)
  const evidence_ids = [check()]
  const target_id = publish('parser old')
  publish('unrelated', { evidence_ids })
  let replacement
  const calls = capture(t, () => {
    if (calls.length === 1)
      replacement = publish('parser fixed', { kind: 'correction', target_id, evidence_ids })
    if (calls.length === 2) write('different')
  })
  const run = () => rerankRecall(request, resources)
  assert.deepEqual(run(), withheld('scope_changed'))
  assert.deepEqual(run(), withheld('scope_changed'))
  assert.equal(run().rankings.semantic[0].id, replacement)
  assert.deepEqual(calls.map(c => c.slice(1)), [['parser old'], ['parser fixed'], ['parser fixed']])
  sql("UPDATE docs SET review='superseded' WHERE kind='wiki'")
  assert.deepEqual(run(), withheld('index_mismatch'))
  assert.equal(calls.length, 3)
})

test('permission failure at the worker boundary never returns lexical results', t => {
  const { publish } = fixture(t)
  publish('the parser')
  t.mock.method(childProcess, 'spawnSync', () => ({ error: { code: 'EACCES' } }))
  assert.deepEqual(rerankRecall(request, resources), withheld('runtime_unavailable'))
})

test('CLI rejects invalid arguments, bytes, authority and missing resources even with zero hits', t => {
  const { publish, run, temp } = fixture(t)
  publish('unrelated')
  const input = JSON.stringify(request)
  assert.deepEqual(run(input, ['--resources', resources, '--more']), withheld('invalid_arguments'))
  for (const bad of [Buffer.from([0xff]), '{}', '{"query":"a","limit":4}', '{"query":"a","run_id":"r"}',
    '{"query":"a","include_superseded":true}', JSON.stringify({ query: '𐐀'.repeat(513) })])
    assert.deepEqual(run(bad), withheld('invalid_input'))
  assert.deepEqual(run('x'.repeat(16385)), withheld('input_too_large'))
  assert.deepEqual(run(input, ['--resources', join(temp, 'missing')]), withheld('resource_unavailable'))
  process.env.MOONSHOT_MEMORY_BINDING = 'wrong'
  assert.deepEqual(run(input), withheld('unbound'))
  delete process.env.MOONSHOT_MEMORY_HOME
  assert.deepEqual(run(input), withheld('isolated_home_required'))
})

function corpus(publish) {
  const parser = publish('parser slow load')
  const cache = publish('cache eviction policy')
  for (const word of ['socket timeout', 'index rebuild', 'token expiry', 'layout overflow',
    'database rollback', 'archive checksum']) publish(word)
  const password = publish('Change your password', { task_id: 'B' })
  return [
    { ...request, expected: [parser], candidates: 1 },
    { query: 'cache eviction', task_id: 'T', expected: [cache], candidates: 1 },
    { query: '비밀번호 변경', task_id: 'B', expected: [password], candidates: 0 },
    { query: 'unicornXYZ', task_id: 'T', expected: [], candidates: 0 },
    { query: 'cache unicornXYZ', task_id: 'T', expected: [], candidates: 1 },
    { query: 'parser::load cache socket index token', task_id: 'T', expected: [parser], candidates: 5 }
  ]
}

test('fixed synthetic corpus has the intended lexical and shortlist coverage before CPU scoring', t => {
  const { publish } = fixture(t)
  const cases = corpus(publish)
  const calls = capture(t)
  for (const { expected, candidates, ...input } of cases) {
    const result = rerankRecall(input, resources)
    assert.equal(result.scope.candidates, candidates)
    assert.equal(result.scope.eligible, input.task_id === 'B' ? 1 : 8)
    assert.equal(calls.at(-1).length, 1 + candidates)
    if (candidates > 1) {
      assert.equal(result.rankings.lexical.length, 3)
      assert.ok(!result.rankings.lexical.some(row => expected.includes(row.id)))
      assert.equal(calls.at(-1).at(-1), 'parser slow load')
    } else {
      const lexical = input.query.startsWith('cache') ? cases[1].expected : []
      assert.deepEqual(result.rankings.lexical.map(row => row.id), lexical)
      if (expected.length && candidates) assert.deepEqual(result.rankings.semantic.map(row => row.id), expected)
    }
  }
})

test('paired CPU: real CLIs, same approved scope and aggregate top-three outcomes', t => {
  const { publish, files, run } = fixture(t)
  const cases = corpus(publish)
  const before = files()
  const costs = { full: [], rerank: [] }
  function measure(mode, input) {
    const start = performance.now()
    const result = run(input, undefined, mode === 'full' ? baseline : rerank)
    assert.notEqual(result.status, 'withheld', mode + ': ' + result.reason)
    costs[mode].push({ ms: performance.now() - start, count: result.scope.candidates })
    assert.equal(result.answer, 'not_assessed')
    assert.equal(result.evidence, 'requires_separate_read')
    return result
  }
  const ids = rows => rows.map(row => row.id)
  const pairs = cases.map(({ expected, candidates, ...data }, i) => {
    const input = JSON.stringify(data)
    const first = measure(i % 2 ? 'full' : 'rerank', input)
    const second = measure(i % 2 ? 'rerank' : 'full', input)
    const [full, small] = i % 2 ? [first, second] : [second, first]
    assert.equal(small.scope.eligible, full.scope.candidates)
    assert.equal(small.scope.candidates, candidates)
    assert.deepEqual(small.rankings.lexical, full.rankings.lexical)
    if (expected.length && !candidates) {
      assert.deepEqual(ids(full.rankings.semantic), expected)
      assert.equal(small.status, 'no_candidates')
    }
    if (expected.length && candidates === 1) assert.deepEqual(ids(small.rankings.semantic), expected)
    return { expected, rankings: { lexical: ids(full.rankings.lexical), full: ids(full.rankings.semantic),
      fullFused: ids(full.rankings.fused), rerank: ids(small.rankings.semantic), fused: ids(small.rankings.fused) } }
  })
  assert.deepEqual(files(), before)
  const totals = samples => ({
    calls: samples.length, summaries: samples.reduce((n, x) => n + x.count, 0),
    max: Math.max(...samples.map(x => x.count)), wallMs: Math.round(samples.reduce((n, x) => n + x.ms, 0))
  })
  const vsLexical = Object.fromEntries(Object.keys(pairs[0].rankings).map(mode => [mode, score(pairs, mode)]))
  const vsFull = score(pairs.map(({ expected, rankings }) =>
    ({ expected, rankings: { ...rankings, lexical: rankings.full } })), 'rerank')
  t.diagnostic(JSON.stringify({ vsLexical, vsFull, full: totals(costs.full), rerank: totals(costs.rerank) }))
})
