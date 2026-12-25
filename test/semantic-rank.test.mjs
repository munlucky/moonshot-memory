import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import test from './fixtures/model-test.mjs'
import { compare, rank } from '../research/semantic/rank.mjs'

const resources = join(process.env.MOONSHOT_RELAY_HOME || join(homedir(), '.moonshot-relay'),
  'research', 'moonmem-stage1a2-20261216')
const input = { query: '비밀번호 변경', documents: [{ id: 'a', summary: 'Change password' }], lexical: [] }
const candidates = ids => [...ids].map((id, i) => ({ id, score: 1 - i / 20 }))

test('reciprocal rank uses both top six lists, lexical tie order and distinct IDs', () => {
  assert.deepEqual(compare(['a', 'a', 'b'], candidates('bbac')), {
    lexical: ['a', 'b'], semantic: ['b', 'a', 'c'], fused: ['a', 'b', 'c']
  })
  // b beats c (1/3 + 1/4) only when its second contribution is within depth.
  assert.deepEqual(compare([...'abc'], candidates('xyzcuba')).fused, ['a', 'x', 'b'])
  assert.deepEqual(compare([...'abc'], candidates('xyzcuvba')).fused, ['a', 'x', 'c'])
  assert.deepEqual(compare([...'xyzcub'], candidates('abcijkxyzuv')).fused, ['x', 'a', 'b'])
  assert.deepEqual(compare([...'xyzcuvb'], candidates('abcijkxyzuv')).fused, ['x', 'a', 'c'])
  // 1/3 + 1/6 ties 1/2.
  assert.deepEqual(compare([...'abcdef'], candidates('xyfzuabcde')).fused, ['a', 'x', 'b'])
  assert.deepEqual(compare([], [{ id: '한', score: -1 }, { id: 'a', score: -1 }]).semantic, ['한', 'a'])
  assert.deepEqual(compare([], []), { lexical: [], semantic: [], fused: [] })
})

test('invalid scores, foreign IDs, duplicated records and excess input fail closed', () => {
  for (const score of [NaN, Infinity, -1.1, 1.1, null, '0'])
    assert.throws(() => compare([], [{ id: 'a', score }]), /invalid_candidates/)
  const reject = (patch, reason) => assert.throws(() => rank({ ...input, ...patch }, resources), reason)
  reject({ lexical: ['foreign'] }, /outside_scope/)
  reject({ documents: [...input.documents, ...input.documents] }, /duplicate_document/)
  for (const query of ['', ' ', '한'.repeat(513), '\ud800']) reject({ query }, /invalid_query/)
  for (const limit of [0, 4, NaN, 1.5]) reject({ limit }, /invalid_limit/)
  const documents = Array.from({ length: 512 }, (_, i) => ({ id: String(i), summary: '한'.repeat(1600) }))
  reject({ documents }, /scope_too_large/)
  reject({ documents: documents.slice(1) }, /input_too_large/)
})

test('only explicit external resources can start a process', t => {
  const spawn = t.mock.method(childProcess, 'spawnSync', () => assert.fail())
  for (const path of [undefined, '.', 'venv', '\\\\server\\share', '/rooted'])
    assert.throws(() => rank(input, path), /invalid_resources|resource_unavailable/)
  assert.throws(() => rank(input, process.cwd()), /resource_unavailable/)
  assert.throws(() => rank(input, resources, resources), /resource_unavailable/)
  assert.throws(() => rank(input, resolve('missing')), /resource_unavailable/)
  assert.equal(spawn.mock.callCount(), 0)
})

const output = { scores: [0.1], truncated: [false, false], startupMs: 1, preprocessingMs: 2, inferenceMs: 3 }
const success = data => ({ status: 0, stdout: Buffer.from(JSON.stringify(data)) })

test('one isolated process receives only query and bounded summaries', t => {
  const query = '😀'.repeat(512)
  const prefix = '한😀'.repeat(800)
  const root = realpathSync.native(resources)
  const spawn = t.mock.method(childProcess, 'spawnSync', (exe, args, options) => {
    assert.equal(exe, join(root, 'venv/Scripts/python.exe'))
    assert.deepEqual(args, ['-I', '-B', resolve('research/semantic/embed.py'), root])
    assert.equal(options.cwd, root)
    assert.deepEqual(Object.keys(options.env), ['SystemRoot', 'TOKENIZERS_PARALLELISM'])
    assert.equal(options.shell, false)
    assert.equal(options.timeout, 120_000)
    assert.equal(options.killSignal, 'SIGKILL')
    assert.equal(options.maxBuffer, 65536)
    assert.deepEqual(JSON.parse(options.input), [query, prefix])
    return success({ ...output, truncated: [true, true] })
  })
  const result = rank({ query, documents: [{ id: 'a', summary: prefix + 'tail', body: 'private' }],
    lexical: [], resources: '.' }, resources)
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal(result.prefixes, 1)
  assert.equal(result.queryTruncated, true)
  assert.equal(result.summariesTruncated, 1)
  assert.equal(result.limits.tokensPerText, 128)
  assert.deepEqual(result.rankings, { lexical: [], semantic: ['a'], fused: ['a'] })
})

test('timeout, signal, oversized or malformed output never yield partial rankings or expose stderr', t => {
  let response
  t.mock.method(childProcess, 'spawnSync', () => response)
  for (const [child, reason] of [
    [{ error: { code: 'ETIMEDOUT' } }, 'embedding_timeout'],
    [{ error: { code: 'ENOBUFS' } }, 'embedding_output_too_large'],
    [{ status: 103 }, 'runtime_unavailable'],
    [{ status: 1, stderr: Buffer.from('resource_digest_mismatch\n') }, 'resource_digest_mismatch'],
    [{ status: 1, stderr: Buffer.from('private') }, 'embedding_failed'],
    [{ ...success(output), signal: 'SIGKILL' }, 'embedding_failed'],
    [{ status: 0, stdout: Buffer.from('{') }, 'invalid_embedding_output'],
    ...[{ scores: [] }, { scores: [null] }, { scores: [2] }, { truncated: [1, 0] },
      { startupMs: -1 }].map(patch => [success({ ...output, ...patch }), 'invalid_embedding_output'])
  ]) {
    response = child
    assert.throws(() => rank(input, resources), { message: reason })
  }
})

test('real pinned CPU model ranks English summaries for Korean and reports token truncation', () => {
  const result = rank({ ...input, query: '비밀번호를 어떻게 변경하나요?', documents: [
    { id: 'other', summary: 'How to cook rice in a pot. '.repeat(40) },
    { id: 'match', summary: 'How can I change my password?' }
  ] }, resources)
  assert.equal(result.rankings.semantic[0], 'match')
  assert.equal(result.summariesTruncated, 1)
  assert.equal(result.candidates, 2)
  assert.ok(result.timing.inferenceMs > 0)
})
