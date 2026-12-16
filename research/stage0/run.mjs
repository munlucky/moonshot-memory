import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBaseline, verifyBaseline } from './baseline.mjs'
import { runParserParity, verifyParserParity } from './parser-parity.mjs'
import { parserGold } from './parser-cases.mjs'
import { codingInputs } from './coding-cases.mjs'
import { runApplicability, verifyApplicability } from './applicability.mjs'
import { runPairedCoding, verifyPairedCoding } from './execution.mjs'
import { runLatency } from './latency.mjs'
import { PRIVACY_SENTINELS } from '../../test/fixtures/real-session-shapes.mjs'

const stages = {
  baseline: [runBaseline, verifyBaseline],
  parser: [runParserParity, verifyParserParity],
  applicability: [runApplicability, verifyApplicability],
  coding: [runPairedCoding, verifyPairedCoding]
}
const base = '76b6040767b45b395fac3d6157651f53eab041bb'
function version() {
  const git = rev => execFileSync('git', ['--git-dir=.git', 'rev-parse', rev], {
    cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  }).trim()
  const tree = git(base + '^{tree}')
  assert.equal(tree, 'b2f8daa7caed9129b8ef0253c45679fb41891db7')
  const head = git('HEAD')
  assert.match(head, /^[a-f0-9]{40}$/)
  const sha256LF = name => createHash('sha256').update(
    readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n')).digest('hex')
  return { version: 1, base, tree, head, node: process.version, platform: process.platform,
    integrationHash: sha256LF('./run.mjs'), latencyHash: sha256LF('./latency.mjs'),
    benchmarkHash: sha256LF('../recall-benchmark.mjs') }
}

function publicOnly(value) {
  // 0A reports unsupported semantic fields with this exact non-path value.
  const text = JSON.stringify(value, (key, v) => key === 'semanticFields' && v === 'N/A' ? null : v)
  const markers = Object.values(PRIVACY_SENTINELS).flatMap(group => Object.values(group))
  if (markers.some(s => text.includes(s)) || /PUBLIC_FIXTURE|SYNTHETIC_THINKING|[\\/]/i.test(text)) {
    throw new Error('private output')
  }
  return value
}

// Only decode the fixed diagnostics emitted by the isolated runners. Never
// forward stderr, assertion details, line numbers or unrecognized tokens.
const phases = {
  parser: new Set(['workspace', 'audit', 'discovery', 'enable', 'initial', 'append', 'replay',
    ...parserGold().flatMap(({ id }) => ['parse', 'initial', 'append', 'replay'].map(p => p + '-' + id))]),
  applicability: new Set(['setup', 'ranking', 'wiki', 'single-document', 'scope', 'correction',
    'fee-original', 'fee-rate', 'fee-comment', 'fee-description',
    ...['pending', 'other-project', 'foreign-only', 'pending-only', 'raw-only', 'unrelated-only',
      'homonym', 'no-answer', 'before-approval', 'after-approval', 'history', 'reverse-project']
      .map(id => 'visibility-' + id)]),
  coding: new Set(['setup', 'family', ...codingInputs().flatMap(({ id }) => [id + '-positive', id + '-negative'])])
}
const processCodes = new Set(['EPERM', 'ENOENT', 'EACCES', 'ETIMEDOUT', 'ENOBUFS', 'EAGAIN', 'ENOMEM'])
const knownCodes = new Set([...processCodes, 'ERR_ASSERTION', 'ERR_MODULE_NOT_FOUND', 'ERROR',
  'UNBOUND', 'CONFLICT', 'RECOVERY_REQUIRED', 'INVALID_CHECKOUT', 'SCOPE_CHANGED'])
const differences = new Set(['duplicate', 'missing', 'extra', 'order', 'attribution', 'masking', 'content'])

export function failureReport(stage, error) {
  const wrapped = stage === 'verify' && typeof error.stage === 'string' && Object.hasOwn(stages, error.stage)
  if (wrapped) stage = error.stage
  else if (!['arguments', 'version', 'verify', 'latency'].includes(stage)) stage = 'verify'
  const source = wrapped ? error.cause : error
  const message = source?.message
  const failed = { status: 'FAILED', stage }
  if (message === 'private output' || message === 'FAILED parser sensitive marker' ||
      message === 'FAILED parser private data') return { ...failed, reason: 'private_output' }
  if (typeof message === 'string') {
    const prefix = stage === 'baseline' ? 'FAILED baseline: ' : 'FAILED ' + stage + ' '
    const detail = message.startsWith(prefix) ? message.slice(prefix.length) : ''
    const child = stage === 'baseline' && processCodes.has(detail) ? detail :
      detail.match(stage === 'baseline' ? /^child exit (\w+)$/ : /^child (\w+)$/)?.[1]
    if (processCodes.has(child) || /^(?:[1-9]\d*|null)$/.test(child)) {
      return { ...failed, phase: 'child', reason: processCodes.has(child) ? child : 'child_exit' }
    }
    if (stage === 'baseline') {
      const code = detail.match(/^FAILED baseline ([A-Z_0-9]+)_L\d*$/)?.[1]
      if (knownCodes.has(code)) return { ...failed, phase: 'evaluation', reason: code }
    }
    if (detail === 'repeatability' && ['coding', 'applicability'].includes(stage)) {
      return { ...failed, reason: 'repeatability' }
    }
    const match = detail.match(/^([\w-]+) (mismatch )?(\w+) L(?:\d+|undefined)$/)
    if (match && phases[stage]?.has(match[1])) {
      const [, phase, mismatch, code] = match
      if (!mismatch && knownCodes.has(code)) return { ...failed, phase, reason: code }
      const parts = code.split('_')
      if (stage === 'parser' && mismatch && parts.length === new Set(parts).size &&
          parts.every(part => differences.has(part))) return { ...failed, phase, reason: 'mismatch_' + code }
    }
    if (stage === 'latency' && message === 'benchmark exit') {
      const code = source.cause?.code
      return { ...failed, phase: 'child', reason: processCodes.has(code) ? code : 'child_exit' }
    }
  }
  return { ...failed, reason: knownCodes.has(source?.code) ? source.code : 'execution_or_contract_error' }
}

export function measure() {
  const reports = {}
  for (const [name, [run]] of Object.entries(stages)) {
    try {
      reports[name] = run()
      // The other two stages already compare independent homes internally.
      if (name === 'baseline' || name === 'parser') assert.deepEqual(run(), reports[name])
    } catch (cause) {
      throw Object.assign(new Error('measurement failed', { cause }), { stage: name })
    }
  }
  return reports
}

export function summarize(reports, runtime = version()) {
  publicOnly(reports)
  assert.deepEqual(Object.keys(reports).sort(), Object.keys(stages).sort())
  const provenance = {}
  for (const [name, [, verify]] of Object.entries(stages)) {
    const { metadata } = verify(reports[name])
    const { base, head, node, platform, ...details } = metadata
    assert.deepEqual([base, head, node, platform], [runtime.base, runtime.head, runtime.node, runtime.platform])
    provenance[name] = details
  }
  const { baseline: b, parser: p, applicability: a, coding: c } = reports
  const { cases, ...unit } = b.unit
  const { clean, boundary, negative } = b.pipeline
  assert.deepEqual(b.development.totals, { expected: 10, outputs: 7, exact: 5, partial: 2, missing: 3, spurious: 1 })
  assert.deepEqual([cases.length, clean.total, boundary.total, negative.total, b.development.cases.length,
    p.cases.length, a.fee.cases.length, a.wiki.single.length, a.wiki.visibility.length, c.cases.length],
    [32, 16, 9, 4, 10, 12, 4, 4, 12, 6])
  return publicOnly({
    status: 'PASS', runtime, provenance, independentHomesPerStage: 2,
    baseline: { unit, overlap: b.overlap, clean: { retained: clean.retained, total: clean.total,
      missed: clean.cases.filter(x => !x.readVerified).map(x => x.id) },
      boundary: { matched: boundary.matched, total: boundary.total },
      negative: { leaked: negative.leaked, total: negative.total },
      development: { inputs: b.development.cases.length, spansAndOutputs: b.development.totals } },
    parser: { hosts: p.hosts, excludedFiles: p.cases.filter(x => x.status !== 'synced').map(x => [x.id, x.reason]),
      maskingDifferences: p.cases.filter(x => x.maskingDifference).map(x => x.id),
      unauthorizedBytes: p.unauthorizedBytes, appended: p.appended, replayAdded: p.replayAdded },
    applicability: { mutations: a.fee.cases, defaultMatched: a.ranking.defaults.filter(x => x[1] === 'matched').length,
      defaultChecks: a.ranking.defaults.length, expandedMatched: a.ranking.expanded.filter(x => x[1] === 'matched').length,
      expandedChecks: a.ranking.expanded.length, single: a.wiki.single, visibilityChecks: a.wiki.visibility.length },
    coding: { unit: c.unit, tasks: c.cases.map(x => x.id), positivePassed: c.cases.filter(x => !x.positive.exit).length,
      negativeAssertions: c.cases.filter(x => x.negative.exit === 1).length, scope: c.scope,
      arithmeticOnly: c.arithmeticExample }
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let stage = 'arguments'
  try {
    const mode = process.argv[2]
    assert.ok(process.argv.length === 3 && ['--verify', '--latency'].includes(mode))
    stage = 'version'
    const runtime = version()
    stage = mode.slice(2)
    const result = mode === '--verify' ? summarize(measure(), runtime)
      : publicOnly({ status: 'PASS', runtime, ...runLatency() })
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(JSON.stringify(failureReport(stage, error)))
    process.exitCode = 1
  }
}
