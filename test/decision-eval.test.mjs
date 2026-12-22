import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { extractDecisionClaims } from '../dist/store/episodes.js'
import {
  checkDevProbeOverlap,
  DEFAULT_DATASET_PATH,
  DEFAULT_DEV_PROBE_PATH,
  DEV_PROBE_REFERENCE_HASHES,
  E2E_STAGES,
  formatReport,
  loadDataset,
  normalizeText,
  runDecisionEvaluation
} from '../research/decision-eval.mjs'

// Reviewed extractor revision: a891831 plus the standing-rule cues evaluated below.
const BASELINE_COMMIT = 'a891831 + standing-rule cues (2026-12-22)'

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function extractDecisionSection(sourceText) {
  const normalized = sourceText.replace(/\r\n?/g, '\n')
  const start = normalized.indexOf('// Decision extraction patterns')
  const end = normalized.indexOf('function record(p: Project, id: string)')
  assert.ok(start >= 0 && end > start, 'unable to locate extractDecisionClaims section in episode discovery')
  return normalized.slice(start, end)
}

// Pin the LF-normalized bytes of the reviewed revision so release archives need no Git history.
test('extractDecisionClaims and its decision regex patterns match the reviewed revision', () => {
  const currentSrc = readFileSync(resolve('src/store/episode-discovery.ts'), 'utf8')

  const currentDecisionBlock = extractDecisionSection(currentSrc)
  assert.equal(
    sha256(currentDecisionBlock),
    '3e0155c4fee3c57b40dd795b138710b0c766bd7dac1b2500e9eaf8ee92ef2679',
    `extractDecisionClaims and decision regex patterns must remain byte-for-byte identical to ${BASELINE_COMMIT}`
  )

  for (const symbol of [
    'DECISION_PREFIX_RE',
    'EPHEMERAL_RE',
    'HYPOTHETICAL_RE',
    'REPORTED_SPEECH_RE',
    'ONEOFF_KO_RE',
    'ONEOFF_EN_RE',
    'KO_DURABLE_DECISION_RE',
    'EN_DURABLE_DECISION_RE',
    'CORRECTION_CUE_RE',
    'export function extractDecisionClaims'
  ]) {
    assert.ok(currentDecisionBlock.includes(symbol), `missing expected symbol ${symbol} in decision block`)
  }
})

test('decision-eval-dataset.json has 24+ independent cases, full category coverage, and 0 overlap with dev-probe-12-cases.json', () => {
  const dataset = loadDataset(DEFAULT_DATASET_PATH)
  assert.ok(Array.isArray(dataset.cases), 'dataset.cases must be an array')
  assert.ok(dataset.cases.length >= 24, `expected >= 24 cases, got ${dataset.cases.length}`)

  const categories = new Set(dataset.cases.map(c => c.category))
  for (const required of [
    'ko_en_mixed',
    'quotes_reported_speech',
    'one_off_exception',
    'ambiguous_agreement',
    'revocation_retraction',
    'multi_decision'
  ]) {
    assert.ok(categories.has(required), `missing required category: ${required}`)
  }

  // Self-contained overlap check (works without external contract directory)
  const selfContained = checkDevProbeOverlap(dataset, null)
  assert.equal(selfContained.dev_probe_reference_count, 12)
  assert.equal(selfContained.overlap_count, 0, `unexpected overlaps: ${JSON.stringify(selfContained.overlaps)}`)
  assert.equal(selfContained.internal_duplicate_count, 0, `internal duplicates: ${JSON.stringify(selfContained.internal_duplicates)}`)

  // Cross-check against the contract dev-probe-12-cases.json whenever present
  if (DEFAULT_DEV_PROBE_PATH && existsSync(DEFAULT_DEV_PROBE_PATH)) {
    const devProbe = JSON.parse(readFileSync(DEFAULT_DEV_PROBE_PATH, 'utf8'))
    assert.equal(devProbe.cases.length, 12)

    // Verify self-contained SHA-256 reference hashes match all 12 contract cases 1-to-1
    for (let i = 0; i < 12; i++) {
      const c = devProbe.cases[i]
      const ref = DEV_PROBE_REFERENCE_HASHES[i]
      const raw = String(c.body).replace(/\r\n?/g, '\n').trim()
      assert.equal(ref.id, c.id)
      assert.equal(ref.raw_sha256, sha256(raw))
      assert.equal(ref.norm_sha256, sha256(normalizeText(raw)))
    }

    const withContract = checkDevProbeOverlap(dataset, DEFAULT_DEV_PROBE_PATH)
    assert.equal(withContract.contract_file_checked, true)
    assert.equal(withContract.contract_case_count, 12)
    assert.equal(withContract.overlap_count, 0, `overlap with contract file: ${JSON.stringify(withContract.overlaps)}`)

    // Negative test: prove overlap detector actually catches a colliding dev-probe sentence (raw or normalized)
    const collidingDataset = {
      cases: [{ id: 'COLLIDE-1', body: `  ${devProbe.cases[0].body.toUpperCase()}  ` }],
      e2e_boundary_cases: []
    }
    const collided = checkDevProbeOverlap(collidingDataset, DEFAULT_DEV_PROBE_PATH)
    assert.equal(collided.overlap_count, 1, 'overlap detector must catch colliding dev-probe sentences')
  }
})

test('unit extractDecisionClaims evaluation and 8-stage synthetic E2E pipeline evaluation produce valid separated reports', async t => {
  const report = await runDecisionEvaluation()
  t.diagnostic('\n' + formatReport(report))

  assert.equal(report.overlap_check.overlap_count, 0)

  // 1. Validate unit evaluation metrics & structure
  const u = report.unit_extraction
  assert.equal(u.evaluator, 'extractDecisionClaims')
  assert.ok(u.total_cases >= 24)
  assert.equal(u.tp + u.fp + u.tn + u.fn, u.total_cases)
  assert.equal(u.tp + u.fn, u.positive_cases)
  assert.equal(u.tn + u.fp, u.negative_cases)
  assert.ok(u.precision >= 0 && u.precision <= 1)
  assert.ok(u.recall >= 0 && u.recall <= 1)
  assert.ok(u.f1 >= 0 && u.f1 <= 1)
  assert.ok(u.tp > 0 && u.tn > 0, 'unit eval must observe both true positives and true negatives')
  assert.ok(Object.keys(u.by_category).length >= 6)
  assert.ok(u.claim_count_metrics.total_expected_claims > u.positive_cases, 'multi-decision turns must expect >1 claim')
  assert.equal(typeof u.failure_modes, 'object')

  // 2. Validate 8-stage E2E pipeline evaluation structure & conservation invariants
  const e = report.e2e_pipeline
  assert.equal(e.source_host, 'codex')
  assert.equal(e.query_host, 'claude')
  assert.equal(e.sync_status, 'synced')

  const expectedStageOrder = E2E_STAGES.map(s => s.key)
  for (const funnelName of ['overall', 'clean_path', 'boundary_scenarios']) {
    const funnel = e[funnelName]
    assert.deepEqual(funnel.stages.map(s => s.stage), expectedStageOrder, `${funnelName}: stage order mismatch`)
    assert.equal(funnel.stages[0].entered, funnel.total_entered)

    let totalDropped = 0
    for (let i = 0; i < funnel.stages.length; i++) {
      const s = funnel.stages[i]
      assert.equal(s.retained + s.dropped, s.entered, `${funnelName}.${s.stage}: retained + dropped must equal entered`)
      if (i + 1 < funnel.stages.length) {
        assert.equal(funnel.stages[i + 1].entered, s.retained, `${funnelName}: next stage entered must equal previous retained`)
      }
      totalDropped += s.dropped
    }
    assert.equal(totalDropped, funnel.total_dropped)
    assert.equal(funnel.stages.at(-1).retained, funnel.final_retained)
    assert.equal(funnel.final_retained + funnel.total_dropped, funnel.total_entered)
  }

  // Verify clean-path positive cases complete the full 8-stage cross-host pipeline
  assert.ok(e.clean_path.final_retained >= 12, `expected >= 12 clean-path decisions retained E2E, got ${e.clean_path.final_retained}`)

  // Verify every boundary scenario drops at its exact expected stage
  const boundaryScenarios = e.per_scenario.filter(s => s.group === 'boundary')
  assert.ok(boundaryScenarios.length >= 8)
  for (const sc of boundaryScenarios) {
    assert.equal(
      sc.dropped_at_stage,
      sc.expected_drop_stage,
      `${sc.id} (${sc.scenario_type}) dropped at ${sc.dropped_at_stage} (${sc.drop_reason}), expected ${sc.expected_drop_stage}`
    )
  }

  // Verify negative controls produce zero leakage into approved wiki / cross-host recall
  assert.ok(e.negative_controls.total >= 4)
  assert.equal(e.negative_controls.leaked_count, 0, `negative controls leaked: ${JSON.stringify(e.negative_controls.per_case)}`)
})

test('research/decision-eval.mjs CLI exits 0 and emits valid JSON with --json', () => {
  const res = spawnSync(process.execPath, [resolve('research/decision-eval.mjs'), '--json'], {
    encoding: 'utf8',
    timeout: 120000
  })
  assert.equal(res.status, 0, `stderr=${res.stderr}`)
  const parsed = JSON.parse(res.stdout)
  assert.equal(parsed.schema_version, 1)
  assert.equal(parsed.overlap_check.overlap_count, 0)
  assert.equal(parsed.e2e_pipeline.overall.stages.length, 8)
  assert.ok(parsed.unit_extraction.total_cases >= 24)
})

test('standing-rule cues accept any verb without turning state reports or one-off requests into rules', () => {
  const rules = [
    'Never revert unrelated user changes without explicit permission.',
    'ALWAYS consider removing code before adding more.',
    'Prefer message passing over shared mutable state.',
    'For scaffolding tasks, always invoke the generator first.',
    'Concurrency: prefer message passing over locks.',
    '조문 인용에는 항상 시행일을 붙인다.',
    'Web Dashboard를 수정할 때는 항상 실제 브라우저를 띄워서 확인합니다.',
    '기존 노트를 절대 덮어쓰지 않습니다.',
    '사용자 승인 전 배포 금지.'
  ]
  for (const text of rules) assert.deepEqual(extractDecisionClaims(text), [text], text)
  const others = [
    'Never mind, I found it.', 'Always returns None on failure.', 'Always good to see tests.', 'Never seen this before.',
    'I never got the build to work.', 'Should we always run the linter?', 'Do not commit yet.', 'Run the tests.',
    '로그인하면 항상 오류가 발생합니다.', '버튼이 항상 보입니다.', '항상 목록이 초기화됩니다.', '앞으로 이동이 안 됩니다.',
    '금지 문자를 입력하면 오류가 납니다.', '테스트 돌려줘.'
  ]
  for (const text of others) assert.deepEqual(extractDecisionClaims(text), [], text)
})
