import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { failureReport, measure, summarize } from '../research/stage0/run.mjs'
import { compareEvents } from '../research/stage0/parser-parity.mjs'
import { benchmarkEnv, summarizeLatency } from '../research/stage0/latency.mjs'
import { PRIVACY_SENTINELS } from './fixtures/real-session-shapes.mjs'

test('independent measurements require complete, consistent cases and safe aggregates', () => {
  const reports = measure()
  const out = summarize(reports)
  assert.equal(out.status, 'PASS')
  assert.equal(out.baseline.clean.retained, 14)
  // Two of these are the finished turn in front of an unfinished line.
  assert.equal(out.parser.hosts.reduce((n, h) => n + h.events.l0, 0), 15)
  assert.equal(out.applicability.expandedMatched, 1)
  assert.equal(out.coding.arithmeticOnly.regression.value, 1 / 3)
  assert.doesNotMatch(JSON.stringify(out), /dataset_path|warm_samples|[\\/]/)
  for (const mutate of [
    r => delete r.parser,
    r => r.baseline.pipeline.clean.cases.pop(),
    r => r.baseline.pipeline.boundary.cases[0].actual = null,
    r => r.coding.cases[1] = r.coding.cases[0],
    r => r.coding.cases[0].negative.exit = 0,
    r => r.coding.arithmeticExample.N++,
    r => r.applicability.status = 'SKIPPED',
    r => r.baseline.unit.total++,
    r => r.parser.hosts[0].events.expected++,
    r => r.parser.cases[0].status = 'PASS',
    r => r.applicability.metadata.arm = 'A'
  ]) {
    const bad = structuredClone(reports)
    mutate(bad)
    assert.throws(() => summarize(bad))
  }
  for (const value of ['C:\\synthetic\\private', '/tmp/synthetic', PRIVACY_SENTINELS.syntheticSecretsInBody.token]) {
    assert.throws(() => summarize({ ...reports, value }), /^Error: private output$/)
  }
})

function isolatedFailure(stage, message) {
  const error = Object.assign(new Error('measurement failed', { cause: new Error(message) }), { stage })
  return failureReport('verify', error)
}

test('parser mismatch keeps the case and classification, distinct from a failed child', () => {
  const parser = { status: 'FAILED', stage: 'parser' }
  assert.throws(() => compareEvents([['planned', 'user']], []), error => {
    assert.deepEqual(isolatedFailure('parser', 'FAILED parser parse-CX-main ' + error.message + ' L205'),
      { ...parser, phase: 'parse-CX-main', reason: 'mismatch_missing' })
    return true
  })
  assert.deepEqual(isolatedFailure('parser', 'FAILED parser initial-AG-cli mismatch masking_content L205'),
    { ...parser, phase: 'initial-AG-cli', reason: 'mismatch_masking_content' })
  assert.deepEqual(isolatedFailure('parser', 'FAILED parser child 1'),
    { ...parser, phase: 'child', reason: 'child_exit' })
  assert.deepEqual(isolatedFailure('parser', 'FAILED parser child ETIMEDOUT'),
    { ...parser, phase: 'child', reason: 'ETIMEDOUT' })
  assert.deepEqual(failureReport('latency', new Error('benchmark exit', { cause: { code: 'ENOENT' } })),
    { status: 'FAILED', stage: 'latency', phase: 'child', reason: 'ENOENT' })
})

test('only known stage-specific child diagnostics survive serialization', () => {
  for (const [stage, message, phase, reason] of [
    ['baseline', 'FAILED baseline: FAILED baseline ERR_ASSERTION_L202', 'evaluation', 'ERR_ASSERTION'],
    ['baseline', 'FAILED baseline: child exit 2', 'child', 'child_exit'],
    ['parser', 'FAILED parser audit ERR_ASSERTION L101', 'audit', 'ERR_ASSERTION'],
    ['applicability', 'FAILED applicability visibility-history UNBOUND L201', 'visibility-history', 'UNBOUND'],
    ['coding', 'FAILED coding body-negative ERR_ASSERTION L100', 'body-negative', 'ERR_ASSERTION']
  ]) assert.deepEqual(isolatedFailure(stage, message), { status: 'FAILED', stage, phase, reason })

  const marker = PRIVACY_SENTINELS.syntheticSecretsInBody.token
  for (const message of [
    'FAILED parser parse-CX-main mismatch missing_' + marker + ' L12',
    'FAILED parser parse-CX-main mismatch missing_secret L12',
    'FAILED parser parse-' + marker + ' ERR_ASSERTION L12',
    'FAILED parser audit PRIVATE_CODE L12', 'FAILED parser body-negative ERR_ASSERTION L12',
    'FAILED parser child C:\\private', 'FAILED parser audit ERR_ASSERTION L12\n/tmp/private',
    'FAILED coding family ERR_ASSERTION L12'
  ]) assert.deepEqual(isolatedFailure('parser', message),
    { status: 'FAILED', stage: 'parser', reason: 'execution_or_contract_error' })
  assert.deepEqual(isolatedFailure(marker, marker),
    { status: 'FAILED', stage: 'verify', reason: 'execution_or_contract_error' })
})

test('unknown switches fail without echoing input', () => {
  const run = spawnSync(process.execPath, ['research/stage0/run.mjs', '--verify', '/private'], { encoding: 'utf8' })
  assert.equal(run.status, 1)
  assert.equal(run.stdout, '')
  assert.equal(JSON.parse(run.stderr).status, 'FAILED')
  assert.doesNotMatch(run.stderr, /private/)
})

test('indexed benchmark environment selects only explicit conditions', () => {
  const env = benchmarkEnv('isolated')
  assert.deepEqual(Object.keys(env).filter(k => k.includes('BENCH')).sort(),
    ['MOONSHOT_MEMORY_BENCH_MODE', 'MOONSHOT_MEMORY_BENCH_SAMPLES', 'MOONSHOT_MEMORY_BENCH_SIZES'])
  assert.equal(env.MOONSHOT_MEMORY_BENCH_MODE, 'indexed')
  assert.equal(env.MOONSHOT_MEMORY_BENCH_SIZES, '1000,10000')
  assert.equal(env.MOONSHOT_MEMORY_BENCH_SAMPLES, '50')
  assert.equal(env.USERPROFILE, 'isolated')
  assert.equal(env.MOONSHOT_MEMORY_BINDING, undefined)
})

test('nearest rank on rounded wall samples, separate first and service, no raw export', () => {
  const indexed = {
    first_with_mcp_ms: 70, warm_p50_ms: 2.1, warm_p95_ms: 11, warm_service_p50_ms: 1,
    warm_reconcile_p50_ms: 0, warm_samples_ms: [11, 1, 2.1, 4],
    memory_read_once_ms: 1, memory_resume_once_ms: 2, memory_recall_once_ms: 3
  }
  const row = { query: '캐시', size: 40, samples: 4, report: { indexed } }
  const check = m => summarizeLatency([{ ...row, report: { indexed: m } }], [40], 4)
  assert.deepEqual(check(indexed), [{ size: 40, firstCalls: 1, firstMs: 70, warmCalls: 4,
    warmP50Ms: 2.1, warmP95Ms: 11, serviceP50Ms: 1 }])
  for (const patch of [
    { warm_samples_ms: [1, 2.1, 11] }, { warm_samples_ms: [11, NaN, 2.1, 4] },
    { warm_samples_ms: [11, null, 2.1, 4] }, { first_with_mcp_ms: -1 },
    { warm_service_p50_ms: Infinity }, { warm_service_p50_ms: undefined },
    { warm_p50_ms: 3.1 }, { warm_p95_ms: 4 }
  ]) assert.throws(() => check({ ...indexed, ...patch }))
  assert.throws(() => summarizeLatency([row]))
  assert.throws(() => summarizeLatency([row, row], [40, 80], 4))
})
