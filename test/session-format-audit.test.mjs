import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  BASELINE_REFERENCE,
  checkSanitizedFile,
  checkSanitizedText,
  runAudit
} from '../research/session-format-audit.mjs'
import {
  PRIVACY_SENTINELS,
  SYNTHETIC_UUIDS,
  attachEscapeJunction,
  buildFourHostAuditWorkspace
} from './fixtures/real-session-shapes.mjs'

const AUDIT_SCRIPT = resolve('research/session-format-audit.mjs')
const FINDINGS_PATH = resolve('research/session-format-findings.md')

const HOME_PATH_RE = /[A-Za-z]:(?:\\|\/)+Users(?:\\|\/)|\/Users\/|\/home\//i
const RAW_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i

function makeTempDir(t, prefix = 'moonmem-audit-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return dir
}

function matrixCount(matrix, host, source, baselineVerdict, observedCause, recommendedAction) {
  const row = matrix.find(
    r =>
      r.host === host &&
      r.source === source &&
      r.baseline_verdict === baselineVerdict &&
      r.observed_cause === observedCause &&
      r.recommended_action === recommendedAction
  )
  return row ? row.count : 0
}

function runAuditCli(args, expectedStatus = 0) {
  const cleanEnv = { ...process.env }
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith('AUDIT_')) delete cleanEnv[key]
  }
  const res = spawnSync(process.execPath, [AUDIT_SCRIPT, ...args], {
    encoding: 'utf8',
    env: cleanEnv,
    timeout: 30000
  })
  assert.equal(res.status, expectedStatus, `CLI exit mismatch:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`)
  return res
}

test('4-host 3-axis classification accuracy with authorized v2 AGY manifest and Wave 1B shapes', async t => {
  const dir = makeTempDir(t)
  const ws = buildFourHostAuditWorkspace(dir, { includeQwenSubagents: false })

  const report = await runAudit({
    codexDirs: [ws.codexDir],
    codexArchiveDirs: [ws.codexArchiveDir],
    claudeDirs: [ws.claudeDir],
    agyCliDirs: [ws.agyCliDir],
    agyAppDirs: [ws.agyAppDir],
    agyManifest: ws.agyV2Manifest,
    qwenDirs: [ws.qwenDir],
    bindingRoots: [ws.targetRoot],
    bindingsFile: ws.bindingsFile,
    moonmemHome: ws.moonmemHome
  })

  assert.equal(report.schema_version, 1)
  assert.equal(report.audit_mode, 'read_only_4stage')
  assert.equal(report.baseline_commit, '0fb15ae')
  assert.equal(report.sanitization_self_check.ok, true)
  assert.equal(report.sanitization_self_check.violation_count, 0)
  assert.deepEqual(report.baseline_reference, BASELINE_REFERENCE)

  // Binding context: 1 target root, 4 bindings, 2 active siblings (1 approved, 1 unapproved)
  assert.equal(report.binding_context.configured_roots_count, 1)
  assert.equal(report.binding_context.bindings_file_loaded, true)
  assert.equal(report.binding_context.bindings_loaded_count, 4)
  assert.equal(report.binding_context.sibling_worktrees_detected, 2)
  assert.equal(report.binding_context.approved_siblings_detected, 1)

  const m = report.classification_matrix

  // --- Codex assertions (12 files) ---
  const codex = report.hosts.codex
  assert.equal(codex.stage1_metadata.total_files, 12)
  assert.equal(codex.stage1_metadata.sources.codex_jsonl, 9)
  assert.equal(codex.stage1_metadata.sources.codex_zst, 1)
  assert.equal(codex.stage1_metadata.sources.codex_archive_jsonl, 1)
  assert.equal(codex.stage1_metadata.sources.codex_archive_zst, 1)
  assert.equal(codex.baseline_comparison.observed_synced, 2)
  assert.equal(codex.baseline_comparison.observed_held, 5)
  assert.equal(codex.baseline_comparison.observed_excluded, 3)
  assert.equal(codex.baseline_comparison.observed_partial, 2)
  assert.equal(codex.stage2_structural.sibling_worktree_breakdown.approved, 1)
  assert.equal(codex.stage2_structural.sibling_worktree_breakdown.unapproved, 1)
  assert.equal(codex.stage2_structural.deleted_cwd_binding_history.target_project, 1)
  assert.equal(codex.stage2_structural.deleted_cwd_binding_history.unknown, 2)
  assert.equal(codex.stage2_structural.files_with_multi_workspace_roots, 1)
  assert.equal(codex.stage2_structural.runtime_workspace_roots_distribution['2'], 1)
  assert.equal(codex.stage2_structural.task_complete_distribution.activity_after_last_task_complete, 1)
  assert.equal(codex.stage2_structural.task_complete_distribution.with_turn_aborted, 1)
  assert.equal(codex.stage2_structural.task_complete_distribution.without_task_complete, 1)
  assert.equal(codex.stage2_structural.row_types.UNKNOWN_VALUE, 1)
  assert.equal(codex.stage2_structural.payload_types.UNKNOWN_VALUE, 1)
  assert.ok(codex.stage2_structural.unknown_row_key_count >= 1)
  assert.ok(codex.stage2_structural.unknown_payload_key_count >= 1)

  assert.equal(matrixCount(m, 'codex', 'codex_jsonl', 'synced', 'OK_SYNCABLE', 'keep_synced'), 1)
  assert.equal(matrixCount(m, 'codex', 'codex_archive_zst', 'synced', 'OK_SYNCABLE', 'keep_synced'), 1)
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'held:PROJECT_UNKNOWN', 'CWD_DELETED_IN_BINDING_HISTORY', 'restore_candidate_needs_approval'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_zst', 'held:PROJECT_UNKNOWN', 'CWD_DELETED_UNKNOWN', 'hold_unrecoverable'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_archive_jsonl', 'held:PROJECT_UNKNOWN', 'CWD_DELETED_UNKNOWN', 'hold_unrecoverable'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'excluded:PROJECT_MISMATCH', 'CWD_SIBLING_WORKTREE_APPROVED', 'collect_after_approval'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'excluded:PROJECT_MISMATCH', 'CWD_SIBLING_WORKTREE_UNAPPROVED', 'collect_after_approval'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'excluded:PROJECT_MISMATCH', 'CWD_OTHER_PROJECT', 'silent_exclude_other_project'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'held:PROJECT_UNKNOWN', 'MULTI_WORKSPACE_ROOTS', 'parser_multi_root_review'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'held:PROJECT_UNKNOWN', 'META_MISSING', 'hold_unrecoverable'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'partial:INCOMPLETE_TURN', 'INCOMPLETE_TURN_TRAILING_ACTIVITY', 'wait_active_turn'),
    1
  )
  assert.equal(
    matrixCount(m, 'codex', 'codex_jsonl', 'partial:INCOMPLETE_TURN', 'INCOMPLETE_TURN_NO_TASK_COMPLETE', 'wait_active_turn'),
    1
  )

  // --- Claude Code assertions (9 files) ---
  const claude = report.hosts.claude
  assert.equal(claude.stage1_metadata.total_files, 9)
  assert.equal(claude.stage1_metadata.subagents_dirs_found, 1)
  assert.equal(claude.stage1_metadata.non_jsonl_breakdown.meta_json_total, 2)
  assert.equal(claude.stage1_metadata.non_jsonl_breakdown.meta_json_paired_with_jsonl, 1)
  assert.equal(claude.stage1_metadata.non_jsonl_breakdown.meta_json_orphan, 1)
  assert.equal(claude.stage1_metadata.non_jsonl_breakdown.jsonl_in_subagents_without_meta, 1)
  assert.equal(claude.stage1_metadata.non_jsonl_breakdown.other_json, 1)
  assert.equal(claude.stage1_metadata.non_jsonl_breakdown.other_extensions, 1)
  assert.equal(claude.stage1_metadata.meta_json_structure.files_inspected, 2)
  assert.equal(claude.stage1_metadata.meta_json_structure.files_with_termination_field, 1)
  assert.equal(claude.stage1_metadata.meta_json_structure.allowed_keys.finished, 1)
  assert.ok(claude.stage1_metadata.meta_json_structure.unknown_key_count >= 1)

  assert.equal(claude.baseline_comparison.observed_synced, 1)
  assert.equal(claude.baseline_comparison.observed_held, 5)
  assert.equal(claude.baseline_comparison.observed_incomplete, 3)

  const mainTerm = claude.stage2_structural.termination_analysis.main
  assert.equal(mainTerm.synced, 1)
  assert.equal(mainTerm.partial_incomplete_turn, 2)
  assert.equal(mainTerm.files_with_pending_bytes, 1)
  assert.equal(mainTerm.trailing_events_after_last_end_turn_types.system, 1)
  assert.equal(mainTerm.trailing_events_after_last_end_turn_types['last-prompt'], 1)
  assert.equal(mainTerm.trailing_events_after_last_end_turn_types.attachment, 1)
  assert.equal(mainTerm.trailing_events_after_last_end_turn_types['custom-title'], 1)
  assert.equal(mainTerm.trailing_events_after_last_end_turn_types.UNKNOWN_VALUE, 1)
  assert.equal(mainTerm.trailing_events_after_last_end_turn_subtypes.stop_hook_summary, 1)

  const subTerm = claude.stage2_structural.termination_analysis.subagents
  assert.equal(subTerm.partial_incomplete_turn, 1)
  assert.equal(subTerm.tool_use_pairing.all_matched, 1)
  assert.equal(subTerm.tool_use_pairing.total_unmatched_tool_uses, 0)
  assert.equal(subTerm.last_valid_assistant_stop_reason.tool_use, 1)
  assert.equal(subTerm.last_user_vs_assistant.tool_result_user_after_assistant, 1)

  assert.equal(matrixCount(m, 'claude', 'claude', 'synced', 'OK_SYNCABLE', 'keep_synced'), 1)
  assert.equal(
    matrixCount(m, 'claude', 'claude', 'partial:INCOMPLETE_TURN', 'INCOMPLETE_STOP_REASON_TOOL_USE_UNRESOLVED', 'wait_active_turn'),
    1
  )
  assert.equal(
    matrixCount(m, 'claude', 'claude', 'partial:INCOMPLETE_TURN', 'INCOMPLETE_PENDING_BYTES', 'wait_active_turn'),
    1
  )
  assert.equal(
    matrixCount(m, 'claude', 'claude', 'held:UNSUPPORTED_FORMAT', 'NON_JSONL_OTHER_JSON', 'review_unknown_format'),
    1
  )
  assert.equal(
    matrixCount(m, 'claude', 'claude', 'held:UNSUPPORTED_FORMAT', 'NON_JSONL_OTHER_EXT', 'review_unknown_format'),
    1
  )
  assert.equal(
    matrixCount(
      m,
      'claude',
      'claude_subagents',
      'partial:INCOMPLETE_TURN',
      'INCOMPLETE_STOP_REASON_TOOL_USE_RESOLVED_NO_FINAL_ASSISTANT',
      'wait_active_turn'
    ),
    1
  )
  assert.equal(
    matrixCount(m, 'claude', 'claude_subagents', 'held:UNSUPPORTED_FORMAT', 'SIDECAR_META_JSON_PAIRED', 'silent_exclude_sidecar'),
    1
  )
  assert.equal(
    matrixCount(m, 'claude', 'claude_subagents', 'held:UNSUPPORTED_FORMAT', 'SIDECAR_META_JSON_ORPHAN', 'review_unknown_format'),
    1
  )
  assert.equal(
    matrixCount(m, 'claude', 'claude_subagents', 'held:NO_PUBLIC_EVENTS', 'NO_PUBLIC_EVENTS', 'hold_unrecoverable'),
    1
  )

  // --- AGY assertions (authorized vs unauthorized 0-byte boundary) ---
  const agyCli = report.hosts.agy.agy_cli
  assert.equal(agyCli.compatibility_status, 'OBSERVED_AUTHORIZED_SAMPLE')
  assert.equal(agyCli.stage1_metadata.conversation_dirs_uuid, 4)
  assert.equal(agyCli.stage1_metadata.transcript_jsonl_files, 4)
  assert.equal(agyCli.stage1_metadata.other_files_in_root, 1)
  assert.equal(agyCli.stage2_structural.authorized_files_inspected, 3)
  assert.equal(agyCli.stage2_structural.unauthorized_files_skipped_zero_bytes, 1)
  // Exact byte match proves 0 bytes read from the unauthorized AGY conversation
  assert.equal(agyCli.stage2_structural.bytes_read_total, ws.expectedAuthorizedBytes.agy_cli)
  assert.equal(agyCli.stage2_structural.planner_with_tool_calls, 1)
  assert.equal(agyCli.stage2_structural.planner_without_tool_calls, 3)
  assert.equal(agyCli.stage2_structural.truncated_fields_by_type['PLANNER_RESPONSE:tool_calls'], 1)
  assert.equal(agyCli.stage2_structural.step_types.SYSTEM_MESSAGE, 1)
  assert.equal(agyCli.stage2_structural.step_types.GENERIC, 1)
  assert.equal(agyCli.stage2_structural.step_types.CHECKPOINT, 1)
  assert.equal(agyCli.stage2_structural.step_index_continuity.files_starting_at_zero, 3)
  assert.equal(agyCli.stage2_structural.step_index_continuity.files_contiguous_plus_one, 3)

  assert.equal(matrixCount(m, 'agy', 'agy_cli', 'synced', 'AGY_AUTHORIZED_PUBLIC_SYNCABLE', 'keep_synced'), 2)
  assert.equal(
    matrixCount(m, 'agy', 'agy_cli', 'held:AGY_INCOMPLETE_TURN', 'AGY_PENDING_BYTES', 'wait_active_turn'),
    1
  )
  assert.equal(
    matrixCount(m, 'agy', 'agy_cli', 'held:PROJECT_UNKNOWN', 'NOT_AUTHORIZED', 'collect_after_approval'),
    1
  )

  const agyApp = report.hosts.agy.agy_app
  assert.equal(agyApp.compatibility_status, 'OBSERVED_AUTHORIZED_SAMPLE')
  assert.equal(agyApp.stage1_metadata.transcript_jsonl_files, 2)
  assert.equal(agyApp.stage2_structural.authorized_files_inspected, 1)
  assert.equal(agyApp.stage2_structural.unauthorized_files_skipped_zero_bytes, 1)
  assert.equal(agyApp.stage2_structural.bytes_read_total, ws.expectedAuthorizedBytes.agy_app)
  assert.equal(matrixCount(m, 'agy', 'agy_app', 'synced', 'AGY_AUTHORIZED_PUBLIC_SYNCABLE', 'keep_synced'), 1)
  assert.equal(
    matrixCount(m, 'agy', 'agy_app', 'held:PROJECT_UNKNOWN', 'NOT_AUTHORIZED', 'collect_after_approval'),
    1
  )

  // --- Qwen assertions (without subagents -> NOT_OBSERVED) ---
  const qwen = report.hosts.qwen
  assert.equal(qwen.subagents_status, 'NOT_OBSERVED')
  assert.equal(qwen.stage1_metadata.total_files, 3)
  assert.equal(qwen.baseline_comparison.observed_synced, 2)
  assert.equal(qwen.baseline_comparison.observed_held, 1)
  assert.equal(qwen.stage2_structural.message_roles.model, 3)
  assert.equal(qwen.stage2_structural.stop_reasons.missing, 3)
  assert.equal(qwen.stage2_structural.parts_stats.functionCall_parts, 1)
  assert.equal(qwen.stage2_structural.parts_stats.functionResponse_parts, 1)
  assert.equal(qwen.stage2_structural.provenance.real_user, 2)
  assert.equal(qwen.stage2_structural.provenance.summary, 1)
  assert.equal(qwen.stage2_structural.provenance.resume, 1)
  assert.equal(qwen.stage2_structural.provenance.UNKNOWN_VALUE, 2)
  assert.ok(qwen.stage2_structural.unknown_row_key_count >= 1)

  assert.equal(matrixCount(m, 'qwen', 'qwen', 'synced', 'OK_SYNCABLE', 'keep_synced'), 2)
  assert.equal(
    matrixCount(m, 'qwen', 'qwen', 'held:UNSUPPORTED_FORMAT', 'UNSUPPORTED_FORMAT', 'review_unknown_format'),
    1
  )
})

test('Qwen synthetic subagents report OBSERVED and classify synced vs PARENT_UNKNOWN', async t => {
  const dir = makeTempDir(t)
  const ws = buildFourHostAuditWorkspace(dir, { includeQwenSubagents: true })

  const report = await runAudit({
    qwenDirs: [ws.qwenDir],
    bindingRoots: [ws.targetRoot],
    bindingsFile: ws.bindingsFile,
    moonmemHome: ws.moonmemHome
  })

  const qwen = report.hosts.qwen
  assert.equal(qwen.subagents_status, 'OBSERVED')
  assert.equal(qwen.stage1_metadata.subagents_dirs_found, 1)
  assert.equal(qwen.stage2_structural.main_files, 2)
  assert.equal(qwen.stage2_structural.subagent_files, 2)

  const m = report.classification_matrix
  assert.equal(matrixCount(m, 'qwen', 'qwen_subagents', 'synced', 'OK_SYNCABLE', 'keep_synced'), 1)
  assert.equal(
    matrixCount(m, 'qwen', 'qwen_subagents', 'held:PARENT_UNKNOWN', 'PARENT_UNKNOWN', 'hold_unrecoverable'),
    1
  )
})

test('AGY unauthorized 0-byte boundary: no manifest and legacy verified_finals block all reads', async t => {
  const dir = makeTempDir(t)
  const ws = buildFourHostAuditWorkspace(dir)

  // Case A: No AGY manifest provided -> 0 bytes read, NOT_AUTHORIZED
  const noManifest = await runAudit({
    agyCliDirs: [ws.agyCliDir],
    agyAppDirs: [ws.agyAppDir],
    bindingRoots: [ws.targetRoot],
    bindingsFile: ws.bindingsFile,
    moonmemHome: ws.moonmemHome
  })

  for (const [source, expectedCount, blockCode] of [
    ['agy_cli', 4, 'AGY_CLI_NO_READ_ONLY_EXPORT'],
    ['agy_app', 2, 'AGY_APP_NO_READ_ONLY_EXPORT']
  ]) {
    const agy = noManifest.hosts.agy[source]
    assert.equal(agy.compatibility_status, 'NOT_AUTHORIZED')
    assert.equal(agy.approval_gate.blocked_reason, blockCode)
    assert.equal(agy.stage1_metadata.transcript_jsonl_files, expectedCount)
    assert.equal(agy.stage2_structural.bytes_read_total, 0)
    assert.equal(agy.stage2_structural.authorized_files_inspected, 0)
    assert.equal(agy.stage2_structural.unauthorized_files_skipped_zero_bytes, expectedCount)
    assert.equal(
      matrixCount(
        noManifest.classification_matrix,
        'agy',
        source,
        `blocked:${blockCode}`,
        'NOT_AUTHORIZED',
        'collect_after_approval'
      ),
      expectedCount
    )
  }

  // Case B: Legacy verified_finals (even empty array) -> AGY_REAPPROVAL_REQUIRED, 0 bytes read
  const legacy = await runAudit({
    agyCliDirs: [ws.agyCliDir],
    agyAppDirs: [ws.agyAppDir],
    agyManifest: ws.agyLegacyManifest,
    bindingRoots: [ws.targetRoot],
    bindingsFile: ws.bindingsFile,
    moonmemHome: ws.moonmemHome
  })

  for (const [source, expectedCount] of [
    ['agy_cli', 4],
    ['agy_app', 2]
  ]) {
    const agy = legacy.hosts.agy[source]
    assert.equal(agy.compatibility_status, 'NOT_AUTHORIZED')
    assert.equal(agy.approval_gate.legacy_verified_finals_blocked, true)
    assert.equal(agy.approval_gate.blocked_reason, 'AGY_REAPPROVAL_REQUIRED')
    assert.equal(agy.stage2_structural.bytes_read_total, 0)
    assert.equal(agy.stage2_structural.authorized_files_inspected, 0)
    assert.equal(agy.stage2_structural.unauthorized_files_skipped_zero_bytes, expectedCount)
    assert.equal(
      matrixCount(
        legacy.classification_matrix,
        'agy',
        source,
        'blocked:AGY_REAPPROVAL_REQUIRED',
        'NOT_AUTHORIZED',
        'collect_after_approval'
      ),
      expectedCount
    )
  }
})

test('Privacy and non-leakage invariants: zero raw bodies, unknown keys, paths, UUIDs, or parse errors in CLI JSON', t => {
  const dir = makeTempDir(t)
  const ws = buildFourHostAuditWorkspace(dir, { includeQwenSubagents: true })

  // Add a malformed JSONL file containing sentinel text to verify parse error masking
  const corruptSentinel = 'PUBLIC_FIXTURE_CORRUPT_LINE_SENTINEL_999'
  writeFileSync(
    join(ws.codexDir, '99-corrupt.jsonl'),
    `{"type":"session_meta","broken": ${corruptSentinel}\n`,
    'utf8'
  )

  const res = runAuditCli([
    '--codex-dir', ws.codexDir,
    '--codex-archive-dir', ws.codexArchiveDir,
    '--claude-dir', ws.claudeDir,
    '--agy-cli-dir', ws.agyCliDir,
    '--agy-app-dir', ws.agyAppDir,
    '--agy-manifest', ws.agyV2Manifest,
    '--qwen-dir', ws.qwenDir,
    '--binding-root', ws.targetRoot,
    '--bindings-file', ws.bindingsFile,
    '--moonmem-home', ws.moonmemHome,
    '--json'
  ])

  const rawJson = res.stdout
  const parsed = JSON.parse(rawJson)
  assert.equal(parsed.sanitization_self_check.ok, true)
  assert.equal(parsed.hosts.codex.stage2_structural.verdicts['held:INVALID_JSONL'], 1)
  assert.equal(parsed.hosts.codex.stage2_structural.observed_causes.PARSE_ERROR, 1)

  // Self-sanitizer must report 0 violations
  const sanitizeResult = checkSanitizedText(rawJson)
  assert.equal(sanitizeResult.ok, true, JSON.stringify(sanitizeResult))
  assert.equal(sanitizeResult.violation_count, 0)

  // Zero raw body sentinels
  for (const [label, sentinel] of Object.entries(PRIVACY_SENTINELS.rawBodies)) {
    assert.equal(rawJson.includes(sentinel), false, `Leaked raw body sentinel (${label})`)
  }
  assert.equal(rawJson.includes(corruptSentinel), false, 'Leaked corrupt JSONL sentinel')

  // Zero non-allowlisted JSON keys
  for (const [label, key] of Object.entries(PRIVACY_SENTINELS.unknownKeys)) {
    assert.equal(rawJson.includes(key), false, `Leaked unknown key (${label})`)
  }

  // Zero non-allowlisted enum values
  for (const [label, val] of Object.entries(PRIVACY_SENTINELS.unknownValues)) {
    assert.equal(rawJson.includes(val), false, `Leaked unknown enum value (${label})`)
  }

  // Zero synthetic secrets embedded in raw message bodies
  for (const [label, secret] of Object.entries(PRIVACY_SENTINELS.syntheticSecretsInBody)) {
    assert.equal(rawJson.includes(secret), false, `Leaked synthetic secret (${label})`)
  }

  // Zero synthetic UUIDs or any raw RFC UUID
  for (const [label, uuid] of Object.entries(SYNTHETIC_UUIDS)) {
    assert.equal(rawJson.toLowerCase().includes(uuid.toLowerCase()), false, `Leaked synthetic UUID (${label})`)
  }
  assert.equal(RAW_UUID_RE.test(rawJson), false, 'Leaked raw UUID pattern')

  // Zero absolute/home paths or temp dir leakage
  assert.equal(HOME_PATH_RE.test(rawJson), false, 'Leaked home path pattern')
  assert.equal(rawJson.includes(dir), false, 'Leaked temp workspace path')
  assert.equal(rawJson.includes(dir.replace(/\\/g, '/')), false, 'Leaked normalized temp workspace path')

  // Zero raw JS JSON.parse error phrases
  assert.doesNotMatch(rawJson, /Unexpected token|is not valid JSON|Expected property name|Unterminated string/i)
})

test('--check-sanitized CLI validator passes clean input and fails on every synthetic leak class', t => {
  const dir = makeTempDir(t)

  const cleanFile = join(dir, 'clean.md')
  writeFileSync(cleanFile, '# Clean Summary\n- synced: 13\n- status: NOT_AUTHORIZED\n', 'utf8')
  const okRes = runAuditCli(['--check-sanitized', cleanFile], 0)
  assert.equal(JSON.parse(okRes.stdout).ok, true)

  const winUserLeak = ['C:', 'Users', 'synthetic_person', 'sessions.jsonl'].join('\\')
  const unixHomeLeak = ['', 'home', 'synthetic_person', 'sessions.jsonl'].join('/')
  const macUserLeak = ['', 'Users', 'synthetic_person', 'sessions.jsonl'].join('/')

  const leakCases = [
    ['windows_user_path', `path=${winUserLeak}\n`, 'windows_user_path'],
    ['unix_home_path', `path=${unixHomeLeak}\n`, 'unix_user_path'],
    ['macos_user_path', `path=${macUserLeak}\n`, 'unix_user_path'],
    ['raw_uuid', `id=${SYNTHETIC_UUIDS.agyCliAuthorized}\n`, 'raw_uuid'],
    ['credential_token', `key=${PRIVACY_SENTINELS.syntheticSecretsInBody.token}\n`, 'credential_token'],
    ['raw_json_parse_error', 'SyntaxError: Unexpected token x in JSON\n', 'raw_json_parse_error']
  ]

  for (const [name, content, expectedRule] of leakCases) {
    const file = join(dir, `leak-${name}.txt`)
    writeFileSync(file, content, 'utf8')
    const failRes = runAuditCli(['--check-sanitized', file], 1)
    const report = JSON.parse(failRes.stdout)
    assert.equal(report.ok, false, `Expected failure for ${name}`)
    assert.ok(report.rule_counts[expectedRule] >= 1, `Expected rule ${expectedRule} for ${name}`)
  }
})

test('Symlink / junction root-escape blocking executes across all 4 hosts and root-level links', async t => {
  const dir = makeTempDir(t)
  const ws = buildFourHostAuditWorkspace(dir)
  const outsideRoot = join(dir, 'outside-secret')

  // Attach real Windows junctions (or POSIX dir symlinks) inside each host root
  attachEscapeJunction(outsideRoot, join(ws.codexDir, 'escape-codex'))
  attachEscapeJunction(outsideRoot, join(ws.claudeDir, 'escape-claude'))
  attachEscapeJunction(outsideRoot, join(ws.agyCliDir, 'brain', 'escape-agy'))
  attachEscapeJunction(outsideRoot, join(ws.qwenDir, 'escape-qwen'))

  const report = await runAudit({
    codexDirs: [ws.codexDir],
    claudeDirs: [ws.claudeDir],
    agyCliDirs: [ws.agyCliDir],
    agyManifest: ws.agyV2Manifest,
    qwenDirs: [ws.qwenDir],
    bindingRoots: [ws.targetRoot],
    bindingsFile: ws.bindingsFile,
    moonmemHome: ws.moonmemHome
  })

  assert.ok(report.hosts.codex.stage1_metadata.symlink_or_junction_blocked >= 1)
  assert.ok(report.hosts.codex.stage1_metadata.unsafe_entries >= 1)
  assert.equal(report.hosts.codex.stage2_structural.verdicts['held:UNSAFE_SOURCE'], 1)

  assert.ok(report.hosts.claude.stage1_metadata.symlink_or_junction_blocked >= 1)
  assert.ok(report.hosts.claude.stage1_metadata.unsafe_entries >= 1)
  assert.equal(report.hosts.claude.stage2_structural.verdicts['held:UNSAFE_SOURCE'], 1)

  assert.ok(report.hosts.agy.agy_cli.stage1_metadata.symlink_or_junction_blocked >= 1)
  assert.ok(report.hosts.agy.agy_cli.stage1_metadata.unsafe_entries >= 1)
  assert.equal(report.hosts.agy.agy_cli.stage2_structural.bytes_read_total, ws.expectedAuthorizedBytes.agy_cli)

  assert.ok(report.hosts.qwen.stage1_metadata.symlink_or_junction_blocked >= 1)
  assert.ok(report.hosts.qwen.stage1_metadata.unsafe_entries >= 1)
  assert.equal(report.hosts.qwen.stage2_structural.verdicts['held:UNSAFE_SOURCE'], 1)

  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes(PRIVACY_SENTINELS.rawBodies.outsideEscape), false)

  // Root-level junction passed directly as --codex-dir must be rejected with 0 files and 0 bytes read
  const rootJunction = attachEscapeJunction(outsideRoot, join(dir, 'root-level-junction'))
  const rootReport = await runAudit({ codexDirs: [rootJunction] })
  assert.equal(rootReport.hosts.codex.stage1_metadata.symlink_or_junction_blocked, 1)
  assert.equal(rootReport.hosts.codex.stage1_metadata.total_files, 0)
  assert.equal(rootReport.hosts.codex.stage2_structural.bytes_read_total, 0)
})

test('research/session-format-findings.md satisfies 4-host, baseline, status, and zero-PII contract', () => {
  const findings = readFileSync(FINDINGS_PATH, 'utf8')

  for (const required of ['Codex', 'Claude', 'AGY', 'Qwen', '238', '188', '118', '13', 'NOT_OBSERVED', 'NOT_AUTHORIZED']) {
    assert.ok(findings.includes(required), `Missing required token in findings report: ${required}`)
  }

  assert.equal(HOME_PATH_RE.test(findings), false, 'Findings report must not contain home paths')
  assert.equal(RAW_UUID_RE.test(findings), false, 'Findings report must not contain raw UUIDs')

  const check = checkSanitizedFile(FINDINGS_PATH)
  assert.equal(check.ok, true, JSON.stringify(check))
  assert.equal(check.violation_count, 0)

  const cliRes = runAuditCli(['--check-sanitized', FINDINGS_PATH], 0)
  assert.equal(JSON.parse(cliRes.stdout).ok, true)
})
