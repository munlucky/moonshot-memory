import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const base = '76b6040767b45b395fac3d6157651f53eab041bb'
const root = resolve(import.meta.dirname, '../..')
const file = fileURLToPath(import.meta.url)
const controls = ['DEC-10', 'DEC-20', 'DEC-25', 'DEC-29']
const misses = ['DEC-05', 'DEC-15']
const dropReasons = {
  incomplete_turn: 'INCOMPLETE_TURN', invalid_jsonl: 'INVALID_JSONL',
  foreign_cwd: 'PROJECT_MISMATCH', ambiguous_workspace_roots: 'MULTI_WORKSPACE_ROOTS',
  missing_task: 'MISSING_TASK', ambiguous_task: 'AMBIGUOUS_TASK',
  subagent_turn: 'SUBAGENT_EXCLUDED', unapproved_pending: 'UNAPPROVED_PENDING',
  cross_lang_query_gap: 'RECALL_QUERY_MISS'
}
const pins = {
  dataset: '15730f5b7a7a460b141f9f2ec1330179f1967fd0e96ff93523fcb2997735fcf1',
  probes: '8f48fad67017965838b90ea9e51546e77d93ec0e1fda0630baa6b2c642115fb1',
  claims: '859b677d9c8e4ab63a131c6cd22d452f08638f4a96633b205002fa62eedd5268'
}

function read(path) {
  return readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
}

function digest(text) {
  return createHash('sha256').update(text).digest('hex')
}

function ordered(rows, ids) {
  assert.ok(Array.isArray(rows) && ids.length > 0)
  const index = new Map(rows.map(row => [row.id, row]))
  assert.equal(index.size, rows.length, 'duplicate case')
  assert.deepEqual(new Set(ids), new Set(index.keys()), 'case inventory')
  return ids.map(id => index.get(id))
}

export function validateClaims(gold) {
  assert.equal(gold.version, 1)
  assert.equal(gold.source, 'stage0-handwritten-development')
  const ids = ['KO', 'EN'].flatMap(lang =>
    ['DIRECT', 'QUOTE', 'NEGATE', 'REVOKE', 'MULTI'].map(kind => lang + '-' + kind))
  for (const c of ordered(gold.cases, ids)) {
    assert.equal(c.language, c.id.slice(0, 2).toLowerCase())
    assert.ok(c.body.trim())
    const kind = c.id.split('-')[1]
    assert.equal(c.expected.length, kind === 'QUOTE' ? 0 : kind === 'MULTI' ? 2 : 1)
    let end = 0
    for (const a of c.expected) {
      assert.equal(a.actor, 'user')
      assert.equal(a.polarity, ({ NEGATE: 'prohibit', REVOKE: 'revoke' })[kind] ?? 'affirm')
      assert.ok(a.target.trim() && a.scope.trim() && a.span.includes(a.target) && a.span.includes(a.scope))
      const start = c.body.indexOf(a.span)
      assert.ok(start >= end && start === c.body.lastIndexOf(a.span))
      end = start + a.span.length
    }
  }
}

function inputs() {
  const dataset = read('../decision-eval-dataset.json')
  const claims = read('./claims.json')
  const fingerprints = { dataset: digest(dataset), probes: digest(read('../dev-probe-hashes.mjs')), claims: digest(claims) }
  assert.deepEqual(fingerprints, pins, 'LF SHA-256 mismatch')
  const gold = JSON.parse(claims)
  validateClaims(gold)
  const data = JSON.parse(dataset)
  const all = [...data.cases, ...data.e2e_boundary_cases, ...gold.cases]
  assert.equal(new Set(all.map(c => c.id)).size, 51)
  return { data, gold, all, fingerprints }
}

// Match verbatim evidence only. A fused output covers multiple spans partially,
// but never earns multiple exact hits. A changed target or polarity has no credit.
export function scoreClaims(gold, outputs) {
  validateClaims(gold)
  const totals = { expected: 0, outputs: 0, exact: 0, partial: 0, missing: 0, spurious: 0 }
  const rows = ordered(outputs, gold.cases.map(c => c.id))
  const cases = gold.cases.map(({ id, body, expected }, i) => {
    const strings = rows[i].claims
    assert.ok(Array.isArray(strings) && strings.every(s => typeof s === 'string' && s.trim()))
    const used = new Set()
    const spans = expected.map(({ span }) => {
      const output = strings.indexOf(span)
      if (output >= 0) used.add(output)
      return { start: body.indexOf(span), length: span.length, output, status: output < 0 ? 'missing' : 'exact' }
    })
    strings.forEach((s, output) => {
      if (used.has(output) || !body.includes(s)) return
      const covered = expected.flatMap(({ span }, j) => s.includes(span) ? [j] : [])
      if (covered.length < 2 || covered.some(j => spans[j].status !== 'missing')) return
      used.add(output)
      for (const j of covered) Object.assign(spans[j], { status: 'partial', output })
    })
    for (const span of spans) {
      if (span.output < 0) span.output = null
      totals[span.status]++
    }
    const spurious = strings.flatMap((_, j) => used.has(j) ? [] : [j])
    totals.expected += spans.length
    totals.outputs += strings.length
    totals.spurious += spurious.length
    return { id, spans, outputs: strings.length, spurious }
  })
  return { unit: 'expected_span', falsePositiveUnit: 'output', semanticFields: 'N/A', totals, cases }
}

function summarizeUnit(rows, data) {
  const confusion = { TP: 0, FP: 0, TN: 0, FN: 0 }
  let expected = 0, extracted = 0, equal = 0
  const cases = ordered(rows, data.cases.map(c => c.id)).map(({ id, count, outcome }, i) => {
    const c = data.cases[i]
    assert.ok(Number.isSafeInteger(count) && count >= 0)
    assert.equal(outcome, c.expected_decision ? (count ? 'TP' : 'FN') : (count ? 'FP' : 'TN'))
    confusion[outcome]++
    if (c.expected_decision) {
      expected += c.expected_claim_count
      extracted += count
      if (count === c.expected_claim_count) equal++
    }
    return { id, count, outcome }
  })
  assert.deepEqual(confusion, { TP: 14, FP: 2, TN: 14, FN: 2 })
  assert.deepEqual([expected, extracted, equal], [20, 17, 13])
  assert.deepEqual(cases.filter(c => c.outcome === 'FN').map(c => c.id), misses)
  const { TP, FP, FN } = confusion
  return {
    unit: 'input', total: cases.length, confusion, cases,
    precision: TP / (TP + FP), recall: TP / (TP + FN), f1: 2 * TP / (2 * TP + FP + FN),
    positiveClaims: { unit: 'claim', expected, extracted },
    exactCounts: { unit: 'positive_input', equal, total: TP + FN }
  }
}

function summarizePipeline(rows, negatives, data) {
  const positives = data.cases.filter(c => c.expected_decision)
  const planned = [...positives, ...data.e2e_boundary_cases]
  const cases = ordered(rows, planned.map(c => c.id)).map(({ id, group, expected, actual, reason, readVerified }, i) => {
    const stage = planned[i].expected_drop_stage ?? null
    assert.equal(group, stage ? 'boundary' : 'clean_path')
    assert.equal(expected, stage)
    assert.equal(actual, misses.includes(id) ? 'decision_extraction' : stage, id)
    assert.equal(reason, stage ? dropReasons[planned[i].scenario_type] : actual ? 'EXTRACTOR_MISS' : null, id)
    assert.equal(readVerified, actual === null, id)
    return { id, group, expected, actual, reason, readVerified }
  })
  const checked = ordered(negatives, controls).map(({ id, leaked }) => {
    assert.equal(leaked, false, id)
    return { id, leaked }
  })
  const clean = cases.filter(c => c.group === 'clean_path')
  const boundary = cases.filter(c => c.group === 'boundary')
  return {
    unit: 'scenario', source: 'synthetic_codex', client: 'synthetic_claude_stdio',
    clean: { total: clean.length, retained: clean.filter(c => c.readVerified).length, cases: clean },
    boundary: { total: boundary.length, matched: boundary.filter(c => c.expected === c.actual).length, cases: boundary },
    negative: { total: checked.length, leaked: checked.filter(c => c.leaked).length, cases: checked }
  }
}

function metadata({ gold, data, fingerprints }) {
  const head = execFileSync('git', ['--git-dir=.git', 'rev-parse', 'HEAD'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  }).trim()
  assert.match(head, /^[a-f0-9]{40}$/)
  return {
    version: 1, base, head, node: process.version, platform: process.platform,
    arm: 'C', model: 'synthetic', seed: 'fixed-order', repetitions: 1,
    datasetVersion: data.schema_version, claimsVersion: gold.version, source: gold.source,
    sha256LF: { ...fingerprints, evaluator: digest(read('./baseline.mjs')), legacy: digest(read('../decision-eval.mjs')) }
  }
}

function verifyOverlap(o, n) {
  assert.equal(o.evaluated_items, n)
  assert.equal(o.dev_probe_reference_count, 12)
  assert.equal(o.contract_file_checked, false)
  assert.equal(o.overlap_count, 0)
  assert.equal(o.internal_duplicate_count, 0)
}

async function measure() {
  const plan = inputs()
  const { data, gold, all } = plan
  const { runDecisionEvaluation, checkDevProbeOverlap } = await import('../decision-eval.mjs')
  const { extractDecisionClaims } = await import('../../dist/store/episodes.js')
  const overlap = checkDevProbeOverlap({ cases: all }, null)
  verifyOverlap(overlap, 51)
  const development = scoreClaims(gold, gold.cases.map(({ id, body }) => ({ id, claims: extractDecisionClaims(body) })))
  const report = await runDecisionEvaluation()
  verifyOverlap(report.overlap_check, 41)
  const u = report.unit_extraction
  const unit = summarizeUnit(u.per_case.map(c => {
    assert.equal(c.extracted_count, c.extracted_claims.length)
    return { id: c.id, count: c.extracted_count, outcome: c.outcome }
  }), data)
  assert.deepEqual([u.tp, u.fp, u.tn, u.fn, u.total_cases, u.positive_cases, u.negative_cases],
    [14, 2, 14, 2, 32, 16, 16])
  assert.deepEqual([u.precision, u.recall, u.f1], [unit.precision, unit.recall, unit.f1])
  const counts = u.claim_count_metrics
  assert.deepEqual([counts.total_expected_claims, counts.total_extracted_claims_on_positives,
    counts.exact_count_matches], [20, 17, 13])
  const e = report.e2e_pipeline
  assert.deepEqual([e.source_host, e.query_host, e.sync_status], ['codex', 'claude', 'synced'])
  assert.deepEqual([e.clean_path.total_entered, e.clean_path.final_retained, e.boundary_scenarios.total_entered,
    e.boundary_scenarios.final_retained, e.negative_controls.total, e.negative_controls.leaked_count], [16, 14, 9, 0, 4, 0])
  const pipeline = summarizePipeline(e.per_scenario.map(c => {
    if (c.read_verified) assert.ok(c.recalled_wikis > 0 && c.approved_wikis > 0)
    else assert.equal(c.recalled_wikis, 0)
    if (!c.read_verified && c.dropped_at_stage !== 'cross_host_retrieval') assert.equal(c.approved_wikis, 0)
    return { id: c.id, group: c.group, expected: c.expected_drop_stage,
      actual: c.dropped_at_stage, reason: c.drop_reason, readVerified: c.read_verified }
  }), e.negative_controls.per_case.map(c => {
    assert.deepEqual([c.proposals_generated, c.approved_wikis, c.cross_host_wiki_hits], [0, 0, 0])
    return { id: c.id, leaked: c.leaked }
  }), data)
  return { status: 'PASS', unit, pipeline, development,
    overlap: { evaluated: overlap.evaluated_items, references: overlap.dev_probe_reference_count, hits: overlap.overlap_count } }
}

export function verifyBaseline(result) {
  const plan = inputs()
  const { clean, boundary, negative } = result.pipeline
  const pipeline = summarizePipeline([...clean.cases, ...boundary.cases], negative.cases, plan.data)
  const unit = summarizeUnit(result.unit.cases, plan.data)
  const dev = result.development
  const rows = ordered(dev.cases, plan.gold.cases.map(c => c.id))
  // Reconstruct the permitted output-to-span assignments without storing text.
  const development = scoreClaims(plan.gold, rows.map(({ id, spans, outputs }, i) => {
    assert.ok(Number.isSafeInteger(outputs) && outputs >= 0 && outputs <= 8)
    const claims = Array(outputs).fill('<unmatched>')
    const c = plan.gold.cases[i]
    spans.forEach(({ output, status }, j) => {
      if (output === null) return
      assert.ok(Number.isInteger(output) && output >= 0 && output < outputs)
      claims[output] = status === 'partial' ? c.body : c.expected[j].span
    })
    return { id, claims }
  }))
  assert.deepEqual(result, { status: 'PASS', metadata: metadata(plan), unit, pipeline, development,
    overlap: { evaluated: 51, references: 12, hits: 0 } })
  return result
}

export function runBaseline() {
  const provenance = metadata(inputs())
  const dir = mkdtempSync(join(tmpdir(), 'stage0-decisions-'))
  try {
    const child = spawnSync(process.execPath, [file, '--isolated'], {
      cwd: dir, timeout: 120000, encoding: 'utf8',
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
        TEMP: dir, TMP: dir, TMPDIR: dir, APPDATA: dir, LOCALAPPDATA: dir,
        MOONSHOT_MEMORY_HOME: join(dir, 'memory'), GIT_CEILING_DIRECTORIES: dir
      }
    })
    if (child.status !== 0) {
      const reason = child.error?.code ?? child.stderr.match(/FAILED baseline [A-Z_0-9]+/)?.[0] ?? 'child exit ' + child.status
      throw new Error('FAILED baseline: ' + reason)
    }
    return verifyBaseline({ ...JSON.parse(child.stdout), metadata: provenance })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv[2] === '--isolated') {
    try {
      assert.equal(process.cwd(), tmpdir())
      assert.equal(process.env.MOONMEM_DEV_PROBE_PATH, undefined)
      console.log(JSON.stringify(await measure()))
    } catch (error) {
      const line = error.stack?.match(/baseline\.mjs:(\d+)/)?.[1]
      console.error('FAILED baseline ' + (error.code ?? 'ERROR') + '_L' + line)
      process.exitCode = 1
    }
  } else console.log(JSON.stringify(runBaseline()))
}
