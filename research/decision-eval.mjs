import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { extractDecisionClaims } from '../dist/store/episodes.js'
import { check } from '../dist/domain/check.js'
import { approve, pendingReviews, review } from '../dist/domain/knowledge.js'
import { inputDigest } from '../dist/domain/records.js'
import { localKey } from '../dist/domain/session.js'
import { enableSync, runSync } from '../dist/adapters/sessions/sync.js'
import { loadSyncState } from '../dist/adapters/sessions/sync-state.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_DATASET_PATH = resolve(__dirname, 'decision-eval-dataset.json')
export const DEFAULT_DEV_PROBE_PATH = process.env.MOONMEM_DEV_PROBE_PATH

import { DEV_PROBE_REFERENCE_HASHES } from './dev-probe-hashes.mjs'
export { DEV_PROBE_REFERENCE_HASHES }

export const E2E_STAGES = [
  { key: 'user_decision', label: '사용자 결정' },
  { key: 'session_collection', label: '세션 수집' },
  { key: 'project_attribution', label: '프로젝트 귀속' },
  { key: 'task_attribution', label: '작업 귀속' },
  { key: 'decision_extraction', label: '결정 추출' },
  { key: 'candidate_generation', label: '후보 생성' },
  { key: 'user_approval', label: '사용자 승인' },
  { key: 'cross_host_retrieval', label: '다른 호스트 조회' }
]

const STAGE_INDEX = new Map(E2E_STAGES.map((s, i) => [s.key, i]))

export function normalizeText(text) {
  return String(text)
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(l => l.trim().replace(/^>+\s*/, ''))
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!?。]+$/g, '')
    .trim()
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function round4(n) {
  return Number(n.toFixed(4))
}

export function loadDataset(datasetPath = DEFAULT_DATASET_PATH) {
  return JSON.parse(readFileSync(datasetPath, 'utf8'))
}

export function checkDevProbeOverlap(dataset, devProbePath = DEFAULT_DEV_PROBE_PATH) {
  const refRawHashes = new Set(DEV_PROBE_REFERENCE_HASHES.map(r => r.raw_sha256))
  const refNormHashes = new Set(DEV_PROBE_REFERENCE_HASHES.map(r => r.norm_sha256))
  const refLineNormHashes = new Set(DEV_PROBE_REFERENCE_HASHES.flatMap(r => r.line_norm_sha256s))

  let contractFileChecked = false
  let contractCaseCount = 0
  if (devProbePath && existsSync(devProbePath)) {
    contractFileChecked = true
    const devProbe = JSON.parse(readFileSync(devProbePath, 'utf8'))
    const cases = Array.isArray(devProbe.cases) ? devProbe.cases : []
    contractCaseCount = cases.length
    for (const item of cases) {
      const raw = String(item.body).replace(/\r\n?/g, '\n').trim()
      refRawHashes.add(sha256(raw))
      refNormHashes.add(sha256(normalizeText(raw)))
      for (const line of raw.split('\n')) {
        const nl = normalizeText(line)
        if (nl) refLineNormHashes.add(sha256(nl))
      }
    }
  }

  const allEvalItems = [
    ...(dataset.cases ?? []).map(c => ({ id: c.id, source: 'cases', body: c.body })),
    ...(dataset.e2e_boundary_cases ?? []).map(c => ({ id: c.id, source: 'e2e_boundary_cases', body: c.body }))
  ]

  const overlaps = []
  const seenEvalNorm = new Map()
  const internalDuplicates = []

  for (const item of allEvalItems) {
    const raw = String(item.body).replace(/\r\n?/g, '\n').trim()
    const rawHash = sha256(raw)
    const norm = normalizeText(raw)
    const normHash = sha256(norm)

    if (seenEvalNorm.has(normHash)) {
      internalDuplicates.push({ id: item.id, duplicate_of: seenEvalNorm.get(normHash) })
    } else {
      seenEvalNorm.set(normHash, item.id)
    }

    if (refRawHashes.has(rawHash)) {
      overlaps.push({ id: item.id, source: item.source, match_type: 'exact_raw' })
      continue
    }
    if (refNormHashes.has(normHash)) {
      overlaps.push({ id: item.id, source: item.source, match_type: 'normalized_body' })
      continue
    }
    for (const line of raw.split('\n')) {
      const nl = normalizeText(line)
      if (nl && refLineNormHashes.has(sha256(nl))) {
        overlaps.push({ id: item.id, source: item.source, match_type: 'normalized_line' })
        break
      }
    }
  }

  return {
    dev_probe_reference_count: DEV_PROBE_REFERENCE_HASHES.length,
    contract_file_checked: contractFileChecked,
    contract_case_count: contractCaseCount,
    evaluated_items: allEvalItems.length,
    overlap_count: overlaps.length,
    overlaps,
    internal_duplicate_count: internalDuplicates.length,
    internal_duplicates: internalDuplicates
  }
}

function classifyFailureMode(c, extractedCount) {
  if (c.expected_decision && extractedCount === 0) {
    if (c.category === 'revocation_retraction') return 'FN_COLLOQUIAL_REVOCATION_WITHOUT_CUE'
    if (c.category === 'multi_decision') return 'FN_MULTI_DECISION_ALL_MISSED'
    return 'FN_NATURAL_PHRASING_WITHOUT_EXPLICIT_CUE'
  }
  if (!c.expected_decision && extractedCount > 0) {
    if (c.category === 'quotes_reported_speech') {
      return c.body.includes('\n') ? 'FP_UNQUOTED_MULTILINE_CITATION' : 'FP_REPORTED_SPEECH_MISSED'
    }
    if (c.category === 'one_off_exception') return 'FP_ONE_OFF_OR_EPHEMERAL_LEAK'
    if (c.category === 'ambiguous_agreement') return 'FP_AMBIGUOUS_AGREEMENT_LEAK'
    return 'FP_NON_DECISION_MATCH'
  }
  if (c.expected_decision && extractedCount < c.expected_claim_count) {
    return 'PARTIAL_MULTI_DECISION_UNDER_EXTRACTION'
  }
  if (c.expected_decision && extractedCount > c.expected_claim_count) {
    return 'PARTIAL_MULTI_DECISION_OVER_EXTRACTION'
  }
  return null
}

function metricsFromConfusion(tp, fp, tn, fn) {
  const precision = tp + fp === 0 ? 1 : round4(tp / (tp + fp))
  const recall = tp + fn === 0 ? 1 : round4(tp / (tp + fn))
  const f1 = precision + recall === 0 ? 0 : round4((2 * precision * recall) / (precision + recall))
  const total = tp + fp + tn + fn
  const accuracy = total === 0 ? 1 : round4((tp + tn) / total)
  return { tp, fp, tn, fn, precision, recall, f1, accuracy }
}

export function evaluateUnitExtraction(dataset) {
  let tp = 0, fp = 0, tn = 0, fn = 0
  let totalExpectedClaims = 0
  let totalExtractedClaimsOnPositives = 0
  let exactClaimCountMatches = 0
  let underExtractedPositives = 0
  let overExtractedPositives = 0

  const byCategoryMap = new Map()
  const failureModes = {}
  const failures = []
  const perCase = []

  for (const c of dataset.cases) {
    const extracted = extractDecisionClaims(c.body)
    const predicted = extracted.length > 0
    const expected = Boolean(c.expected_decision)

    let outcome
    if (expected && predicted) { tp++; outcome = 'TP' }
    else if (!expected && predicted) { fp++; outcome = 'FP' }
    else if (!expected && !predicted) { tn++; outcome = 'TN' }
    else { fn++; outcome = 'FN' }

    if (expected) {
      totalExpectedClaims += c.expected_claim_count
      totalExtractedClaimsOnPositives += extracted.length
      if (extracted.length === c.expected_claim_count) exactClaimCountMatches++
      else if (extracted.length < c.expected_claim_count) underExtractedPositives++
      else overExtractedPositives++
    }

    const catStats = byCategoryMap.get(c.category) ?? { tp: 0, fp: 0, tn: 0, fn: 0, total: 0 }
    catStats.total++
    catStats[outcome.toLowerCase()]++
    byCategoryMap.set(c.category, catStats)

    const failureMode = classifyFailureMode(c, extracted.length)
    if (failureMode) {
      failureModes[failureMode] = (failureModes[failureMode] ?? 0) + 1
      failures.push({
        id: c.id,
        category: c.category,
        language: c.language,
        outcome,
        failure_mode: failureMode,
        expected_decision: expected,
        expected_claim_count: c.expected_claim_count,
        extracted_count: extracted.length,
        extracted_claims: extracted,
        notes: c.notes
      })
    }

    perCase.push({
      id: c.id,
      category: c.category,
      language: c.language,
      expected_decision: expected,
      expected_claim_count: c.expected_claim_count,
      predicted_decision: predicted,
      extracted_count: extracted.length,
      extracted_claims: extracted,
      outcome,
      failure_mode: failureMode
    })
  }

  const byCategory = {}
  for (const [cat, s] of byCategoryMap) {
    byCategory[cat] = {
      total: s.total,
      ...metricsFromConfusion(s.tp, s.fp, s.tn, s.fn)
    }
  }

  const positiveCases = tp + fn
  return {
    evaluator: 'extractDecisionClaims',
    total_cases: dataset.cases.length,
    positive_cases: positiveCases,
    negative_cases: tn + fp,
    ...metricsFromConfusion(tp, fp, tn, fn),
    claim_count_metrics: {
      total_expected_claims: totalExpectedClaims,
      total_extracted_claims_on_positives: totalExtractedClaimsOnPositives,
      exact_count_matches: exactClaimCountMatches,
      under_extracted_positives: underExtractedPositives,
      over_extracted_positives: overExtractedPositives
    },
    by_category: byCategory,
    failure_modes: failureModes,
    failures,
    per_case: perCase
  }
}

function makeCodexLine(type, payload, timestamp) {
  return JSON.stringify({ timestamp, type, payload })
}

function writeCodexSessionFile(filePath, { sessionId, cwd, workspaceRoots, parentSessionId, turns, terminal = true, corruptTail = false, baseIso }) {
  const baseMs = Date.parse(baseIso)
  const metaPayload = { id: sessionId, cwd }
  if (workspaceRoots !== undefined) metaPayload.runtime_workspace_roots = workspaceRoots
  if (parentSessionId !== undefined) metaPayload.parent_session_id = parentSessionId
  const lines = [
    makeCodexLine('session_meta', metaPayload, new Date(baseMs).toISOString())
  ]
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]
    const ts = new Date(baseMs + (i + 1) * 1000).toISOString()
    const itemType = turn.role === 'user' ? 'UserMessage' : 'AgentMessage'
    lines.push(makeCodexLine('event_msg', {
      type: 'item_completed',
      item: {
        type: itemType,
        id: turn.id ?? `${sessionId}-msg-${i}`,
        content: [{ type: turn.role === 'user' ? 'text' : 'Text', text: turn.text }]
      }
    }, ts))
  }
  if (terminal) {
    lines.push(makeCodexLine('event_msg', { type: 'task_complete' }, new Date(baseMs + (turns.length + 1) * 1000).toISOString()))
  }
  if (corruptTail) {
    lines.push('{"timestamp":"2026-12-15T05:00:00.000Z","type":"event_msg","payload":')
  }
  writeFileSync(filePath, lines.join('\n') + '\n')
}

function buildFunnel(records) {
  const total = records.length
  const stages = []
  let entered = total
  for (let i = 0; i < E2E_STAGES.length; i++) {
    const stage = E2E_STAGES[i]
    const droppedRecords = records.filter(r => r.dropped_at_stage === stage.key)
    const dropped = droppedRecords.length
    const retained = entered - dropped
    const dropReasons = {}
    for (const r of droppedRecords) {
      const reason = r.drop_reason ?? 'UNKNOWN'
      dropReasons[reason] = (dropReasons[reason] ?? 0) + 1
    }
    stages.push({
      stage: stage.key,
      label: stage.label,
      entered,
      retained,
      dropped,
      retention_rate: entered === 0 ? 1 : round4(retained / entered),
      drop_reasons: dropReasons,
      dropped_ids: droppedRecords.map(r => r.id)
    })
    entered = retained
  }
  return {
    total_entered: total,
    final_retained: entered,
    total_dropped: total - entered,
    end_to_end_retention_rate: total === 0 ? 1 : round4(entered / total),
    stages
  }
}

export async function evaluateE2EPipeline(dataset) {
  const dir = mkdtempSync(join(tmpdir(), 'moonmem-decision-e2e-'))
  const oldHome = process.env.MOONSHOT_MEMORY_HOME
  const oldBinding = process.env.MOONSHOT_MEMORY_BINDING
  const home = process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  delete process.env.MOONSHOT_MEMORY_BINDING

  let claudeClient
  try {
    const repoPrimary = join(dir, 'repo-primary')
    const repoForeign = join(dir, 'repo-foreign')
    const logsDir = join(dir, 'logs')
    mkdirSync(repoPrimary, { recursive: true })
    mkdirSync(repoForeign, { recursive: true })
    mkdirSync(logsDir, { recursive: true })

    const binding = bind(repoPrimary)
    const manifest = join(dir, 'scope.json')
    writeFileSync(manifest, JSON.stringify([{ source: 'codex', root: logsDir }]))
    const plan = enableSync(binding, manifest)
    enableSync(binding, manifest, plan.digest)

    const positiveUnitCases = dataset.cases.filter(c => c.expected_decision)
    const boundaryCases = dataset.e2e_boundary_cases ?? []
    const negativeControlIds = new Set(['DEC-10', 'DEC-20', 'DEC-25', 'DEC-29'])
    const negativeControls = dataset.cases.filter(c => !c.expected_decision && negativeControlIds.has(c.id))

    const scenarios = [
      ...positiveUnitCases.map(c => ({
        id: c.id,
        group: 'clean_path',
        scenario_type: 'happy_path',
        body: c.body,
        e2e_query: c.e2e_query,
        expected_claim_count: c.expected_claim_count,
        approve: true
      })),
      ...boundaryCases.map(c => ({
        id: c.id,
        group: 'boundary',
        scenario_type: c.scenario_type,
        expected_drop_stage: c.expected_drop_stage,
        body: c.body,
        e2e_query: c.e2e_query,
        expected_claim_count: 1,
        approve: c.scenario_type !== 'unapproved_pending'
      }))
    ]

    const allWithControls = [
      ...scenarios,
      ...negativeControls.map(c => ({
        id: c.id,
        group: 'negative_control',
        scenario_type: 'negative_control',
        body: c.body,
        e2e_query: normalizeText(c.body).split(' ').slice(0, 3).join(' '),
        expected_claim_count: 0,
        approve: true
      }))
    ]

    const baseTimeMs = Date.parse('2026-12-15T04:00:00.000Z')
    const scenarioMeta = new Map()

    for (let i = 0; i < allWithControls.length; i++) {
      const sc = allWithControls[i]
      const sessionId = `eval-${sc.id.toLowerCase()}`
      const taskId = `E2E-${sc.id}`
      const filePath = resolve(logsDir, `${sessionId}.jsonl`)
      const fileKey = inputDigest('batch file', ['codex', filePath])
      const sessionKey = localKey(binding.project_id, 'codex', sessionId)
      const baseIso = new Date(baseTimeMs + i * 60_000).toISOString()

      let evId
      let assistantText = `작업 ${taskId} 확인을 마쳤습니다.`
      let cwd = repoPrimary
      let workspaceRoots = [repoPrimary]
      let parentSessionId
      let terminal = true
      let corruptTail = false

      if (sc.scenario_type === 'happy_path' || sc.scenario_type === 'negative_control' ||
          sc.scenario_type === 'subagent_turn' || sc.scenario_type === 'unapproved_pending' ||
          sc.scenario_type === 'cross_lang_query_gap') {
        evId = check(binding, taskId, [], [process.execPath, '-e', 'process.exit(0)'], undefined, `check-${sc.id}`).evidence_id
        assistantText = `근거 ${evId}. 변경: ${taskId} 검증을 완료했습니다.`
        if (sc.scenario_type === 'subagent_turn') parentSessionId = 'eval-main-parent-session'
      } else if (sc.scenario_type === 'incomplete_turn') {
        evId = check(binding, taskId, [], [process.execPath, '-e', 'process.exit(0)'], undefined, `check-${sc.id}`).evidence_id
        assistantText = `근거 ${evId}. 진행 중입니다.`
        terminal = false
      } else if (sc.scenario_type === 'invalid_jsonl') {
        evId = check(binding, taskId, [], [process.execPath, '-e', 'process.exit(0)'], undefined, `check-${sc.id}`).evidence_id
        assistantText = `근거 ${evId}. 진행 완료.`
        corruptTail = true
      } else if (sc.scenario_type === 'foreign_cwd') {
        cwd = repoForeign
        workspaceRoots = [repoForeign]
      } else if (sc.scenario_type === 'ambiguous_workspace_roots') {
        cwd = repoPrimary
        // Several roots are attributed by cwd. It is ambiguous only when cwd is in none of them.
        workspaceRoots = [repoForeign, logsDir]
      } else if (sc.scenario_type === 'missing_task') {
        assistantText = '확인했습니다. 내용을 기록해 두겠습니다.'
      } else if (sc.scenario_type === 'ambiguous_task') {
        const evA = check(binding, `${taskId}-A`, [], [process.execPath, '-e', 'process.exit(0)'], undefined, `check-${sc.id}-A`).evidence_id
        const evB = check(binding, `${taskId}-B`, [], [process.execPath, '-e', 'process.exit(0)'], undefined, `check-${sc.id}-B`).evidence_id
        assistantText = `근거 ${evA} 및 ${evB} 기준으로 두 작업을 동시에 검토했습니다.`
      }

      writeCodexSessionFile(filePath, {
        sessionId,
        cwd,
        workspaceRoots,
        parentSessionId,
        terminal,
        corruptTail,
        baseIso,
        turns: [
          { role: 'user', id: `${sessionId}-u0`, text: sc.body },
          { role: 'assistant', id: `${sessionId}-a0`, text: assistantText }
        ]
      })

      scenarioMeta.set(sc.id, {
        ...sc,
        sessionId,
        taskId,
        filePath,
        fileKey,
        sessionKey,
        evId
      })
    }

    // Run real moonmem sync (collection + project attribution + boundary task attribution + derivation/proposal discovery)
    const syncResult = await runSync(binding, {}, 'manual')
    const persistedSyncState = loadSyncState(binding)
    const pendingList = withProject(binding, p => pendingReviews(p).items)

    const proposalsByTask = new Map()
    for (const item of pendingList) {
      if (item.category !== 'decision') continue
      const list = proposalsByTask.get(item.task_id) ?? []
      list.push(item)
      proposalsByTask.set(item.task_id, list)
    }

    const heldBySession = new Map()
    for (const h of syncResult.boundaries?.held ?? []) {
      const list = heldBySession.get(h.session_key) ?? []
      list.push(h)
      heldBySession.set(h.session_key, list)
    }

    // Approve proposals for all scenarios with approve === true
    const approvedWikisByScenario = new Map()
    for (const meta of scenarioMeta.values()) {
      const taskProposals = proposalsByTask.get(meta.taskId) ?? []
      if (!meta.approve || taskProposals.length === 0) {
        approvedWikisByScenario.set(meta.id, [])
        continue
      }
      const wikiIds = []
      withProject(binding, p => {
        for (const prop of taskProposals) {
          const rev = review(p, prop.proposal_id)
          const res = approve(p, prop.proposal_id, rev.digest)
          wikiIds.push(res.wiki_id)
        }
      })
      approvedWikisByScenario.set(meta.id, wikiIds)
    }

    // Cross-host retrieval: connect a real MCP stdio client representing a different host ('claude')
    // to query decisions originally captured from 'codex' sessions.
    const cliEntry = resolve(__dirname, '..', 'dist', 'cli', 'main.js')
    claudeClient = new Client({ name: 'eval-claude-host', version: '1.0.0' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliEntry, 'serve'],
      cwd: repoPrimary,
      stderr: 'ignore',
      env: {
        ...process.env,
        MOONSHOT_MEMORY_HOME: home,
        MOONSHOT_MEMORY_BINDING: binding.binding_id
      }
    })
    await claudeClient.connect(transport)

    const callMcp = async (name, args) => {
      const res = await claudeClient.callTool({ name, arguments: args })
      const body = JSON.parse(res.content[0].text)
      if (res.isError) throw new Error(`MCP ${name} failed: ${JSON.stringify(body)}`)
      return body
    }

    const positiveResults = []
    const negativeControlResults = []

    for (const meta of scenarioMeta.values()) {
      const fileRecord = persistedSyncState?.files?.[meta.fileKey]
      const sessionCheckpoint = checkpoint(binding, meta.sessionKey)
      const sessionHeld = heldBySession.get(meta.sessionKey) ?? []
      const taskProposals = proposalsByTask.get(meta.taskId) ?? []
      const approvedWikiIds = approvedWikisByScenario.get(meta.id) ?? []

      if (meta.group === 'negative_control') {
        const recallRes = await callMcp('memory_recall', { query: meta.e2e_query, task_id: meta.taskId })
        negativeControlResults.push({
          id: meta.id,
          proposals_generated: taskProposals.length,
          approved_wikis: approvedWikiIds.length,
          cross_host_wiki_hits: recallRes.wiki.length,
          leaked: taskProposals.length > 0 || recallRes.wiki.length > 0
        })
        continue
      }

      // Trace stage-by-stage progression for each positive E2E scenario
      let droppedAtStage = null
      let dropReason = null
      let extractedClaims = []
      let recalledWikiIds = []
      let readVerified = false

      const PROJECT_REJECTION_REASONS = new Set([
        'PROJECT_MISMATCH',
        'PROJECT_UNKNOWN',
        'MULTI_WORKSPACE_ROOTS',
        'PROJECT_CONFLICT',
        'CWD_DELETED_UNKNOWN',
        'CWD_DELETED_IN_BINDING_HISTORY',
        'CWD_SIBLING_WORKTREE_APPROVED',
        'CWD_SIBLING_WORKTREE_UNAPPROVED'
      ])
      const isProjectRejection = (fileRecord?.status === 'held' || fileRecord?.status === 'excluded') &&
        PROJECT_REJECTION_REASONS.has(fileRecord.reason)

      // Stage 2: Session collection
      if (!fileRecord || (!isProjectRejection && fileRecord.status !== 'synced')) {
        droppedAtStage = 'session_collection'
        dropReason = fileRecord?.reason ?? 'NOT_COLLECTED'
      }

      // Stage 3: Project attribution
      if (!droppedAtStage) {
        if (isProjectRejection || !sessionCheckpoint || sessionCheckpoint.count === 0) {
          droppedAtStage = 'project_attribution'
          dropReason = isProjectRejection ? fileRecord.reason : 'SESSION_NOT_STORED'
        }
      }

      // Stage 4: Task attribution
      if (!droppedAtStage) {
        const confirmedBoundary = sessionCheckpoint.boundaries?.some(
          b => b.status === 'confirmed' && b.task_id === meta.taskId
        )
        if (!confirmedBoundary) {
          droppedAtStage = 'task_attribution'
          dropReason = sessionHeld[0]?.reason ?? 'NO_TASK_BOUNDARY'
        }
      }

      // Stage 5: Decision extraction (evaluated on the user decision statement)
      if (!droppedAtStage) {
        const storedSession = showSession(binding, meta.sessionKey)
        const userEvent = storedSession.events.find(e => e.role === 'user' || e.role === 'subagent')
        const rawClaims = extractDecisionClaims(meta.body)
        const storedClaims = userEvent?.masking === 'clear' && userEvent.body
          ? extractDecisionClaims(userEvent.body)
          : rawClaims
        extractedClaims = storedClaims
        if (extractedClaims.length === 0) {
          droppedAtStage = 'decision_extraction'
          dropReason = 'EXTRACTOR_MISS'
        }
      }

      // Stage 6: Candidate generation
      if (!droppedAtStage) {
        if (taskProposals.length === 0) {
          const storedSession = showSession(binding, meta.sessionKey)
          const firstEvent = storedSession.events.find(e => e.role === 'user' || e.role === 'subagent')
          droppedAtStage = 'candidate_generation'
          dropReason = firstEvent?.role === 'subagent' || firstEvent?.parent_session_key
            ? 'SUBAGENT_EXCLUDED'
            : firstEvent && firstEvent.masking !== 'clear'
              ? `USER_TURN_${firstEvent.masking.toUpperCase()}`
              : 'NO_PROPOSAL_GENERATED'
        }
      }

      // Stage 7: User approval
      if (!droppedAtStage) {
        if (approvedWikiIds.length === 0) {
          // Verify unapproved proposal stays hidden from cross-host recall
          const hiddenRecall = await callMcp('memory_recall', { query: meta.e2e_query, limit: 6 })
          const leakedPending = hiddenRecall.wiki.some(w => taskProposals.some(tp => tp.proposal_id === w.id))
          droppedAtStage = 'user_approval'
          dropReason = leakedPending ? 'UNAPPROVED_LEAKED_ERROR' : 'UNAPPROVED_PENDING'
        }
      }

      // Stage 8: Cross-host retrieval (claude host querying codex-originated approved wiki)
      if (!droppedAtStage) {
        const recallRes = await callMcp('memory_recall', { query: meta.e2e_query, limit: 6 })
        const approvedSet = new Set(approvedWikiIds)
        recalledWikiIds = recallRes.wiki.map(w => w.id).filter(id => approvedSet.has(id))
        if (recalledWikiIds.length === 0) {
          droppedAtStage = 'cross_host_retrieval'
          dropReason = 'RECALL_QUERY_MISS'
        } else {
          const readRes = await callMcp('memory_read', { ids: recalledWikiIds.slice(0, 5) })
          readVerified = readRes.records.length === Math.min(recalledWikiIds.length, 5)
          if (!readVerified) {
            droppedAtStage = 'cross_host_retrieval'
            dropReason = 'READ_VERIFICATION_FAILED'
          }
        }
      }

      const lastPassedStage = droppedAtStage
        ? (STAGE_INDEX.get(droppedAtStage) > 0 ? E2E_STAGES[STAGE_INDEX.get(droppedAtStage) - 1].key : null)
        : E2E_STAGES[E2E_STAGES.length - 1].key

      positiveResults.push({
        id: meta.id,
        group: meta.group,
        scenario_type: meta.scenario_type,
        expected_drop_stage: meta.expected_drop_stage ?? null,
        dropped_at_stage: droppedAtStage,
        drop_reason: dropReason,
        last_passed_stage: lastPassedStage,
        extracted_count: extractedClaims.length,
        proposals_generated: taskProposals.length,
        approved_wikis: approvedWikiIds.length,
        recalled_wikis: recalledWikiIds.length,
        read_verified: readVerified
      })
    }

    const cleanPathResults = positiveResults.filter(r => r.group === 'clean_path')
    const boundaryResults = positiveResults.filter(r => r.group === 'boundary')

    return {
      source_host: 'codex',
      query_host: 'claude',
      sync_status: syncResult.status,
      overall: buildFunnel(positiveResults),
      clean_path: buildFunnel(cleanPathResults),
      boundary_scenarios: buildFunnel(boundaryResults),
      negative_controls: {
        total: negativeControlResults.length,
        leaked_count: negativeControlResults.filter(r => r.leaked).length,
        per_case: negativeControlResults
      },
      per_scenario: positiveResults
    }
  } finally {
    if (claudeClient) {
      try { await claudeClient.close() } catch {}
    }
    if (oldHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = oldHome
    if (oldBinding === undefined) delete process.env.MOONSHOT_MEMORY_BINDING
    else process.env.MOONSHOT_MEMORY_BINDING = oldBinding
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function runDecisionEvaluation(options = {}) {
  const datasetPath = options.datasetPath ?? DEFAULT_DATASET_PATH
  const devProbePath = options.devProbePath ?? DEFAULT_DEV_PROBE_PATH
  const dataset = loadDataset(datasetPath)
  const overlap = checkDevProbeOverlap(dataset, devProbePath)
  const unit = evaluateUnitExtraction(dataset)
  const e2e = await evaluateE2EPipeline(dataset)

  return {
    schema_version: 1,
    dataset_path: datasetPath,
    overlap_check: overlap,
    unit_extraction: unit,
    e2e_pipeline: e2e
  }
}

export function formatReport(report) {
  const lines = []
  const u = report.unit_extraction
  const e = report.e2e_pipeline
  const o = report.overlap_check

  lines.push('=== Moonmem Decision Evaluation Report ===')
  lines.push(`Overlap vs dev-probe-12-cases: ${o.overlap_count} overlaps (checked ${o.evaluated_items} items; contract_file=${o.contract_file_checked})`)
  lines.push('')
  lines.push('[1] Unit Evaluation: extractDecisionClaims')
  lines.push(`  Cases: ${u.total_cases} (pos=${u.positive_cases}, neg=${u.negative_cases})`)
  lines.push(`  Confusion: TP=${u.tp}, FP=${u.fp}, TN=${u.tn}, FN=${u.fn}`)
  lines.push(`  Metrics: Precision=${u.precision}, Recall=${u.recall}, F1=${u.f1}, Accuracy=${u.accuracy}`)
  lines.push(`  Claims on positives: extracted=${u.claim_count_metrics.total_extracted_claims_on_positives}/${u.claim_count_metrics.total_expected_claims} (exact=${u.claim_count_metrics.exact_count_matches}/${u.positive_cases})`)
  lines.push(`  Failure modes: ${JSON.stringify(u.failure_modes)}`)
  lines.push('')
  lines.push(`[2] Synthetic E2E Pipeline Evaluation (${e.source_host} -> ${e.query_host})`)
  lines.push(`  Overall (${e.overall.total_entered} scenarios -> ${e.overall.final_retained} retained, rate=${e.overall.end_to_end_retention_rate}):`)
  for (const s of e.overall.stages) {
    lines.push(`    - ${s.label} (${s.stage}): entered=${s.entered}, retained=${s.retained}, dropped=${s.dropped} ${s.dropped ? JSON.stringify(s.drop_reasons) : ''}`)
  }
  lines.push(`  Clean-path (${e.clean_path.total_entered} positive cases -> ${e.clean_path.final_retained} retained, rate=${e.clean_path.end_to_end_retention_rate})`)
  lines.push(`  Boundary scenarios (${e.boundary_scenarios.total_entered} cases -> ${e.boundary_scenarios.final_retained} retained, dropped=${e.boundary_scenarios.total_dropped})`)
  lines.push(`  Negative controls: ${e.negative_controls.leaked_count}/${e.negative_controls.total} leaked`)
  return lines.join('\n')
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  const asJson = process.argv.includes('--json')
  const report = await runDecisionEvaluation()
  console.log(asJson ? JSON.stringify(report, null, 2) : formatReport(report))
}
