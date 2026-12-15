#!/usr/bin/env node
/**
 * Privacy-safe, read-only 4-host session format audit tool (Wave 1A).
 *
 * Enforces the 4-stage privacy & access boundary:
 *   Stage 1: File metadata inventory (0 bytes of file body read, symlink/junction escape blocked)
 *   Stage 2: Approved-scope structural inspection (read-only; unapproved AGY files: 0 bytes read)
 *   Stage 3: Local allowlist anonymization & aggregation (no raw text, paths, UUIDs, or parse errors)
 *   Stage 4: Self-sanitized output & standalone --check-sanitized validator
 *
 * Zero writes to host directories, Moonmem home, or workspace.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createZstdDecompress } from 'node:zlib'

const MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_DECODED_BYTES = 64 * 1024 * 1024
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_META_JSON_BYTES = 1024 * 1024

const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISO_UTC_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[+-]\d{2}:\d{2})$/
const INJECTED_HOST_CONTEXT_RE =
  /(?:^\s*# AGENTS\.md instructions|<environment_context>|<system-reminder>|<permissions instructions>|<local-command-caveat>|<command-name>|<developer_instructions>|<INSTRUCTIONS>)/i

export const BASELINE_REFERENCE = Object.freeze({
  codex_held: 238,
  claude_held: 188,
  claude_incomplete: 118,
  qwen_synced: 13
})

const ALLOWED_EXTENSIONS = new Set([
  '.jsonl',
  '.jsonl.zst',
  '.meta.json',
  '.json',
  '.txt',
  '.log',
  '.md',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.wal',
  '.shm',
  '.tmp',
  '.lock',
  '.bak',
  '.zst',
  '.gz',
  '(no_ext)'
])

const CODEX_ROW_KEYS = new Set([
  'timestamp', 'type', 'payload', 'task_id', 'project_id', 'id', 'session_id'
])
const CODEX_ROW_TYPES = new Set([
  'session_meta', 'turn_context', 'event_msg', 'response_item',
  'compacted', 'ghost_snapshot', 'state', 'metadata'
])
const CODEX_PAYLOAD_KEYS = new Set([
  'id', 'session_id', 'cwd', 'runtime_workspace_roots', 'source', 'parent_session_id',
  'type', 'message', 'item', 'content', 'role', 'call_id', 'name', 'status', 'task_id',
  'originator', 'cli_version', 'model_provider', 'git', 'timestamp', 'turn_id',
  'last_agent_message', 'info', 'summary', 'encrypted_content', 'arguments', 'output',
  'input', 'action', 'phase', 'reason', 'model', 'approval_policy', 'sandbox_policy',
  'effort', 'collaboration_mode', 'personality', 'instructions', 'base_instructions'
])
const CODEX_PAYLOAD_TYPES = new Set([
  'task_started', 'task_complete', 'turn_aborted', 'user_message', 'agent_message',
  'agent_reasoning', 'token_count', 'item_completed', 'message', 'reasoning',
  'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output',
  'web_search_call', 'local_shell_call', 'local_shell_call_output', 'context_compacted',
  'entered_review_mode', 'exited_review_mode', 'thread_rolled_back'
])
const CODEX_ITEM_TYPES = new Set([
  'UserMessage', 'AgentMessage', 'message', 'reasoning',
  'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'
])

const CLAUDE_ROW_KEYS = new Set([
  'type', 'uuid', 'parentUuid', 'sessionId', 'parentSessionId', 'agentId', 'subagentId',
  'isSidechain', 'isMeta', 'isApiErrorMessage', 'isCompactSummary', 'isResume', 'isQuote',
  'provenance', 'cwd', 'timestamp', 'message', 'summary', 'task_id', 'project_id', 'version',
  'gitBranch', 'userType', 'slug', 'requestId', 'toolUseResult', 'subtype', 'system', 'level',
  'leafUuid', 'logicalParentUuid', 'operation', 'costUSD', 'durationMs', 'stopReason',
  'hookCount', 'hookInfos', 'hookErrors', 'preventedContinuation', 'hasOutput',
  'compactMetadata', 'sourceToolAssistantUUID', 'sourceToolUseID', 'permissionMode',
  'entrypoint', 'data', 'content', 'toolUseID', 'parentToolUseID', 'isVisibleInTranscriptOnly',
  'snapshot', 'messageId', 'isSnapshotUpdate', 'customTitle', 'agentName', 'lastPrompt',
  'prNumber', 'prUrl', 'prRepository', 'queueOperation', 'teamName', 'agentColor'
])
const CLAUDE_ROW_TYPES = new Set([
  'user', 'assistant', 'summary', 'tool_result', 'system', 'progress',
  'file-history-snapshot', 'queue-operation', 'custom-title', 'agent-name',
  'last-prompt', 'pr-link', 'permission-mode', 'attachment', 'result', 'init', 'metadata'
])
const CLAUDE_SUBTYPES = new Set([
  'turn_duration', 'stop_hook_summary', 'compact_boundary', 'microcompact_boundary',
  'api_error', 'local_command', 'informational', 'bridge_status', 'init', 'hook_progress',
  'bash_progress', 'mcp_progress', 'agent_progress', 'waiting_for_task'
])
const CLAUDE_STOP_REASONS = new Set([
  'end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'pause_turn',
  'refusal', 'model_context_window_exceeded'
])
const CLAUDE_CONTENT_TYPES = new Set([
  'text', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result',
  'image', 'document', 'server_tool_use', 'web_search_tool_result'
])
const CLAUDE_META_KEYS = new Set([
  'agentType', 'agentId', 'description', 'sessionId', 'parentSessionId', 'parentUuid',
  'status', 'state', 'completed', 'done', 'finished', 'endedAt', 'completedAt',
  'finishedAt', 'createdAt', 'updatedAt', 'timestamp', 'model', 'version', 'cwd',
  'slug', 'name', 'type', 'stopReason', 'terminationReason', 'exitCode', 'error',
  'result', 'summary', 'usage', 'costUSD', 'durationMs', 'turnCount', 'toolUseCount',
  'worktreePath', 'teamName', 'color'
])
const CLAUDE_META_TERMINATION_KEYS = new Set([
  'status', 'state', 'completed', 'done', 'finished', 'endedAt', 'completedAt',
  'finishedAt', 'stopReason', 'terminationReason', 'exitCode'
])

const QWEN_ROW_KEYS = new Set([
  'type', 'uuid', 'parentUuid', 'sessionId', 'parentSessionId', 'agentId', 'subagentId',
  'isSidechain', 'isMeta', 'isApiErrorMessage', 'isCompactSummary', 'isResume', 'isQuote',
  'provenance', 'cwd', 'timestamp', 'message', 'summary', 'task_id', 'project_id',
  'version', 'gitBranch', 'subtype', 'systemPayload', 'toolCallResult', 'usageMetadata',
  'model', 'thoughts', 'tokens', 'id', 'role', 'parts', 'content'
])
const QWEN_ROW_TYPES = new Set([
  'user', 'assistant', 'summary', 'tool_result', 'system', 'progress', 'metadata', 'checkpoint'
])
const QWEN_PROVENANCE = new Set([
  'real_user', 'summary', 'resume', 'history', 'quote', 'tool_result', 'subagent', 'system'
])
const QWEN_STOP_REASONS = new Set([
  'end_turn', 'STOP', 'MAX_TOKENS', 'SAFETY', 'RECITATION', 'OTHER',
  'tool_use', 'max_tokens', 'stop_sequence'
])

const MESSAGE_ROLES = new Set(['user', 'assistant', 'model', 'system'])

const AGY_ROW_KEYS = new Set([
  'step_index', 'source', 'type', 'status', 'created_at', 'content',
  'model', 'input_tokens', 'cache_read_tokens', 'output_tokens',
  'thinking', 'tool_calls', 'error', 'truncated_fields'
])
const AGY_STEP_TYPES = new Set([
  'USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT'
])
const AGY_SOURCES = new Set(['USER_EXPLICIT', 'MODEL', 'SYSTEM'])
const AGY_STATUSES = new Set(['DONE', 'ERROR', 'RUNNING'])
const AGY_TRUNCATED_FIELDS = new Set([
  'content', 'thinking', 'tool_calls', 'error', 'output', 'arguments'
])

const AGY_PRODUCTS = {
  agy_cli: 'antigravity-cli',
  agy_app: 'antigravity'
}
const AGY_NO_EXPORT_REASONS = {
  agy_cli: 'AGY_CLI_NO_READ_ONLY_EXPORT',
  agy_app: 'AGY_APP_NO_READ_ONLY_EXPORT'
}

const SANITIZE_RULES = [
  {
    name: 'windows_user_path',
    re: /[A-Za-z]:(?:\\|\/)+Users(?:\\|\/)/i
  },
  {
    name: 'unix_user_path',
    re: /(?<![A-Za-z0-9._:-])\/(?:Users|home)\/[^\s"'`<>|)\]]+/
  },
  {
    name: 'windows_abs_path',
    re: /(?<![A-Za-z0-9_])[A-Za-z]:(?:\\|\/)[^\s"'`<>|)\]]+/
  },
  {
    name: 'unix_system_abs_path',
    re: /(?<![A-Za-z0-9._:-])\/(?:tmp|var|opt|etc|mnt|Volumes|private)\/[^\s"'`<>|)\]]+/
  },
  {
    name: 'raw_uuid',
    re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
  },
  {
    name: 'credential_token',
    re: /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{4,}/
  },
  {
    name: 'jwt_token',
    re: /\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}\b/
  },
  {
    name: 'bearer_token',
    re: /\bBearer\s+[^\s"']+/i
  },
  {
    name: 'private_key_header',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
  },
  {
    name: 'email_address',
    re: /[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}/i
  },
  {
    name: 'kr_phone_number',
    re: /(?<![0-9a-fA-F])(?:\+82[- .]?)?0?1[016789][- .]?\d{3,4}[- .]?\d{4}(?![0-9a-fA-F])/
  },
  {
    name: 'kr_rrn',
    re: /(?<![0-9a-fA-F])\d{6}[- ]?[1-8]\d{6}(?![0-9a-fA-F])/
  },
  {
    name: 'raw_json_parse_error',
    re: /Unexpected token\b|is not valid JSON|Expected property name|Unterminated string in JSON/i
  }
]

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

function inc(map, key, by = 1) {
  map[key] = (map[key] ?? 0) + by
}

function allowValue(value, allowSet, missingLabel = 'missing') {
  if (value === undefined) return missingLabel
  if (value === null) return 'null'
  if (typeof value !== 'string') return 'NON_STRING'
  if (value.length === 0) return 'empty'
  return allowSet.has(value) ? value : 'UNKNOWN_VALUE'
}

function countAllowedKeys(obj, allowSet, keyCounts, unknownBucket) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
  for (const key of Object.keys(obj)) {
    if (allowSet.has(key)) inc(keyCounts, key)
    else unknownBucket.count++
  }
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function asText(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asObjectArray(value) {
  return Array.isArray(value) ? value.map(asObject) : []
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function normPath(p) {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(a, b) {
  return relative(a, b) === ''
}

function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

function isInsideOrEqual(root, candidate) {
  return samePath(root, candidate) || isInside(root, candidate)
}

function sizeBucket(bytes) {
  if (bytes === 0) return '0B'
  if (bytes <= 1024) return '1B-1KB'
  if (bytes <= 10 * 1024) return '1KB-10KB'
  if (bytes <= 100 * 1024) return '10KB-100KB'
  if (bytes <= 1024 * 1024) return '100KB-1MB'
  if (bytes <= 10 * 1024 * 1024) return '1MB-10MB'
  if (bytes <= 64 * 1024 * 1024) return '10MB-64MB'
  return '>64MB'
}

function classifyExtension(filePath) {
  const lower = basename(filePath).toLowerCase()
  if (lower.endsWith('.jsonl.zst')) return '.jsonl.zst'
  if (lower.endsWith('.meta.json')) return '.meta.json'
  const ext = extname(lower)
  if (!ext) return '(no_ext)'
  return ALLOWED_EXTENSIONS.has(ext) ? ext : 'other_extension'
}

function trailingDistanceBucket(n) {
  if (n === 0) return '0'
  if (n === 1) return '1'
  if (n <= 3) return '2-3'
  if (n <= 10) return '4-10'
  return '11+'
}

function sortedRecord(obj) {
  const out = {}
  for (const key of Object.keys(obj).sort()) {
    out[key] = obj[key]
  }
  return out
}

class AuditFault extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// Sanitization Self-Validator (--check-sanitized)
// ---------------------------------------------------------------------------

export function checkSanitizedText(text) {
  const lines = String(text).split(/\r?\n/)
  const violations = []
  const ruleCounts = {}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const rule of SANITIZE_RULES) {
      if (rule.re.test(line)) {
        violations.push({ line: i + 1, rule: rule.name })
        inc(ruleCounts, rule.name)
      }
    }
  }
  return {
    ok: violations.length === 0,
    violation_count: violations.length,
    rule_counts: sortedRecord(ruleCounts),
    violations: violations.slice(0, 100)
  }
}

export function checkSanitizedFile(filePath) {
  const content = filePath === '-'
    ? readFileSync(0, 'utf8')
    : readFileSync(resolve(filePath), 'utf8')
  return checkSanitizedText(content)
}

// ---------------------------------------------------------------------------
// Stage 1: Safe Boundary-Enforced Filesystem Walking
// ---------------------------------------------------------------------------

function checkPathInsideBoundary(canonicalRoot, candidatePath, moonmemStore) {
  let st
  try {
    st = lstatSync(candidatePath, { bigint: true })
  } catch {
    return { ok: false, reason: 'SOURCE_READ_FAILED', unavailable: true }
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: 'UNSAFE_SOURCE', symlinkBlocked: true, stat: st }
  }
  let real
  try {
    real = realpathSync.native(candidatePath)
  } catch {
    return { ok: false, reason: 'UNSAFE_SOURCE', symlinkBlocked: true, stat: st }
  }
  if (relative(candidatePath, real) !== '' || !isInsideOrEqual(canonicalRoot, real)) {
    return { ok: false, reason: 'UNSAFE_SOURCE', symlinkBlocked: true, stat: st }
  }
  if (moonmemStore && isInsideOrEqual(moonmemStore, real)) {
    return { ok: false, reason: 'UNSAFE_SOURCE', insideStore: true, stat: st }
  }
  return { ok: true, stat: st, real }
}

function safeWalkRoot(rootInput, moonmemStore) {
  const resolvedRoot = resolve(rootInput)
  const result = {
    exists: false,
    root_unsafe: false,
    symlink_or_junction_blocked: 0,
    unsafe_entries: 0,
    read_errors: 0,
    directories_visited: 0,
    subagents_dirs_found: 0,
    files: []
  }

  let rootStat
  try {
    rootStat = lstatSync(resolvedRoot, { bigint: true })
  } catch {
    return result
  }
  result.exists = true

  if (rootStat.isSymbolicLink()) {
    result.root_unsafe = true
    result.symlink_or_junction_blocked++
    result.unsafe_entries++
    return result
  }

  let canonicalRoot
  try {
    canonicalRoot = realpathSync.native(resolvedRoot)
  } catch {
    result.root_unsafe = true
    result.unsafe_entries++
    return result
  }

  if (relative(resolvedRoot, canonicalRoot) !== '') {
    result.root_unsafe = true
    result.symlink_or_junction_blocked++
    result.unsafe_entries++
    return result
  }

  if (moonmemStore && isInsideOrEqual(moonmemStore, canonicalRoot)) {
    result.root_unsafe = true
    result.unsafe_entries++
    return result
  }

  const visited = new Set()

  function visit(currentPath) {
    const key = normPath(currentPath)
    if (visited.has(key)) return
    visited.add(key)

    const check = checkPathInsideBoundary(canonicalRoot, currentPath, moonmemStore)
    if (!check.ok) {
      if (check.symlinkBlocked) result.symlink_or_junction_blocked++
      if (check.unavailable) result.read_errors++
      else result.unsafe_entries++
      result.files.push({
        path: currentPath,
        bytes: 0,
        extension: classifyExtension(currentPath),
        unsafeReason: check.reason,
        symlinkBlocked: Boolean(check.symlinkBlocked),
        unavailable: Boolean(check.unavailable)
      })
      return
    }

    const st = check.stat
    if (st.isDirectory()) {
      result.directories_visited++
      if (basename(currentPath).toLowerCase() === 'subagents') {
        result.subagents_dirs_found++
      }
      let names
      try {
        names = readdirSync(currentPath).sort()
      } catch {
        result.read_errors++
        return
      }
      for (const name of names) {
        visit(join(currentPath, name))
      }
      return
    }

    if (!st.isFile() || st.nlink !== 1n) {
      result.unsafe_entries++
      result.files.push({
        path: currentPath,
        bytes: st.isFile() ? Number(st.size) : 0,
        extension: classifyExtension(currentPath),
        unsafeReason: 'UNSAFE_SOURCE',
        symlinkBlocked: false,
        unavailable: false
      })
      return
    }

    result.files.push({
      path: currentPath,
      bytes: Number(st.size),
      extension: classifyExtension(currentPath),
      unsafeReason: null,
      symlinkBlocked: false,
      unavailable: false
    })
  }

  visit(canonicalRoot)
  return result
}

// ---------------------------------------------------------------------------
// Binding & Git Worktree Context (Read-Only)
// ---------------------------------------------------------------------------

function readJsonSafe(filePath, maxBytes = MAX_MANIFEST_BYTES) {
  try {
    const resolved = resolve(filePath)
    const st = lstatSync(resolved, { bigint: true })
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n || st.size > BigInt(maxBytes)) {
      return { ok: false, errorCode: 'UNSAFE_SOURCE' }
    }
    const real = realpathSync.native(resolved)
    if (relative(resolved, real) !== '') {
      return { ok: false, errorCode: 'UNSAFE_SOURCE' }
    }
    const raw = readFileSync(resolved, 'utf8')
    try {
      return { ok: true, data: JSON.parse(raw), resolved }
    } catch {
      return { ok: false, errorCode: 'PARSE_ERROR' }
    }
  } catch {
    return { ok: false, errorCode: 'READ_FAILED' }
  }
}

function listGitWorktreesReadOnly(repoRoot) {
  try {
    const res = spawnSync(
      'git',
      ['--no-optional-locks', '-C', repoRoot, 'worktree', 'list', '--porcelain', '-z'],
      {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)))
      }
    )
    if (res.status !== 0 || !res.stdout) return []
    return res.stdout
      .split('\0')
      .filter(line => line.startsWith('worktree '))
      .map(line => line.slice(9))
      .filter(Boolean)
  } catch {
    return []
  }
}

function isBindingSyncActiveReadOnly(moonmemHome, binding) {
  if (!moonmemHome || !binding?.project_id || !binding?.binding_id) return false
  const projDir = join(moonmemHome, 'projects', binding.project_id)
  const ownPath = join(projDir, `sync-${binding.binding_id}.json`)
  const legacyPath = join(projDir, 'collection', 'sync-state.json')

  for (const candidate of [ownPath, legacyPath]) {
    if (!existsSync(candidate)) continue
    const loaded = readJsonSafe(candidate, 8 * 1024 * 1024)
    if (!loaded.ok || !loaded.data || typeof loaded.data !== 'object') continue
    if (
      loaded.data.schema_version === 1 &&
      loaded.data.project_id === binding.project_id &&
      loaded.data.binding_id === binding.binding_id &&
      loaded.data.status === 'active'
    ) {
      return true
    }
  }
  return false
}

function loadBindingContext(options) {
  let moonmemStore = null
  if (options.moonmemHome) {
    const resolvedHome = resolve(options.moonmemHome)
    if (existsSync(resolvedHome)) {
      try {
        const st = lstatSync(resolvedHome)
        if (!st.isSymbolicLink() && st.isDirectory()) {
          moonmemStore = realpathSync.native(resolvedHome)
        }
      } catch {
        moonmemStore = null
      }
    }
  }

  let allBindings = []
  let bindingsFileLoaded = false
  const bindingsPath = options.bindingsFile
    ? resolve(options.bindingsFile)
    : moonmemStore
      ? join(moonmemStore, 'bindings.json')
      : null

  if (bindingsPath && existsSync(bindingsPath)) {
    const loaded = readJsonSafe(bindingsPath, 4 * 1024 * 1024)
    if (loaded.ok && Array.isArray(loaded.data)) {
      allBindings = loaded.data.filter(
        b => b && typeof b === 'object' && typeof b.root === 'string' && typeof b.project_id === 'string' && typeof b.binding_id === 'string'
      )
      bindingsFileLoaded = true
    }
  }

  const targetRoots = []
  const targetRootNorms = new Set()
  const targetBindings = []
  const targetProjectIds = new Set()
  const targetGitFamilies = new Set()

  for (const rawRoot of options.bindingRoots) {
    const resolved = resolve(rawRoot)
    let canonical = resolved
    try {
      canonical = realpathSync.native(resolved)
    } catch {
      canonical = resolved
    }
    const norm = normPath(canonical)
    if (!targetRootNorms.has(norm)) {
      targetRootNorms.add(norm)
      targetRoots.push(canonical)
    }
    const matched = allBindings.find(b => normPath(b.root) === norm)
    if (matched) {
      targetBindings.push(matched)
      targetProjectIds.add(matched.project_id)
      if (matched.git?.family) targetGitFamilies.add(matched.git.family)
    }
  }

  // Build sibling worktree sets (active approved vs active unapproved) and historical binding sets.
  const activeSiblingNorms = new Set()
  const approvedSiblingNorms = new Set()
  const historicalTargetNorms = new Set()
  const historicalOtherNorms = new Set()
  const otherProjectNorms = new Set()

  for (const root of targetRoots) {
    for (const wt of listGitWorktreesReadOnly(root)) {
      let wtCanonical = wt
      try {
        wtCanonical = realpathSync.native(wt)
      } catch {
        wtCanonical = resolve(wt)
      }
      const wtNorm = normPath(wtCanonical)
      if (!targetRootNorms.has(wtNorm)) {
        activeSiblingNorms.add(wtNorm)
      }
    }
  }

  for (const b of allBindings) {
    const bNorm = normPath(b.root)
    const isTargetProject = targetProjectIds.has(b.project_id) ||
      (b.git?.family && targetGitFamilies.has(b.git.family))

    if (isTargetProject) {
      historicalTargetNorms.add(bNorm)
      if (!targetRootNorms.has(bNorm)) {
        // Check if sibling worktree exists on disk
        if (existsSync(b.root)) {
          activeSiblingNorms.add(bNorm)
          if (isBindingSyncActiveReadOnly(moonmemStore, b)) {
            approvedSiblingNorms.add(bNorm)
          }
        }
      }
      if (Array.isArray(b.relay)) {
        for (const link of b.relay) {
          if (link && typeof link.worktreePath === 'string' && link.worktreePath) {
            const linkNorm = normPath(link.worktreePath)
            historicalTargetNorms.add(linkNorm)
            if (!targetRootNorms.has(linkNorm) && existsSync(link.worktreePath)) {
              activeSiblingNorms.add(linkNorm)
            }
          }
        }
      }
    } else {
      historicalOtherNorms.add(bNorm)
      otherProjectNorms.add(bNorm)
      if (Array.isArray(b.relay)) {
        for (const link of b.relay) {
          if (link && typeof link.worktreePath === 'string' && link.worktreePath) {
            const linkNorm = normPath(link.worktreePath)
            historicalOtherNorms.add(linkNorm)
            otherProjectNorms.add(linkNorm)
          }
        }
      }
    }
  }

  // Also check if any git-discovered sibling has an active binding in bindings.json
  for (const b of allBindings) {
    const bNorm = normPath(b.root)
    if (activeSiblingNorms.has(bNorm) && isBindingSyncActiveReadOnly(moonmemStore, b)) {
      approvedSiblingNorms.add(bNorm)
    }
  }

  const primaryBinding = targetBindings[0] ?? (targetRoots[0]
    ? {
        binding_id: null,
        project_id: null,
        root: targetRoots[0],
        synthetic: true
      }
    : null)

  return {
    moonmemStore,
    bindingsFileLoaded,
    bindingsLoadedCount: allBindings.length,
    targetRoots,
    targetRootNorms,
    targetBindings,
    primaryBinding,
    activeSiblingNorms,
    approvedSiblingNorms,
    historicalTargetNorms,
    historicalOtherNorms,
    otherProjectNorms
  }
}

/**
 * Mirrors 0fb15ae checkRoot(binding, cwd) AND classifies the objective observed cause.
 */
function inspectCwd(cwd, bindingCtx) {
  if (typeof cwd !== 'string' || cwd.length === 0 || !isAbsolute(cwd)) {
    return {
      ok: false,
      baselineError: 'PROJECT_UNKNOWN',
      cause: 'CWD_MISSING',
      inBindingHistoryTarget: false,
      inBindingHistoryOther: false,
      siblingApproved: false
    }
  }

  let canonical = null
  try {
    canonical = realpathSync.native(cwd)
  } catch {
    canonical = null
  }

  if (canonical === null) {
    const n = normPath(cwd)
    const inTarget = bindingCtx.historicalTargetNorms.has(n)
    const inOther = bindingCtx.historicalOtherNorms.has(n)
    return {
      ok: false,
      baselineError: 'PROJECT_UNKNOWN',
      cause: (inTarget || inOther) ? 'CWD_DELETED_IN_BINDING_HISTORY' : 'CWD_DELETED_UNKNOWN',
      inBindingHistoryTarget: inTarget,
      inBindingHistoryOther: inOther,
      siblingApproved: false
    }
  }

  // Directory exists on disk.
  if (bindingCtx.targetRoots.length === 0) {
    return {
      ok: true,
      baselineError: null,
      cause: 'NO_BINDING_ROOT_CONFIGURED',
      inBindingHistoryTarget: false,
      inBindingHistoryOther: false,
      siblingApproved: false
    }
  }

  const canonicalNorm = normPath(canonical)
  if (bindingCtx.targetRootNorms.has(canonicalNorm)) {
    return {
      ok: true,
      baselineError: null,
      cause: 'CWD_MATCHED',
      inBindingHistoryTarget: true,
      inBindingHistoryOther: false,
      siblingApproved: false
    }
  }

  // Exists on disk, does not match target binding root => 0fb15ae PROJECT_MISMATCH
  if (bindingCtx.activeSiblingNorms.has(canonicalNorm)) {
    const approved = bindingCtx.approvedSiblingNorms.has(canonicalNorm)
    return {
      ok: false,
      baselineError: 'PROJECT_MISMATCH',
      cause: approved ? 'CWD_SIBLING_WORKTREE_APPROVED' : 'CWD_SIBLING_WORKTREE_UNAPPROVED',
      inBindingHistoryTarget: true,
      inBindingHistoryOther: false,
      siblingApproved: approved
    }
  }

  return {
    ok: false,
    baselineError: 'PROJECT_MISMATCH',
    cause: 'CWD_OTHER_PROJECT',
    inBindingHistoryTarget: false,
    inBindingHistoryOther: bindingCtx.otherProjectNorms.has(canonicalNorm),
    siblingApproved: false
  }
}

// ---------------------------------------------------------------------------
// Streaming JSONL / JSONL.ZST Reader (Read-Only, Safe, Memory-Bounded)
// ---------------------------------------------------------------------------

async function streamJsonlFile(filePath, compressed, onLine) {
  let handle
  let readBytes = 0
  let decodedBytes = 0
  let pendingBytes = 0
  let lineCount = 0
  let parseErrors = 0
  let fatalCode = null

  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW)
    )
    const st = await handle.stat({ bigint: true })
    if (!st.isFile() || st.nlink !== 1n) {
      return { ok: false, errorCode: 'UNSAFE_SOURCE', readBytes: 0, decodedBytes: 0, pendingBytes: 0, lineCount: 0, parseErrors: 0 }
    }
    if (compressed) readBytes = Number(st.size)

    const input = handle.createReadStream({ autoClose: false })
    let pending = Buffer.alloc(0)
    const decoder = new TextDecoder('utf8', { fatal: true })

    const consume = async (stream) => {
      for await (const rawChunk of stream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        if (!compressed) readBytes += chunk.length
        decodedBytes += chunk.length
        if (decodedBytes > MAX_DECODED_BYTES) {
          throw new AuditFault('SOURCE_TOO_LARGE')
        }
        const data = pending.length ? Buffer.concat([pending, chunk]) : chunk
        let start = 0
        let end
        while ((end = data.indexOf(10, start)) >= 0) {
          if (end - start > MAX_LINE_BYTES) {
            throw new AuditFault('LINE_TOO_LARGE')
          }
          let lineText
          try {
            lineText = decoder.decode(data.subarray(start, end))
          } catch {
            throw new AuditFault('INVALID_JSONL')
          }
          start = end + 1
          if (!lineText.trim()) continue
          lineCount++
          let parsed
          try {
            parsed = JSON.parse(lineText)
          } catch {
            parseErrors++
            if (!fatalCode) fatalCode = 'INVALID_JSONL'
            onLine(null, lineCount, 'INVALID_JSONL')
            continue
          }
          onLine(parsed, lineCount, null)
        }
        pending = data.subarray(start)
        if (pending.length > MAX_LINE_BYTES) {
          throw new AuditFault('LINE_TOO_LARGE')
        }
      }
    }

    if (compressed) {
      await pipeline(input, createZstdDecompress(), consume)
    } else {
      await pipeline(input, consume)
    }
    pendingBytes = pending.length
    return {
      ok: fatalCode === null,
      errorCode: fatalCode,
      readBytes,
      decodedBytes,
      pendingBytes,
      lineCount,
      parseErrors
    }
  } catch (err) {
    if (err instanceof AuditFault) {
      return { ok: false, errorCode: err.code, readBytes, decodedBytes, pendingBytes, lineCount, parseErrors }
    }
    return {
      ok: false,
      errorCode: compressed ? 'ZSTD_READ_FAILED' : 'SOURCE_READ_FAILED',
      readBytes,
      decodedBytes,
      pendingBytes,
      lineCount,
      parseErrors
    }
  } finally {
    await handle?.close()
  }
}

// ---------------------------------------------------------------------------
// 3-Axis Classification Matrix Helper
// ---------------------------------------------------------------------------

function createMatrixCollector() {
  const counts = new Map()
  return {
    record(host, source, baselineVerdict, observedCause, recommendedAction) {
      const key = `${host}\0${source}\0${baselineVerdict}\0${observedCause}\0${recommendedAction}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    },
    toArray() {
      return [...counts.entries()]
        .map(([k, count]) => {
          const [host, source, baseline_verdict, observed_cause, recommended_action] = k.split('\0')
          return { host, source, baseline_verdict, observed_cause, recommended_action, count }
        })
        .sort((a, b) =>
          a.host.localeCompare(b.host) ||
          a.source.localeCompare(b.source) ||
          a.baseline_verdict.localeCompare(b.baseline_verdict) ||
          a.observed_cause.localeCompare(b.observed_cause) ||
          a.recommended_action.localeCompare(b.recommended_action)
        )
    }
  }
}

// ---------------------------------------------------------------------------
// Codex Baseline & Structural Analyzer
// ---------------------------------------------------------------------------

function codexReplyBody(body) {
  if (!body.trimStart().startsWith('<send_user_message_question_reply>')) return body
  const envelope = /^\s*<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>\s*$/.exec(body)
  if (!envelope) return undefined
  try {
    const replies = asObjectArray(JSON.parse(envelope[1]))
    if (replies.length && replies.every(r => asText(r.questionItemId) && asText(r.question) && asText(r.answer))) {
      return replies.map(r => r.answer).join('\n')
    }
  } catch {
    return undefined
  }
  return undefined
}

function codexActionForCause(verdict, cause) {
  if (verdict === 'synced') return 'keep_synced'
  switch (cause) {
    case 'CWD_DELETED_IN_BINDING_HISTORY':
      return 'restore_candidate_needs_approval'
    case 'CWD_SIBLING_WORKTREE_APPROVED':
    case 'CWD_SIBLING_WORKTREE_UNAPPROVED':
      return 'collect_after_approval'
    case 'CWD_OTHER_PROJECT':
      return 'silent_exclude_other_project'
    case 'MULTI_WORKSPACE_ROOTS':
      return 'parser_multi_root_review'
    case 'INCOMPLETE_TURN_NO_TASK_COMPLETE':
    case 'INCOMPLETE_TURN_PENDING_BYTES':
    case 'INCOMPLETE_TURN_TRAILING_ACTIVITY':
      return 'wait_active_turn'
    case 'META_MISSING':
    case 'CWD_MISSING':
    case 'CWD_DELETED_UNKNOWN':
    case 'NO_PUBLIC_EVENTS':
    case 'EMPTY_SOURCE':
    case 'SOURCE_TOO_LARGE':
    case 'UNSAFE_SOURCE':
    case 'PARSE_ERROR':
      return 'hold_unrecoverable'
    case 'UNSUPPORTED_FORMAT':
      return 'review_unknown_format'
    default:
      return 'hold_unrecoverable'
  }
}

async function analyzeCodexFile(fileEntry, isArchiveRoot, bindingCtx) {
  const pathLower = fileEntry.path.toLowerCase()
  const archived = isArchiveRoot || pathLower.split(/[\\/]/).includes('archived_sessions')
  const compressed = /\.jsonl\.zst$/i.test(fileEntry.path)
  const source = (archived ? 'codex_archive_' : 'codex_') + (compressed ? 'zst' : 'jsonl')

  if (fileEntry.unsafeReason) {
    return {
      source,
      compressed,
      archived,
      baselineVerdict: `held:${fileEntry.unsafeReason}`,
      observedCause: fileEntry.unsafeReason === 'UNSAFE_SOURCE' ? 'UNSAFE_SOURCE' : 'LEGACY_OR_OTHER',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      structural: null
    }
  }
  if (!/\.jsonl(\.zst)?$/i.test(fileEntry.path)) {
    return {
      source,
      compressed,
      archived,
      baselineVerdict: 'held:UNSUPPORTED_FORMAT',
      observedCause: 'UNSUPPORTED_FORMAT',
      recommendedAction: 'review_unknown_format',
      readBytes: 0,
      structural: null
    }
  }
  if (fileEntry.bytes === 0) {
    return {
      source,
      compressed,
      archived,
      baselineVerdict: 'held:EMPTY_SOURCE',
      observedCause: 'EMPTY_SOURCE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      structural: null
    }
  }
  if (!compressed && fileEntry.bytes > MAX_DECODED_BYTES) {
    return {
      source,
      compressed,
      archived,
      baselineVerdict: 'held:SOURCE_TOO_LARGE',
      observedCause: 'SOURCE_TOO_LARGE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      structural: null
    }
  }

  // Exact 0fb15ae Codex parser state
  let baselineError = null
  let baselineCause = null
  let metaSeen = false
  let sessionId = null
  let parentId = null
  let isChild = false
  let finished = false
  let order = 0
  let turn = 0
  const messages = []
  let toolEventsCount = 0
  const seenEventDigests = new Map()

  // Structural observer state (never aborts on attribution failure)
  const structural = {
    rowKeys: {},
    unknownRowKeys: { count: 0 },
    rowTypes: {},
    payloadKeys: {},
    unknownPayloadKeys: { count: 0 },
    payloadTypes: {},
    itemTypes: {},
    hasSessionMeta: false,
    sessionMetaCount: 0,
    turnContextCount: 0,
    taskStartedCount: 0,
    taskCompleteCount: 0,
    turnAbortedCount: 0,
    hasActivityAfterLastTaskComplete: false,
    runtimeWorkspaceRootsBucket: 'absent',
    hasMultiWorkspaceRoots: false,
    cwdChecks: [],
    pendingBytes: 0,
    lines: 0
  }

  let sawTaskComplete = false
  let activityAfterTaskComplete = false

  function failBaseline(code, cause) {
    if (!baselineError) {
      baselineError = code
      baselineCause = cause
    }
  }

  const streamResult = await streamJsonlFile(fileEntry.path, compressed, (raw, _lineNum, parseErr) => {
    if (parseErr) {
      failBaseline('INVALID_JSONL', 'PARSE_ERROR')
      return
    }
    const row = asObject(raw)
    countAllowedKeys(row, CODEX_ROW_KEYS, structural.rowKeys, structural.unknownRowKeys)
    inc(structural.rowTypes, allowValue(row.type, CODEX_ROW_TYPES))

    if (typeof row.type !== 'string') {
      failBaseline('INVALID_ROW', 'PARSE_ERROR')
      return
    }
    if (row.project_id !== undefined && bindingCtx.primaryBinding?.project_id &&
        row.project_id !== bindingCtx.primaryBinding.project_id) {
      failBaseline('PROJECT_MISMATCH', 'CWD_OTHER_PROJECT')
    }

    const p = asObject(row.payload)
    if (row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload)) {
      countAllowedKeys(p, CODEX_PAYLOAD_KEYS, structural.payloadKeys, structural.unknownPayloadKeys)
      if (p.type !== undefined) {
        inc(structural.payloadTypes, allowValue(p.type, CODEX_PAYLOAD_TYPES))
      }
    }

    order++

    if (row.type === 'session_meta' || row.type === 'turn_context') {
      if (row.type === 'session_meta') {
        structural.hasSessionMeta = true
        structural.sessionMetaCount++
      } else {
        structural.turnContextCount++
      }

      const cwdCheck = inspectCwd(p.cwd, bindingCtx)
      structural.cwdChecks.push(cwdCheck)

      if (p.runtime_workspace_roots !== undefined) {
        if (!Array.isArray(p.runtime_workspace_roots)) {
          structural.runtimeWorkspaceRootsBucket = 'non_array'
          structural.hasMultiWorkspaceRoots = true
        } else {
          const len = p.runtime_workspace_roots.length
          structural.runtimeWorkspaceRootsBucket = len >= 3 ? '3+' : String(len)
          if (len !== 1) structural.hasMultiWorkspaceRoots = true
        }
      }

      if (!baselineError) {
        if (!cwdCheck.ok && (bindingCtx.targetRoots.length > 0 || cwdCheck.baselineError === 'PROJECT_UNKNOWN')) {
          failBaseline(cwdCheck.baselineError, cwdCheck.cause)
        } else if (p.runtime_workspace_roots !== undefined) {
          if (!Array.isArray(p.runtime_workspace_roots) || p.runtime_workspace_roots.length !== 1) {
            failBaseline('PROJECT_UNKNOWN', 'MULTI_WORKSPACE_ROOTS')
          } else {
            const wsCheck = inspectCwd(p.runtime_workspace_roots[0], bindingCtx)
            if (!wsCheck.ok && (bindingCtx.targetRoots.length > 0 || wsCheck.baselineError === 'PROJECT_UNKNOWN')) {
              failBaseline(wsCheck.baselineError, wsCheck.cause)
            }
          }
        }
      }

      if (row.type === 'turn_context') {
        if (!metaSeen) failBaseline('PROJECT_UNKNOWN', 'META_MISSING')
        return
      }
      if (metaSeen) {
        failBaseline('MIXED_SESSION', 'LEGACY_OR_OTHER')
        return
      }
      const id = asText(p.id ?? p.session_id)
      if (!id || id.length > 512) {
        failBaseline('MISSING_ID', 'LEGACY_OR_OTHER')
      } else {
        sessionId = id
      }
      const sub = asObject(p.source).subagent
      parentId = asText(asObject(asObject(sub).thread_spawn).parent_thread_id) ?? asText(p.parent_session_id) ?? null
      isChild = Boolean(sub) || Boolean(parentId)
      metaSeen = true
      return
    }

    if (!metaSeen) {
      failBaseline('PROJECT_UNKNOWN', 'META_MISSING')
    }

    if (row.type === 'event_msg' && p.type === 'task_started') {
      structural.taskStartedCount++
      turn++
      finished = false
      if (sawTaskComplete) activityAfterTaskComplete = true
      return
    }
    if (row.type === 'event_msg' && p.type === 'task_complete') {
      structural.taskCompleteCount++
      finished = true
      sawTaskComplete = true
      activityAfterTaskComplete = false
      return
    }
    if (row.type === 'event_msg' && p.type === 'turn_aborted') {
      structural.turnAbortedCount++
      return
    }
    if (row.type === 'event_msg' && (p.type === 'user_message' || p.type === 'agent_message')) {
      finished = false
      if (sawTaskComplete) activityAfterTaskComplete = true
      messages.push({
        order,
        turn,
        rank: 2,
        role: p.type === 'user_message' ? 'user' : 'assistant',
        at: row.timestamp,
        body: asText(p.message) ?? '',
        id: asText(p.id)
      })
      return
    }

    const completed = row.type === 'event_msg' && p.type === 'item_completed'
    if (!completed && row.type !== 'response_item') return
    const item = completed ? asObject(p.item) : p
    if (item.type !== undefined) {
      inc(structural.itemTypes, allowValue(item.type, CODEX_ITEM_TYPES))
    }
    const role = completed
      ? (item.type === 'UserMessage' ? 'user' : item.type === 'AgentMessage' ? 'assistant' : undefined)
      : item.type === 'message' ? item.role : undefined

    if (role === 'user' || role === 'assistant') {
      finished = false
      if (sawTaskComplete) activityAfterTaskComplete = true
      const body = asObjectArray(item.content)
        .filter(c => ['text', 'Text', role === 'user' ? 'input_text' : 'output_text'].includes(String(c.type)))
        .map(c => asText(c.text))
        .filter(Boolean)
        .join('\n')
      messages.push({
        order,
        turn,
        rank: completed ? 3 : 1,
        role,
        at: row.timestamp,
        body,
        id: asText(item.id)
      })
      return
    }

    if (['function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output'].includes(String(item.type))) {
      finished = false
      if (sawTaskComplete) activityAfterTaskComplete = true
      const ts = asText(row.timestamp)
      if (!ts || !Number.isFinite(Date.parse(ts))) {
        failBaseline('MISSING_TIME', 'LEGACY_OR_OTHER')
      } else {
        const resultFlag = String(item.type).endsWith('_output')
        const call = asText(item.call_id)
        const eid = asText(item.id) ?? (call ? (resultFlag ? 'result:' : 'call:') + call : undefined)
        if (eid && sessionId) {
          const digest = sha256(JSON.stringify(['tool', ts, eid, item.name ?? '', item.status ?? '']))
          const prev = seenEventDigests.get(eid)
          if (prev && prev !== digest) failBaseline('EVENT_CONFLICT', 'LEGACY_OR_OTHER')
          else if (!prev) {
            seenEventDigests.set(eid, digest)
            toolEventsCount++
          }
        } else {
          toolEventsCount++
        }
      }
    }
  })

  structural.pendingBytes = streamResult.pendingBytes
  structural.lines = streamResult.lineCount
  structural.hasActivityAfterLastTaskComplete = activityAfterTaskComplete

  if (!streamResult.ok && streamResult.errorCode) {
    failBaseline(
      streamResult.errorCode,
      streamResult.errorCode === 'SOURCE_TOO_LARGE' ? 'SOURCE_TOO_LARGE' : 'PARSE_ERROR'
    )
  }

  // Finalize 0fb15ae Codex events
  let publicMessageCount = 0
  if (!baselineError) {
    const ranks = new Map()
    for (const m of messages) {
      let r = ranks.get(m.turn)
      if (!r) { r = { user: 0, assistant: 0 }; ranks.set(m.turn, r) }
      r[m.role] = Math.max(r[m.role], m.rank)
    }
    for (const m of messages) {
      if (m.rank !== ranks.get(m.turn)[m.role]) continue
      const body = m.role === 'user' ? codexReplyBody(m.body) : m.body
      if (body !== undefined) {
        if (!body) continue
        if (INJECTED_HOST_CONTEXT_RE.test(body)) continue
      }
      const ts = asText(m.at)
      if (!ts || !Number.isFinite(Date.parse(ts))) {
        failBaseline('MISSING_TIME', 'LEGACY_OR_OTHER')
        break
      }
      if (m.id && sessionId) {
        const digest = sha256(JSON.stringify(['msg', ts, m.role, m.id, body ?? 'protected']))
        const prev = seenEventDigests.get(m.id)
        if (prev && prev !== digest) {
          failBaseline('EVENT_CONFLICT', 'LEGACY_OR_OTHER')
          break
        }
        if (prev) continue
        seenEventDigests.set(m.id, digest)
      }
      publicMessageCount++
    }
  }

  let baselineVerdict
  let observedCause

  if (baselineError) {
    baselineVerdict = baselineError === 'PROJECT_MISMATCH'
      ? 'excluded:PROJECT_MISMATCH'
      : `held:${baselineError}`
    observedCause = baselineCause ?? 'LEGACY_OR_OTHER'
  } else if (!sessionId || (publicMessageCount + toolEventsCount) === 0) {
    baselineVerdict = 'held:NO_PUBLIC_EVENTS'
    observedCause = metaSeen ? 'NO_PUBLIC_EVENTS' : 'META_MISSING'
  } else if (isChild && !parentId) {
    baselineVerdict = 'held:PARENT_UNKNOWN'
    observedCause = 'LEGACY_OR_OTHER'
  } else if (!finished || streamResult.pendingBytes > 0) {
    baselineVerdict = 'partial:INCOMPLETE_TURN'
    if (streamResult.pendingBytes > 0) observedCause = 'INCOMPLETE_TURN_PENDING_BYTES'
    else if (sawTaskComplete && activityAfterTaskComplete) observedCause = 'INCOMPLETE_TURN_TRAILING_ACTIVITY'
    else observedCause = 'INCOMPLETE_TURN_NO_TASK_COMPLETE'
  } else if (bindingCtx.targetRoots.length === 0) {
    baselineVerdict = 'unattributed:NO_BINDING_ROOT'
    observedCause = 'NO_BINDING_ROOT_CONFIGURED'
  } else {
    baselineVerdict = 'synced'
    observedCause = 'OK_SYNCABLE'
  }

  return {
    source,
    compressed,
    archived,
    baselineVerdict,
    observedCause,
    recommendedAction: codexActionForCause(baselineVerdict, observedCause),
    readBytes: streamResult.readBytes,
    structural
  }
}

async function auditCodex(codexDirs, codexArchiveDirs, bindingCtx, matrix) {
  const report = {
    configured: codexDirs.length > 0 || codexArchiveDirs.length > 0,
    roots_configured: { codex: codexDirs.length, codex_archive: codexArchiveDirs.length },
    stage1_metadata: {
      total_files: 0,
      symlink_or_junction_blocked: 0,
      unsafe_entries: 0,
      read_errors: 0,
      extensions: {},
      size_buckets: {},
      sources: {
        codex_jsonl: 0,
        codex_zst: 0,
        codex_archive_jsonl: 0,
        codex_archive_zst: 0
      }
    },
    stage2_structural: {
      bytes_read_total: 0,
      verdicts: {},
      observed_causes: {},
      sibling_worktree_breakdown: { approved: 0, unapproved: 0 },
      deleted_cwd_binding_history: { target_project: 0, other_project: 0, unknown: 0 },
      task_complete_distribution: {
        with_task_complete: 0,
        without_task_complete: 0,
        activity_after_last_task_complete: 0,
        with_turn_aborted: 0,
        with_pending_bytes: 0
      },
      runtime_workspace_roots_distribution: {},
      files_with_multi_workspace_roots: 0,
      row_types: {},
      payload_types: {},
      item_types: {},
      row_keys: {},
      payload_keys: {},
      unknown_row_key_count: 0,
      unknown_payload_key_count: 0
    },
    baseline_comparison: {
      baseline_held_ref: BASELINE_REFERENCE.codex_held,
      observed_held: 0,
      delta_held: -BASELINE_REFERENCE.codex_held,
      observed_excluded: 0,
      observed_partial: 0,
      observed_synced: 0
    }
  }

  const allTargets = [
    ...codexDirs.map(dir => ({ dir, isArchive: false })),
    ...codexArchiveDirs.map(dir => ({ dir, isArchive: true }))
  ]

  const seenFiles = new Set()

  for (const target of allTargets) {
    const walk = safeWalkRoot(target.dir, bindingCtx.moonmemStore)
    report.stage1_metadata.symlink_or_junction_blocked += walk.symlink_or_junction_blocked
    report.stage1_metadata.unsafe_entries += walk.unsafe_entries
    report.stage1_metadata.read_errors += walk.read_errors

    for (const fileEntry of walk.files) {
      const key = normPath(fileEntry.path)
      if (seenFiles.has(key)) continue
      seenFiles.add(key)

      report.stage1_metadata.total_files++
      inc(report.stage1_metadata.extensions, fileEntry.extension)
      inc(report.stage1_metadata.size_buckets, sizeBucket(fileEntry.bytes))

      const res = await analyzeCodexFile(fileEntry, target.isArchive, bindingCtx)
      inc(report.stage1_metadata.sources, res.source)
      report.stage2_structural.bytes_read_total += res.readBytes
      inc(report.stage2_structural.verdicts, res.baselineVerdict)
      inc(report.stage2_structural.observed_causes, res.observedCause)
      matrix.record('codex', res.source, res.baselineVerdict, res.observedCause, res.recommendedAction)

      if (res.baselineVerdict.startsWith('held:')) report.baseline_comparison.observed_held++
      else if (res.baselineVerdict.startsWith('excluded:')) report.baseline_comparison.observed_excluded++
      else if (res.baselineVerdict.startsWith('partial:')) report.baseline_comparison.observed_partial++
      else if (res.baselineVerdict === 'synced') report.baseline_comparison.observed_synced++

      if (res.observedCause === 'CWD_SIBLING_WORKTREE_APPROVED') {
        report.stage2_structural.sibling_worktree_breakdown.approved++
      } else if (res.observedCause === 'CWD_SIBLING_WORKTREE_UNAPPROVED') {
        report.stage2_structural.sibling_worktree_breakdown.unapproved++
      } else if (res.observedCause === 'CWD_DELETED_IN_BINDING_HISTORY') {
        const firstDeleted = res.structural?.cwdChecks.find(c => c.cause === 'CWD_DELETED_IN_BINDING_HISTORY')
        if (firstDeleted?.inBindingHistoryTarget) report.stage2_structural.deleted_cwd_binding_history.target_project++
        else report.stage2_structural.deleted_cwd_binding_history.other_project++
      } else if (res.observedCause === 'CWD_DELETED_UNKNOWN') {
        report.stage2_structural.deleted_cwd_binding_history.unknown++
      }

      if (res.structural) {
        const s = res.structural
        if (s.taskCompleteCount > 0) report.stage2_structural.task_complete_distribution.with_task_complete++
        else report.stage2_structural.task_complete_distribution.without_task_complete++
        if (s.hasActivityAfterLastTaskComplete) {
          report.stage2_structural.task_complete_distribution.activity_after_last_task_complete++
        }
        if (s.turnAbortedCount > 0) report.stage2_structural.task_complete_distribution.with_turn_aborted++
        if (s.pendingBytes > 0) report.stage2_structural.task_complete_distribution.with_pending_bytes++

        inc(report.stage2_structural.runtime_workspace_roots_distribution, s.runtimeWorkspaceRootsBucket)
        if (s.hasMultiWorkspaceRoots) report.stage2_structural.files_with_multi_workspace_roots++
        for (const [k, v] of Object.entries(s.rowTypes)) inc(report.stage2_structural.row_types, k, v)
        for (const [k, v] of Object.entries(s.payloadTypes)) inc(report.stage2_structural.payload_types, k, v)
        for (const [k, v] of Object.entries(s.itemTypes)) inc(report.stage2_structural.item_types, k, v)
        for (const [k, v] of Object.entries(s.rowKeys)) inc(report.stage2_structural.row_keys, k, v)
        for (const [k, v] of Object.entries(s.payloadKeys)) inc(report.stage2_structural.payload_keys, k, v)
        report.stage2_structural.unknown_row_key_count += s.unknownRowKeys.count
        report.stage2_structural.unknown_payload_key_count += s.unknownPayloadKeys.count
      }
    }
  }

  report.baseline_comparison.delta_held =
    report.baseline_comparison.observed_held - BASELINE_REFERENCE.codex_held
  report.stage2_structural.verdicts = sortedRecord(report.stage2_structural.verdicts)
  report.stage2_structural.observed_causes = sortedRecord(report.stage2_structural.observed_causes)
  report.stage2_structural.row_types = sortedRecord(report.stage2_structural.row_types)
  report.stage2_structural.payload_types = sortedRecord(report.stage2_structural.payload_types)
  report.stage2_structural.item_types = sortedRecord(report.stage2_structural.item_types)
  report.stage2_structural.row_keys = sortedRecord(report.stage2_structural.row_keys)
  report.stage2_structural.payload_keys = sortedRecord(report.stage2_structural.payload_keys)
  report.stage2_structural.runtime_workspace_roots_distribution = sortedRecord(
    report.stage2_structural.runtime_workspace_roots_distribution
  )
  report.stage1_metadata.extensions = sortedRecord(report.stage1_metadata.extensions)
  report.stage1_metadata.size_buckets = sortedRecord(report.stage1_metadata.size_buckets)

  return report
}

// ---------------------------------------------------------------------------
// Claude Code Full-Stream Termination & Baseline Analyzer
// ---------------------------------------------------------------------------

function createTerminationBucket() {
  return {
    files_analyzed: 0,
    synced: 0,
    partial_incomplete_turn: 0,
    other_verdict: 0,
    last_valid_assistant_stop_reason: {},
    last_end_turn_present: 0,
    last_end_turn_absent: 0,
    last_user_vs_assistant: {},
    tool_use_pairing: {
      no_tool_use: 0,
      all_matched: 0,
      unmatched_tool_use: 0,
      total_tool_uses: 0,
      total_tool_results: 0,
      total_unmatched_tool_uses: 0
    },
    lines_after_last_assistant_buckets: {},
    lines_after_last_end_turn_buckets: {},
    trailing_events_after_last_assistant_types: {},
    trailing_events_after_last_assistant_subtypes: {},
    trailing_events_after_last_end_turn_types: {},
    trailing_events_after_last_end_turn_subtypes: {},
    files_with_pending_bytes: 0,
    incomplete_causes: {}
  }
}

function claudeActionForCause(verdict, cause) {
  if (verdict === 'synced') return 'keep_synced'
  switch (cause) {
    case 'SIDECAR_META_JSON_PAIRED':
      return 'silent_exclude_sidecar'
    case 'SIDECAR_META_JSON_ORPHAN':
    case 'NON_JSONL_OTHER_JSON':
    case 'NON_JSONL_OTHER_EXT':
      return 'review_unknown_format'
    case 'CWD_OTHER_PROJECT':
      return 'silent_exclude_other_project'
    case 'CWD_SIBLING_WORKTREE_APPROVED':
    case 'CWD_SIBLING_WORKTREE_UNAPPROVED':
      return 'collect_after_approval'
    case 'CWD_DELETED_IN_BINDING_HISTORY':
      return 'restore_candidate_needs_approval'
    case 'INCOMPLETE_STOP_REASON_NULL_OR_MISSING':
    case 'INCOMPLETE_TRAILING_SUMMARY_AFTER_END_TURN':
    case 'INCOMPLETE_TRAILING_ASSISTANT_NON_TEXT_AFTER_END_TURN':
    case 'INCOMPLETE_TRAILING_INJECTED_USER_AFTER_END_TURN':
      return 'parser_termination_fix'
    case 'INCOMPLETE_PENDING_BYTES':
    case 'INCOMPLETE_STOP_REASON_TOOL_USE_UNRESOLVED':
    case 'INCOMPLETE_STOP_REASON_TOOL_USE_RESOLVED_NO_FINAL_ASSISTANT':
    case 'INCOMPLETE_STOP_REASON_MAX_TOKENS_OR_OTHER':
    case 'INCOMPLETE_TRAILING_USER_NO_ASSISTANT':
    case 'INCOMPLETE_NO_ASSISTANT_MESSAGE':
    case 'INCOMPLETE_OTHER':
      return 'wait_active_turn'
    default:
      return 'hold_unrecoverable'
  }
}

async function analyzeClaudeJsonl(fileEntry, bindingCtx) {
  const childFile = /[\\/]subagents[\\/]/i.test(fileEntry.path)
  const initialSource = childFile ? 'claude_subagents' : 'claude'

  if (fileEntry.bytes === 0) {
    return {
      source: initialSource,
      isSubagent: childFile,
      baselineVerdict: 'held:EMPTY_SOURCE',
      observedCause: 'EMPTY_SOURCE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      termStats: null,
      structural: null
    }
  }
  if (fileEntry.bytes > MAX_DECODED_BYTES) {
    return {
      source: initialSource,
      isSubagent: childFile,
      baselineVerdict: 'held:SOURCE_TOO_LARGE',
      observedCause: 'SOURCE_TOO_LARGE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      termStats: null,
      structural: null
    }
  }

  // Exact 0fb15ae Messages('claude') baseline state
  let baselineError = null
  let baselineCause = null
  let sessionKey = null
  let parentKey = undefined
  let hasRow = false
  let childDetected = childFile
  let unknownParent = false
  let finished = false
  let eventsCount = 0
  const seenEventDigests = new Map()

  // Full-stream termination observer (scans EVERY line 1..N, no last-3-lines cap, no mtime)
  const structural = {
    rowKeys: {},
    unknownRowKeys: { count: 0 },
    rowTypes: {},
    subtypes: {},
    contentBlockTypes: {},
    messageRoles: {}
  }

  const lineEvents = [] // { lineNum, type, subtype, isValidAssistant, stopReason, isEndTurn, hasText, hasToolUse, hasToolResult, isRealUser, isToolResultUser, isImageOrEmptyUser, isSummary }
  const openToolUseIds = new Set()
  let totalToolUses = 0
  let totalToolResults = 0
  let lastValidAssistantIdx = -1
  let lastValidAssistantStopReason = 'none'
  let lastEndTurnIdx = -1
  let lastUserIdx = -1
  let lastUserKind = 'none'
  let lastAssistantHadToolUse = false

  function failBaseline(code, cause) {
    if (!baselineError) {
      baselineError = code
      baselineCause = cause
    }
  }

  const streamResult = await streamJsonlFile(fileEntry.path, false, (raw, lineNum, parseErr) => {
    if (parseErr) {
      failBaseline('INVALID_JSONL', 'PARSE_ERROR')
      return
    }
    const row = asObject(raw)
    countAllowedKeys(row, CLAUDE_ROW_KEYS, structural.rowKeys, structural.unknownRowKeys)
    const allowedType = allowValue(row.type, CLAUDE_ROW_TYPES)
    inc(structural.rowTypes, allowedType)

    const allowedSubtype = row.subtype !== undefined
      ? allowValue(row.subtype, CLAUDE_SUBTYPES)
      : (row.data && typeof row.data === 'object' && row.data.type !== undefined
          ? allowValue(row.data.type, CLAUDE_SUBTYPES)
          : null)
    if (allowedSubtype) inc(structural.subtypes, allowedSubtype)

    if (typeof row.type !== 'string') {
      failBaseline('INVALID_ROW', 'PARSE_ERROR')
      return
    }
    if (row.project_id !== undefined && bindingCtx.primaryBinding?.project_id &&
        row.project_id !== bindingCtx.primaryBinding.project_id) {
      failBaseline('PROJECT_MISMATCH', 'CWD_OTHER_PROJECT')
    }

    const message = asObject(row.message)
    if (message.role !== undefined) {
      inc(structural.messageRoles, allowValue(message.role, MESSAGE_ROLES))
    }

    const isMeta = row.isMeta === true
    const isApiError = row.isApiErrorMessage === true
    const isSummary = row.type === 'summary' || row.isCompactSummary === true || row.provenance === 'summary'
    const isResumed = row.isResume === true || row.provenance === 'resume' || row.provenance === 'history'
    const isQuoted = row.isQuote === true || row.provenance === 'quote'

    // Extract content blocks for full-stream observer
    const contentParts = asObjectArray(message.content)
    const textBodies = []
    if (asText(message.content)) textBodies.push(asText(message.content))
    let hasText = textBodies.length > 0
    let hasToolUse = false
    let hasToolResult = false
    let hasImage = false
    let hasThinking = false

    for (const part of contentParts) {
      if (part.type !== undefined) {
        inc(structural.contentBlockTypes, allowValue(part.type, CLAUDE_CONTENT_TYPES))
      }
      if (part.thought || part.type === 'thinking' || part.type === 'redacted_thinking') {
        hasThinking = true
      } else if (part.type === 'tool_use') {
        hasToolUse = true
        totalToolUses++
        const tid = asText(part.id)
        if (tid) openToolUseIds.add(tid)
      } else if (part.type === 'tool_result') {
        hasToolResult = true
        totalToolResults++
        const tid = asText(part.tool_use_id ?? part.id)
        if (tid) openToolUseIds.delete(tid)
      } else if (part.type === 'text' && asText(part.text)) {
        hasText = true
        textBodies.push(asText(part.text))
      } else if (part.type === 'image' || part.type === 'document') {
        hasImage = true
      }
    }
    const isOnlyInjectedHostContext = textBodies.length > 0 &&
      textBodies.every(b => INJECTED_HOST_CONTEXT_RE.test(b))

    const isValidAssistant = row.type === 'assistant' && !isMeta && !isApiError
    const isValidUser = row.type === 'user' && !isMeta && !isApiError
    const stopReasonNorm = isValidAssistant
      ? (message.stop_reason === null
          ? 'null'
          : message.stop_reason === undefined
            ? 'missing'
            : allowValue(message.stop_reason, CLAUDE_STOP_REASONS))
      : null

    const recIdx = lineEvents.length
    lineEvents.push({
      lineNum,
      type: allowedType,
      subtype: allowedSubtype,
      isMeta,
      isApiError,
      isSummary,
      isValidAssistant,
      stopReason: stopReasonNorm,
      isEndTurn: isValidAssistant && message.stop_reason === 'end_turn',
      hasText,
      hasToolUse,
      hasToolResult,
      hasThinking
    })

    if (isValidAssistant) {
      lastValidAssistantIdx = recIdx
      lastValidAssistantStopReason = stopReasonNorm
      lastAssistantHadToolUse = hasToolUse
      if (message.stop_reason === 'end_turn') {
        lastEndTurnIdx = recIdx
      }
    } else if (isValidUser) {
      lastUserIdx = recIdx
      if (isSummary || isResumed || isQuoted) lastUserKind = 'summary_or_quote'
      else if (hasToolResult && !hasText) lastUserKind = 'tool_result_only'
      else if (isOnlyInjectedHostContext && !hasToolResult && !hasImage) lastUserKind = 'injected_host_context'
      else if (!hasText && (hasImage || contentParts.length === 0)) lastUserKind = 'image_or_empty'
      else lastUserKind = 'real_user'
    }

    // Track child flag structurally even if attribution fails
    const parent = asText(row.parentSessionId)
    const agent = asText(row.agentId) ?? asText(row.subagentId)
    if (childFile || row.isSidechain === true || Boolean(parent) || Boolean(agent)) {
      childDetected = true
    }

    // Exact 0fb15ae Messages.accept()
    if (!['summary', 'user', 'assistant', 'tool_result'].includes(String(row.type))) return
    if (isMeta || isApiError) return

    if (!baselineError) {
      const cwdCheck = inspectCwd(row.cwd, bindingCtx)
      if (!cwdCheck.ok && (bindingCtx.targetRoots.length > 0 || cwdCheck.baselineError === 'PROJECT_UNKNOWN')) {
        failBaseline(cwdCheck.baselineError, cwdCheck.cause)
        return
      }

      const session = asText(row.sessionId)
      if (!session || session.length > 512) {
        failBaseline('MISSING_ID', 'LEGACY_OR_OTHER')
        return
      }

      const rowChild = childFile || row.isSidechain === true || Boolean(parent) || Boolean(agent)
      const parentSessionId = rowChild ? (parent ?? session) : undefined
      if (rowChild && !agent && !(parent && parent !== session)) {
        failBaseline('PARENT_UNKNOWN', 'PARENT_UNKNOWN')
        return
      }

      const derivedId = rowChild && parentSessionId === session
        ? sha256(JSON.stringify(['subagent', session, agent]))
        : session
      const derivedKey = sha256(JSON.stringify(['claude', derivedId]))
      if (sessionKey && sessionKey !== derivedKey) {
        failBaseline('MIXED_SESSION', 'LEGACY_OR_OTHER')
        return
      }
      sessionKey = derivedKey

      const pKey = parentSessionId ? sha256(JSON.stringify(['claude', parentSessionId])) : undefined
      if (pKey && pKey === sessionKey) unknownParent = true
      if (hasRow && parentKey !== pKey) unknownParent = true
      else if (!hasRow) parentKey = pKey
      hasRow = true

      const isUser = row.type === 'user'
      if (!isSummary && !isResumed && !isQuoted && row.type !== 'tool_result') {
        const validRole = isUser ? message.role === 'user' : (message.role === 'assistant' || message.role === 'model')
        if (!validRole) {
          failBaseline('UNSUPPORTED_ROLE', 'LEGACY_OR_OTHER')
          return
        }
      }

      const single = isSummary ? (asText(row.summary) ?? asText(message.content)) : asText(message.content)
      const pieces = []
      if (single) pieces.push({ body: single })
      for (const part of contentParts) {
        if (part.thought || part.type === 'thinking' || part.type === 'redacted_thinking') continue
        if (part.type === 'tool_use' || part.functionCall) pieces.push({ call: true })
        else if (part.type === 'tool_result' || part.functionResponse) pieces.push({ result: true })
        else if (row.type !== 'tool_result' && part.type === 'text' && asText(part.text)) {
          pieces.push({ body: asText(part.text) })
        }
      }

      if (!pieces.length) {
        if ((isUser && !isSummary && !isResumed && !isQuoted) ||
            (row.type === 'assistant' && message.stop_reason !== 'end_turn')) {
          finished = false
        }
        return
      }

      const hasResultPiece = pieces.some(pc => pc.result) || row.provenance === 'tool_result'
      const ts = asText(row.timestamp)
      const rowUuid = asText(row.uuid)
      for (let i = 0; i < pieces.length; i++) {
        const pc = pieces[i]
        if (pc.call || pc.result) {
          if (!ts || !Number.isFinite(Date.parse(ts))) {
            failBaseline('MISSING_TIME', 'LEGACY_OR_OTHER')
            return
          }
          const eid = rowUuid ? (i ? `${rowUuid}:${i}` : rowUuid) : undefined
          if (eid) {
            const d = sha256(JSON.stringify(['tool', ts, eid, pc.call ? 'call' : 'res']))
            const prev = seenEventDigests.get(eid)
            if (prev && prev !== d) { failBaseline('EVENT_CONFLICT', 'LEGACY_OR_OTHER'); return }
            if (prev) continue
            seenEventDigests.set(eid, d)
          }
          eventsCount++
        } else if (!hasResultPiece && row.type !== 'tool_result' && pc.body) {
          if (INJECTED_HOST_CONTEXT_RE.test(pc.body)) continue
          if (!ts || !Number.isFinite(Date.parse(ts))) {
            failBaseline('MISSING_TIME', 'LEGACY_OR_OTHER')
            return
          }
          const eid = rowUuid ? (i ? `${rowUuid}:${i}` : rowUuid) : undefined
          if (eid) {
            const d = sha256(JSON.stringify(['msg', ts, eid, pc.body]))
            const prev = seenEventDigests.get(eid)
            if (prev && prev !== d) { failBaseline('EVENT_CONFLICT', 'LEGACY_OR_OTHER'); return }
            if (prev) continue
            seenEventDigests.set(eid, d)
          }
          eventsCount++
        }
      }

      finished = row.type === 'assistant' && message.stop_reason === 'end_turn'
    }
  })

  if (!streamResult.ok && streamResult.errorCode) {
    failBaseline(
      streamResult.errorCode,
      streamResult.errorCode === 'SOURCE_TOO_LARGE' ? 'SOURCE_TOO_LARGE' : 'PARSE_ERROR'
    )
  }

  const finalSource = childDetected ? 'claude_subagents' : 'claude'

  // Determine exact trailing events after last valid assistant & after last end_turn
  const trailingAfterAssistant = lastValidAssistantIdx >= 0
    ? lineEvents.slice(lastValidAssistantIdx + 1)
    : []
  const trailingAfterEndTurn = lastEndTurnIdx >= 0
    ? lineEvents.slice(lastEndTurnIdx + 1)
    : []

  let userVsAssistant = 'no_assistant'
  if (lastValidAssistantIdx >= 0 && lastUserIdx < 0) userVsAssistant = 'assistant_no_user'
  else if (lastValidAssistantIdx >= 0 && lastUserIdx < lastValidAssistantIdx) userVsAssistant = 'assistant_after_user'
  else if (lastValidAssistantIdx >= 0 && lastUserIdx > lastValidAssistantIdx) {
    if (lastUserKind === 'tool_result_only') userVsAssistant = 'tool_result_user_after_assistant'
    else if (lastUserKind === 'injected_host_context') userVsAssistant = 'injected_user_after_assistant'
    else if (lastUserKind === 'image_or_empty') userVsAssistant = 'image_or_empty_user_after_assistant'
    else if (lastUserKind === 'summary_or_quote') userVsAssistant = 'summary_user_after_assistant'
    else userVsAssistant = 'user_after_assistant'
  }

  let baselineVerdict
  let observedCause

  if (baselineError) {
    baselineVerdict = baselineError === 'PROJECT_MISMATCH'
      ? 'excluded:PROJECT_MISMATCH'
      : `held:${baselineError}`
    observedCause = baselineCause ?? 'LEGACY_OR_OTHER'
  } else if (!sessionKey || eventsCount === 0) {
    baselineVerdict = 'held:NO_PUBLIC_EVENTS'
    observedCause = 'NO_PUBLIC_EVENTS'
  } else if (unknownParent) {
    baselineVerdict = 'held:PARENT_UNKNOWN'
    observedCause = 'PARENT_UNKNOWN'
  } else if (!finished || streamResult.pendingBytes > 0) {
    baselineVerdict = 'partial:INCOMPLETE_TURN'
    if (streamResult.pendingBytes > 0) {
      observedCause = 'INCOMPLETE_PENDING_BYTES'
    } else if (lastValidAssistantIdx < 0) {
      observedCause = 'INCOMPLETE_NO_ASSISTANT_MESSAGE'
    } else if (lastUserIdx > lastValidAssistantIdx) {
      if (lastUserKind === 'tool_result_only') {
        observedCause = openToolUseIds.size > 0
          ? 'INCOMPLETE_STOP_REASON_TOOL_USE_UNRESOLVED'
          : 'INCOMPLETE_STOP_REASON_TOOL_USE_RESOLVED_NO_FINAL_ASSISTANT'
      } else if (lastUserKind === 'summary_or_quote' && lastEndTurnIdx >= 0) {
        observedCause = 'INCOMPLETE_TRAILING_SUMMARY_AFTER_END_TURN'
      } else if (lastUserKind === 'injected_host_context' && lastEndTurnIdx >= 0) {
        observedCause = 'INCOMPLETE_TRAILING_INJECTED_USER_AFTER_END_TURN'
      } else {
        observedCause = 'INCOMPLETE_TRAILING_USER_NO_ASSISTANT'
      }
    } else if (lastEndTurnIdx >= 0 && trailingAfterEndTurn.some(e => e.isSummary)) {
      observedCause = 'INCOMPLETE_TRAILING_SUMMARY_AFTER_END_TURN'
    } else if (lastEndTurnIdx >= 0 && lastEndTurnIdx < lastValidAssistantIdx &&
        trailingAfterEndTurn.every(e => !e.hasToolUse && (e.type !== 'user' || e.isMeta || e.isSummary))) {
      const lastA = lineEvents[lastValidAssistantIdx]
      if (lastA && !lastA.hasText && !lastA.hasToolUse && lastA.stopReason !== 'end_turn') {
        observedCause = 'INCOMPLETE_TRAILING_ASSISTANT_NON_TEXT_AFTER_END_TURN'
      } else if (lastA && (lastA.stopReason === 'null' || lastA.stopReason === 'missing')) {
        observedCause = 'INCOMPLETE_STOP_REASON_NULL_OR_MISSING'
      } else {
        observedCause = 'INCOMPLETE_OTHER'
      }
    } else if (lastValidAssistantStopReason === 'tool_use' || lastAssistantHadToolUse || openToolUseIds.size > 0) {
      observedCause = openToolUseIds.size > 0
        ? 'INCOMPLETE_STOP_REASON_TOOL_USE_UNRESOLVED'
        : 'INCOMPLETE_STOP_REASON_TOOL_USE_RESOLVED_NO_FINAL_ASSISTANT'
    } else if (lastValidAssistantStopReason === 'null' || lastValidAssistantStopReason === 'missing') {
      observedCause = 'INCOMPLETE_STOP_REASON_NULL_OR_MISSING'
    } else if (CLAUDE_STOP_REASONS.has(lastValidAssistantStopReason) && lastValidAssistantStopReason !== 'end_turn') {
      observedCause = 'INCOMPLETE_STOP_REASON_MAX_TOKENS_OR_OTHER'
    } else {
      observedCause = 'INCOMPLETE_OTHER'
    }
  } else if (bindingCtx.targetRoots.length === 0) {
    baselineVerdict = 'unattributed:NO_BINDING_ROOT'
    observedCause = 'NO_BINDING_ROOT_CONFIGURED'
  } else {
    baselineVerdict = 'synced'
    observedCause = 'OK_SYNCABLE'
  }

  return {
    source: finalSource,
    isSubagent: childDetected,
    baselineVerdict,
    observedCause,
    recommendedAction: claudeActionForCause(baselineVerdict, observedCause),
    readBytes: streamResult.readBytes,
    structural,
    termStats: {
      lastValidAssistantStopReason,
      hasLastEndTurn: lastEndTurnIdx >= 0,
      userVsAssistant,
      totalToolUses,
      totalToolResults,
      unmatchedToolUses: openToolUseIds.size,
      linesAfterLastAssistant: lastValidAssistantIdx >= 0 ? trailingAfterAssistant.length : null,
      linesAfterLastEndTurn: lastEndTurnIdx >= 0 ? trailingAfterEndTurn.length : null,
      trailingAfterAssistant,
      trailingAfterEndTurn,
      hasPendingBytes: streamResult.pendingBytes > 0
    }
  }
}

function accumulateTermination(bucket, res) {
  bucket.files_analyzed++
  if (res.baselineVerdict === 'synced') bucket.synced++
  else if (res.baselineVerdict === 'partial:INCOMPLETE_TURN') {
    bucket.partial_incomplete_turn++
    inc(bucket.incomplete_causes, res.observedCause)
  } else {
    bucket.other_verdict++
  }

  const ts = res.termStats
  if (!ts) return

  inc(bucket.last_valid_assistant_stop_reason, ts.lastValidAssistantStopReason)
  if (ts.hasLastEndTurn) bucket.last_end_turn_present++
  else bucket.last_end_turn_absent++
  inc(bucket.last_user_vs_assistant, ts.userVsAssistant)

  bucket.tool_use_pairing.total_tool_uses += ts.totalToolUses
  bucket.tool_use_pairing.total_tool_results += ts.totalToolResults
  bucket.tool_use_pairing.total_unmatched_tool_uses += ts.unmatchedToolUses
  if (ts.totalToolUses === 0) bucket.tool_use_pairing.no_tool_use++
  else if (ts.unmatchedToolUses === 0) bucket.tool_use_pairing.all_matched++
  else bucket.tool_use_pairing.unmatched_tool_use++

  if (ts.linesAfterLastAssistant !== null) {
    inc(bucket.lines_after_last_assistant_buckets, trailingDistanceBucket(ts.linesAfterLastAssistant))
    for (const ev of ts.trailingAfterAssistant) {
      inc(bucket.trailing_events_after_last_assistant_types, ev.type)
      if (ev.subtype) inc(bucket.trailing_events_after_last_assistant_subtypes, ev.subtype)
    }
  }
  if (ts.linesAfterLastEndTurn !== null) {
    inc(bucket.lines_after_last_end_turn_buckets, trailingDistanceBucket(ts.linesAfterLastEndTurn))
    for (const ev of ts.trailingAfterEndTurn) {
      inc(bucket.trailing_events_after_last_end_turn_types, ev.type)
      if (ev.subtype) inc(bucket.trailing_events_after_last_end_turn_subtypes, ev.subtype)
    }
  }
  if (ts.hasPendingBytes) bucket.files_with_pending_bytes++
}

function sortTerminationBucket(bucket) {
  bucket.last_valid_assistant_stop_reason = sortedRecord(bucket.last_valid_assistant_stop_reason)
  bucket.last_user_vs_assistant = sortedRecord(bucket.last_user_vs_assistant)
  bucket.lines_after_last_assistant_buckets = sortedRecord(bucket.lines_after_last_assistant_buckets)
  bucket.lines_after_last_end_turn_buckets = sortedRecord(bucket.lines_after_last_end_turn_buckets)
  bucket.trailing_events_after_last_assistant_types = sortedRecord(bucket.trailing_events_after_last_assistant_types)
  bucket.trailing_events_after_last_assistant_subtypes = sortedRecord(bucket.trailing_events_after_last_assistant_subtypes)
  bucket.trailing_events_after_last_end_turn_types = sortedRecord(bucket.trailing_events_after_last_end_turn_types)
  bucket.trailing_events_after_last_end_turn_subtypes = sortedRecord(bucket.trailing_events_after_last_end_turn_subtypes)
  bucket.incomplete_causes = sortedRecord(bucket.incomplete_causes)
}

async function auditClaude(claudeDirs, bindingCtx, matrix) {
  const report = {
    configured: claudeDirs.length > 0,
    roots_configured: claudeDirs.length,
    stage1_metadata: {
      total_files: 0,
      symlink_or_junction_blocked: 0,
      unsafe_entries: 0,
      read_errors: 0,
      subagents_dirs_found: 0,
      extensions: {},
      size_buckets: {},
      non_jsonl_breakdown: {
        meta_json_total: 0,
        meta_json_in_subagents: 0,
        meta_json_paired_with_jsonl: 0,
        meta_json_orphan: 0,
        jsonl_in_subagents_without_meta: 0,
        other_json: 0,
        other_extensions: 0
      },
      meta_json_structure: {
        files_inspected: 0,
        parse_errors: 0,
        allowed_keys: {},
        unknown_key_count: 0,
        files_with_termination_field: 0,
        termination_evidence_confirmed: false
      }
    },
    stage2_structural: {
      bytes_read_total: 0,
      verdicts: {},
      observed_causes: {},
      row_types: {},
      subtypes: {},
      content_block_types: {},
      message_roles: {},
      row_keys: {},
      unknown_row_key_count: 0,
      termination_analysis: {
        overall: createTerminationBucket(),
        main: createTerminationBucket(),
        subagents: createTerminationBucket(),
        incomplete_only_overall: createTerminationBucket(),
        incomplete_only_main: createTerminationBucket(),
        incomplete_only_subagents: createTerminationBucket()
      }
    },
    baseline_comparison: {
      baseline_held_ref: BASELINE_REFERENCE.claude_held,
      observed_held: 0,
      delta_held: -BASELINE_REFERENCE.claude_held,
      baseline_incomplete_ref: BASELINE_REFERENCE.claude_incomplete,
      observed_incomplete: 0,
      delta_incomplete: -BASELINE_REFERENCE.claude_incomplete,
      observed_excluded: 0,
      observed_synced: 0
    }
  }

  const allFiles = []
  const seenFiles = new Set()

  for (const dir of claudeDirs) {
    const walk = safeWalkRoot(dir, bindingCtx.moonmemStore)
    report.stage1_metadata.symlink_or_junction_blocked += walk.symlink_or_junction_blocked
    report.stage1_metadata.unsafe_entries += walk.unsafe_entries
    report.stage1_metadata.read_errors += walk.read_errors
    report.stage1_metadata.subagents_dirs_found += walk.subagents_dirs_found

    for (const fileEntry of walk.files) {
      const key = normPath(fileEntry.path)
      if (seenFiles.has(key)) continue
      seenFiles.add(key)
      allFiles.push(fileEntry)
    }
  }

  // Stage 1: Build stem index for 1:1 .meta.json <-> .jsonl companion mapping
  const jsonlStems = new Set()
  const metaStems = new Set()
  for (const f of allFiles) {
    if (f.unsafeReason) continue
    const lower = f.path.toLowerCase()
    if (lower.endsWith('.jsonl')) {
      jsonlStems.add(normPath(f.path.slice(0, -'.jsonl'.length)))
    } else if (lower.endsWith('.meta.json')) {
      metaStems.add(normPath(f.path.slice(0, -'.meta.json'.length)))
    }
  }

  for (const fileEntry of allFiles) {
    report.stage1_metadata.total_files++
    inc(report.stage1_metadata.extensions, fileEntry.extension)
    inc(report.stage1_metadata.size_buckets, sizeBucket(fileEntry.bytes))

    const inSubagents = /[\\/]subagents[\\/]/i.test(fileEntry.path)
    const defaultSource = inSubagents ? 'claude_subagents' : 'claude'

    if (fileEntry.unsafeReason) {
      const verdict = `held:${fileEntry.unsafeReason}`
      const cause = fileEntry.unsafeReason === 'UNSAFE_SOURCE' ? 'UNSAFE_SOURCE' : 'LEGACY_OR_OTHER'
      inc(report.stage2_structural.verdicts, verdict)
      inc(report.stage2_structural.observed_causes, cause)
      report.baseline_comparison.observed_held++
      matrix.record('claude', defaultSource, verdict, cause, 'hold_unrecoverable')
      continue
    }

    if (fileEntry.extension === '.meta.json') {
      const stem = normPath(fileEntry.path.slice(0, -'.meta.json'.length))
      const paired = jsonlStems.has(stem)
      report.stage1_metadata.non_jsonl_breakdown.meta_json_total++
      if (inSubagents) report.stage1_metadata.non_jsonl_breakdown.meta_json_in_subagents++
      if (paired) report.stage1_metadata.non_jsonl_breakdown.meta_json_paired_with_jsonl++
      else report.stage1_metadata.non_jsonl_breakdown.meta_json_orphan++

      // Stage 2: Read-only allowlist key inspection of .meta.json
      const metaLoaded = readJsonSafe(fileEntry.path, MAX_META_JSON_BYTES)
      if (metaLoaded.ok && metaLoaded.data && typeof metaLoaded.data === 'object' && !Array.isArray(metaLoaded.data)) {
        report.stage1_metadata.meta_json_structure.files_inspected++
        report.stage2_structural.bytes_read_total += fileEntry.bytes
        const unknownBucket = { count: 0 }
        countAllowedKeys(
          metaLoaded.data,
          CLAUDE_META_KEYS,
          report.stage1_metadata.meta_json_structure.allowed_keys,
          unknownBucket
        )
        report.stage1_metadata.meta_json_structure.unknown_key_count += unknownBucket.count
        const hasTermKey = Object.keys(metaLoaded.data).some(k => CLAUDE_META_TERMINATION_KEYS.has(k))
        if (hasTermKey) {
          report.stage1_metadata.meta_json_structure.files_with_termination_field++
          report.stage1_metadata.meta_json_structure.termination_evidence_confirmed = true
        }
      } else {
        report.stage1_metadata.meta_json_structure.parse_errors++
      }

      const cause = paired ? 'SIDECAR_META_JSON_PAIRED' : 'SIDECAR_META_JSON_ORPHAN'
      const action = claudeActionForCause('held:UNSUPPORTED_FORMAT', cause)
      inc(report.stage2_structural.verdicts, 'held:UNSUPPORTED_FORMAT')
      inc(report.stage2_structural.observed_causes, cause)
      report.baseline_comparison.observed_held++
      matrix.record('claude', defaultSource, 'held:UNSUPPORTED_FORMAT', cause, action)
      continue
    }

    if (fileEntry.extension !== '.jsonl') {
      const isOtherJson = fileEntry.extension === '.json'
      if (isOtherJson) report.stage1_metadata.non_jsonl_breakdown.other_json++
      else report.stage1_metadata.non_jsonl_breakdown.other_extensions++

      const cause = isOtherJson ? 'NON_JSONL_OTHER_JSON' : 'NON_JSONL_OTHER_EXT'
      inc(report.stage2_structural.verdicts, 'held:UNSUPPORTED_FORMAT')
      inc(report.stage2_structural.observed_causes, cause)
      report.baseline_comparison.observed_held++
      matrix.record('claude', defaultSource, 'held:UNSUPPORTED_FORMAT', cause, 'review_unknown_format')
      continue
    }

    // Track subagent .jsonl without matching .meta.json
    if (inSubagents) {
      const stem = normPath(fileEntry.path.slice(0, -'.jsonl'.length))
      if (!metaStems.has(stem)) {
        report.stage1_metadata.non_jsonl_breakdown.jsonl_in_subagents_without_meta++
      }
    }

    const res = await analyzeClaudeJsonl(fileEntry, bindingCtx)
    report.stage2_structural.bytes_read_total += res.readBytes
    inc(report.stage2_structural.verdicts, res.baselineVerdict)
    inc(report.stage2_structural.observed_causes, res.observedCause)
    matrix.record('claude', res.source, res.baselineVerdict, res.observedCause, res.recommendedAction)

    if (res.baselineVerdict.startsWith('held:')) report.baseline_comparison.observed_held++
    else if (res.baselineVerdict === 'partial:INCOMPLETE_TURN') report.baseline_comparison.observed_incomplete++
    else if (res.baselineVerdict.startsWith('excluded:')) report.baseline_comparison.observed_excluded++
    else if (res.baselineVerdict === 'synced') report.baseline_comparison.observed_synced++

    if (res.structural) {
      for (const [k, v] of Object.entries(res.structural.rowTypes)) inc(report.stage2_structural.row_types, k, v)
      for (const [k, v] of Object.entries(res.structural.subtypes)) inc(report.stage2_structural.subtypes, k, v)
      for (const [k, v] of Object.entries(res.structural.contentBlockTypes)) inc(report.stage2_structural.content_block_types, k, v)
      for (const [k, v] of Object.entries(res.structural.messageRoles)) inc(report.stage2_structural.message_roles, k, v)
      for (const [k, v] of Object.entries(res.structural.rowKeys)) inc(report.stage2_structural.row_keys, k, v)
      report.stage2_structural.unknown_row_key_count += res.structural.unknownRowKeys.count
    }

    if (res.termStats) {
      accumulateTermination(report.stage2_structural.termination_analysis.overall, res)
      accumulateTermination(
        res.isSubagent
          ? report.stage2_structural.termination_analysis.subagents
          : report.stage2_structural.termination_analysis.main,
        res
      )
      if (res.baselineVerdict === 'partial:INCOMPLETE_TURN') {
        accumulateTermination(report.stage2_structural.termination_analysis.incomplete_only_overall, res)
        accumulateTermination(
          res.isSubagent
            ? report.stage2_structural.termination_analysis.incomplete_only_subagents
            : report.stage2_structural.termination_analysis.incomplete_only_main,
          res
        )
      }
    }
  }

  report.baseline_comparison.delta_held =
    report.baseline_comparison.observed_held - BASELINE_REFERENCE.claude_held
  report.baseline_comparison.delta_incomplete =
    report.baseline_comparison.observed_incomplete - BASELINE_REFERENCE.claude_incomplete

  for (const key of Object.keys(report.stage2_structural.termination_analysis)) {
    sortTerminationBucket(report.stage2_structural.termination_analysis[key])
  }
  report.stage1_metadata.extensions = sortedRecord(report.stage1_metadata.extensions)
  report.stage1_metadata.size_buckets = sortedRecord(report.stage1_metadata.size_buckets)
  report.stage1_metadata.meta_json_structure.allowed_keys = sortedRecord(
    report.stage1_metadata.meta_json_structure.allowed_keys
  )
  report.stage2_structural.verdicts = sortedRecord(report.stage2_structural.verdicts)
  report.stage2_structural.observed_causes = sortedRecord(report.stage2_structural.observed_causes)
  report.stage2_structural.row_types = sortedRecord(report.stage2_structural.row_types)
  report.stage2_structural.subtypes = sortedRecord(report.stage2_structural.subtypes)
  report.stage2_structural.content_block_types = sortedRecord(report.stage2_structural.content_block_types)
  report.stage2_structural.message_roles = sortedRecord(report.stage2_structural.message_roles)
  report.stage2_structural.row_keys = sortedRecord(report.stage2_structural.row_keys)

  return report
}

// ---------------------------------------------------------------------------
// AGY Approval Boundary & Structural Analyzer (agy_cli, agy_app)
// ---------------------------------------------------------------------------

function loadAgyApprovalManifest(manifestPaths) {
  const bySource = {
    agy_cli: { hasEntry: false, hasConversationsField: false, legacyVerifiedFinals: false, conversations: new Map(), invalidManifest: false },
    agy_app: { hasEntry: false, hasConversationsField: false, legacyVerifiedFinals: false, conversations: new Map(), invalidManifest: false }
  }

  for (const mp of manifestPaths) {
    if (!mp) continue
    const loaded = readJsonSafe(mp, MAX_MANIFEST_BYTES)
    if (!loaded.ok) {
      bySource.agy_cli.invalidManifest = true
      bySource.agy_app.invalidManifest = true
      continue
    }
    const raw = loaded.data
    const entries = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : [])
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.source !== 'agy_cli' && entry.source !== 'agy_app') continue
      const bucket = bySource[entry.source]
      bucket.hasEntry = true
      if (entry.conversations !== undefined) {
        bucket.hasConversationsField = true
        if (!Array.isArray(entry.conversations)) {
          bucket.invalidManifest = true
          continue
        }
        for (const c of entry.conversations) {
          if (!c || typeof c !== 'object') continue
          // Exact agy-scope.ts rule: even an empty verified_finals array triggers AGY_REAPPROVAL_REQUIRED
          if (c.verified_finals !== undefined) {
            bucket.legacyVerifiedFinals = true
          }
          if (typeof c.conversation_id === 'string' && UUID_EXACT_RE.test(c.conversation_id)) {
            bucket.conversations.set(c.conversation_id.toLowerCase(), {
              conversation_id: c.conversation_id.toLowerCase(),
              project_id: typeof c.project_id === 'string' ? c.project_id.toLowerCase() : null,
              binding_id: typeof c.binding_id === 'string' ? c.binding_id.toLowerCase() : null,
              root_conversation_id: typeof c.root_conversation_id === 'string' ? c.root_conversation_id.toLowerCase() : undefined
            })
          }
        }
      }
    }
  }

  return bySource
}

function extractAgyConversationId(source, filePath) {
  const parts = filePath.split(/[\\/]/)
  const product = AGY_PRODUCTS[source]
  const prodIdx = parts.lastIndexOf(product)
  let tail
  if (prodIdx >= 0) {
    tail = parts.slice(prodIdx + 1)
  } else {
    const brainIdx = parts.lastIndexOf('brain')
    if (brainIdx < 0) return null
    tail = parts.slice(brainIdx)
  }
  if (
    tail.length === 5 &&
    tail[0] === 'brain' &&
    UUID_EXACT_RE.test(tail[1]) &&
    tail[2] === '.system_generated' &&
    tail[3] === 'logs' &&
    tail[4] === 'transcript.jsonl'
  ) {
    return tail[1].toLowerCase()
  }
  return null
}

function agyPublicBody(content) {
  if (typeof content === 'string' && content.trim() && !/<\/?ADDITIONAL_METADATA\b/.test(content)) {
    return content
  }
  return undefined
}

function agyRequest(content) {
  if (typeof content !== 'string') return undefined
  const input = content.trimStart()
  const openTag = '<USER_REQUEST>'
  const closeTag = '</USER_REQUEST>'
  const end = input.indexOf(closeTag)
  if (!input.startsWith(openTag) || end < openTag.length ||
      input.lastIndexOf(openTag) !== 0 || end !== input.lastIndexOf(closeTag)) {
    return undefined
  }
  const tail = input.slice(end + closeTag.length).trimStart()
  if (!tail.startsWith('<ADDITIONAL_METADATA>') || !tail.includes('</ADDITIONAL_METADATA>')) {
    return undefined
  }
  return agyPublicBody(input.slice(openTag.length, end))
}

function validateAgyRowStrict(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { ok: false, kind: 'invalid' }
  if (typeof row.step_index !== 'number' || !Number.isInteger(row.step_index) || row.step_index < 0) {
    return { ok: false, kind: 'invalid' }
  }
  if (typeof row.created_at !== 'string' || !ISO_UTC_Z_RE.test(row.created_at) || !Number.isFinite(Date.parse(row.created_at))) {
    return { ok: false, kind: 'invalid' }
  }

  const keys = Object.keys(row)
  const baseKeys = new Set(['step_index', 'created_at', 'model', 'input_tokens', 'cache_read_tokens', 'output_tokens'])
  const isTruncArray = (maxLen) =>
    row.truncated_fields === undefined ||
    (Array.isArray(row.truncated_fields) &&
      row.truncated_fields.every(x => typeof x === 'string') &&
      (maxLen === undefined || row.truncated_fields.length <= maxLen))

  // agyUser
  if (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && row.status === 'DONE') {
    const allowed = new Set([...baseKeys, 'type', 'source', 'status', 'truncated_fields', 'content'])
    if (keys.every(k => allowed.has(k)) && isTruncArray(0) && typeof row.content === 'string' && row.content.trim()) {
      return { ok: true, kind: 'user' }
    }
    return { ok: false, kind: 'invalid' }
  }

  // agyReply (public planner response without tool_calls)
  if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && !('tool_calls' in row) && row.status === 'DONE') {
    const allowed = new Set([...baseKeys, 'type', 'source', 'status', 'truncated_fields', 'content', 'thinking'])
    if (keys.every(k => allowed.has(k)) && isTruncArray(0) && typeof row.content === 'string' && row.content.trim()) {
      return { ok: true, kind: 'reply' }
    }
    return { ok: false, kind: 'invalid' }
  }

  const validPrivateStatus = row.status === 'DONE' || row.status === 'ERROR' || row.status === 'RUNNING'
  const validOptionalContent = row.content === undefined || typeof row.content === 'string'

  // toolCall
  if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' && 'tool_calls' in row && validPrivateStatus) {
    const allowed = new Set([...baseKeys, 'type', 'source', 'status', 'truncated_fields', 'error', 'content', 'tool_calls', 'thinking'])
    if (keys.every(k => allowed.has(k)) && isTruncArray() && validOptionalContent &&
        Array.isArray(row.tool_calls) && row.tool_calls.length >= 1) {
      return { ok: true, kind: 'private' }
    }
    return { ok: false, kind: 'invalid' }
  }

  // generic
  if (row.type === 'GENERIC' && row.source === 'MODEL' && validPrivateStatus) {
    const allowed = new Set([...baseKeys, 'type', 'source', 'status', 'truncated_fields', 'error', 'content'])
    if (keys.every(k => allowed.has(k)) && isTruncArray() && validOptionalContent) {
      return { ok: true, kind: 'private' }
    }
    return { ok: false, kind: 'invalid' }
  }

  // system / checkpoint
  if ((row.type === 'SYSTEM_MESSAGE' || row.type === 'CHECKPOINT') && row.source === 'SYSTEM' && validPrivateStatus) {
    const allowed = new Set([...baseKeys, 'type', 'source', 'status', 'truncated_fields', 'error', 'content'])
    if (keys.every(k => allowed.has(k)) && isTruncArray() && validOptionalContent) {
      return { ok: true, kind: 'private' }
    }
    return { ok: false, kind: 'invalid' }
  }

  return { ok: false, kind: 'invalid' }
}

function normalizeAgyUtc(createdAt) {
  let time = createdAt.slice(0, -1).padEnd(19, ':00')
  if (time.length > 19) {
    let end = time.length
    while (time[end - 1] === '0') end--
    time = time.slice(0, end === 20 ? 19 : end)
  }
  return time
}

async function inspectAuthorizedAgyTranscript(fileEntry) {
  if (fileEntry.bytes === 0) {
    return {
      baselineVerdict: 'held:EMPTY_SOURCE',
      observedCause: 'EMPTY_SOURCE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      structural: null
    }
  }
  if (fileEntry.bytes > MAX_DECODED_BYTES) {
    return {
      baselineVerdict: 'held:SOURCE_TOO_LARGE',
      observedCause: 'SOURCE_TOO_LARGE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      structural: null
    }
  }

  let baselineError = null
  let previousStep = -1
  let previousTime = ''
  let hasUser = false
  let publicEvents = 0

  const structural = {
    rowKeys: {},
    unknownRowKeys: { count: 0 },
    stepTypes: {},
    sources: {},
    statuses: {},
    typeSourceStatus: {},
    truncatedFieldsByType: {},
    plannerWithToolCalls: 0,
    plannerWithoutToolCalls: 0,
    stepContinuity: {
      startsAtZero: null,
      strictlyIncreasing: true,
      contiguousPlusOne: true,
      duplicateStepIndex: 0,
      decreasingStepIndex: 0,
      nonIntegerStepIndex: 0
    },
    createdAtFormats: {
      iso_utc_z: 0,
      iso_offset: 0,
      invalid_or_missing: 0,
      time_reversals: 0
    }
  }

  let obsPrevStep = null
  let obsPrevTime = ''

  function failBaseline(code) {
    if (!baselineError) baselineError = code
  }

  const streamResult = await streamJsonlFile(fileEntry.path, false, (raw, _lineNum, parseErr) => {
    if (parseErr) {
      failBaseline('INVALID_JSONL')
      return
    }
    const row = asObject(raw)
    countAllowedKeys(row, AGY_ROW_KEYS, structural.rowKeys, structural.unknownRowKeys)

    const t = allowValue(row.type, AGY_STEP_TYPES)
    const s = allowValue(row.source, AGY_SOURCES)
    const st = allowValue(row.status, AGY_STATUSES)
    inc(structural.stepTypes, t)
    inc(structural.sources, s)
    inc(structural.statuses, st)
    inc(structural.typeSourceStatus, `${t}|${s}|${st}`)

    if (row.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) structural.plannerWithToolCalls++
      else structural.plannerWithoutToolCalls++
    }

    if (Array.isArray(row.truncated_fields) && row.truncated_fields.length > 0) {
      for (const tf of row.truncated_fields) {
        const tfNorm = allowValue(tf, AGY_TRUNCATED_FIELDS)
        inc(structural.truncatedFieldsByType, `${t}:${tfNorm}`)
      }
    }

    // Step index continuity observation
    if (typeof row.step_index === 'number' && Number.isInteger(row.step_index) && row.step_index >= 0) {
      if (obsPrevStep === null) {
        structural.stepContinuity.startsAtZero = row.step_index === 0
      } else {
        if (row.step_index === obsPrevStep) {
          structural.stepContinuity.duplicateStepIndex++
          structural.stepContinuity.strictlyIncreasing = false
          structural.stepContinuity.contiguousPlusOne = false
        } else if (row.step_index < obsPrevStep) {
          structural.stepContinuity.decreasingStepIndex++
          structural.stepContinuity.strictlyIncreasing = false
          structural.stepContinuity.contiguousPlusOne = false
        } else if (row.step_index !== obsPrevStep + 1) {
          structural.stepContinuity.contiguousPlusOne = false
        }
      }
      obsPrevStep = row.step_index
    } else {
      structural.stepContinuity.nonIntegerStepIndex++
      structural.stepContinuity.strictlyIncreasing = false
      structural.stepContinuity.contiguousPlusOne = false
    }

    // created_at format & monotonicity observation
    if (typeof row.created_at === 'string' && ISO_UTC_Z_RE.test(row.created_at) && Number.isFinite(Date.parse(row.created_at))) {
      structural.createdAtFormats.iso_utc_z++
      const norm = normalizeAgyUtc(row.created_at)
      if (obsPrevTime && norm < obsPrevTime) structural.createdAtFormats.time_reversals++
      obsPrevTime = norm
    } else if (typeof row.created_at === 'string' && ISO_OFFSET_RE.test(row.created_at) && Number.isFinite(Date.parse(row.created_at))) {
      structural.createdAtFormats.iso_offset++
    } else {
      structural.createdAtFormats.invalid_or_missing++
    }

    // Exact 0fb15ae Agy.accept()
    if (!baselineError) {
      const check = validateAgyRowStrict(row)
      if (!check.ok) {
        failBaseline('INVALID_ROW')
        return
      }
      if (previousStep < 0 ? row.step_index !== 0 : row.step_index <= previousStep) {
        failBaseline('AGY_STEP_ORDER')
        return
      }
      const normTime = normalizeAgyUtc(row.created_at)
      if (normTime < previousTime) {
        failBaseline('AGY_TIME_ORDER')
        return
      }
      previousStep = row.step_index
      previousTime = normTime

      if (check.kind === 'user') {
        const body = agyRequest(row.content)
        if (!body || INJECTED_HOST_CONTEXT_RE.test(body)) {
          failBaseline('INVALID_ROW')
          return
        }
        hasUser = true
        publicEvents++
      } else if (check.kind === 'reply') {
        if (!hasUser) {
          failBaseline('AGY_MISSING_USER')
          return
        }
        const body = agyPublicBody(row.content)
        if (!body || INJECTED_HOST_CONTEXT_RE.test(body)) {
          failBaseline('INVALID_ROW')
          return
        }
        publicEvents++
      }
    }
  })

  if (!streamResult.ok && streamResult.errorCode) {
    failBaseline(streamResult.errorCode)
  }
  if (!baselineError && streamResult.pendingBytes > 0) {
    failBaseline('AGY_INCOMPLETE_TURN')
  }
  if (!baselineError && !hasUser) {
    failBaseline('AGY_MISSING_USER')
  }
  if (!baselineError && publicEvents === 0) {
    failBaseline('NO_PUBLIC_EVENTS')
  }

  let baselineVerdict
  let observedCause
  let recommendedAction
  if (baselineError) {
    baselineVerdict = `held:${baselineError}`
    observedCause = baselineError === 'AGY_INCOMPLETE_TURN'
      ? 'AGY_PENDING_BYTES'
      : baselineError
    recommendedAction = baselineError === 'AGY_INCOMPLETE_TURN'
      ? 'wait_active_turn'
      : 'hold_unrecoverable'
  } else {
    baselineVerdict = 'synced'
    observedCause = 'AGY_AUTHORIZED_PUBLIC_SYNCABLE'
    recommendedAction = 'keep_synced'
  }

  return {
    baselineVerdict,
    observedCause,
    recommendedAction,
    readBytes: streamResult.readBytes,
    structural
  }
}

async function auditAgySource(source, dirs, approvalBucket, bindingCtx, matrix) {
  const report = {
    configured: dirs.length > 0,
    roots_configured: dirs.length,
    compatibility_status: 'NOT_AUTHORIZED',
    approval_gate: {
      manifest_entry_present: approvalBucket.hasEntry,
      v2_conversations_declared: approvalBucket.hasConversationsField && !approvalBucket.legacyVerifiedFinals,
      legacy_verified_finals_blocked: approvalBucket.legacyVerifiedFinals,
      blocked_reason: approvalBucket.legacyVerifiedFinals
        ? 'AGY_REAPPROVAL_REQUIRED'
        : (!approvalBucket.hasConversationsField ? AGY_NO_EXPORT_REASONS[source] : null),
      approved_conversation_count_in_manifest: approvalBucket.conversations.size
    },
    stage1_metadata: {
      conversation_dirs_uuid: 0,
      transcript_jsonl_files: 0,
      other_files_in_root: 0,
      symlink_or_junction_blocked: 0,
      unsafe_entries: 0,
      read_errors: 0,
      transcript_size_buckets: {}
    },
    stage2_structural: {
      bytes_read_total: 0,
      authorized_files_inspected: 0,
      unauthorized_files_skipped_zero_bytes: 0,
      verdicts: {},
      observed_causes: {},
      step_types: {},
      sources: {},
      statuses: {},
      type_source_status: {},
      truncated_fields_by_type: {},
      planner_with_tool_calls: 0,
      planner_without_tool_calls: 0,
      step_index_continuity: {
        files_starting_at_zero: 0,
        files_not_starting_at_zero: 0,
        files_strictly_increasing: 0,
        files_contiguous_plus_one: 0,
        total_duplicate_step_index: 0,
        total_decreasing_step_index: 0,
        total_non_integer_step_index: 0
      },
      created_at_formats: {
        iso_utc_z: 0,
        iso_offset: 0,
        invalid_or_missing: 0,
        time_reversals: 0
      },
      row_keys: {},
      unknown_row_key_count: 0
    }
  }

  const seenTranscripts = new Set()
  const seenConvDirs = new Set()

  for (const dir of dirs) {
    const walk = safeWalkRoot(dir, bindingCtx.moonmemStore)
    report.stage1_metadata.symlink_or_junction_blocked += walk.symlink_or_junction_blocked
    report.stage1_metadata.unsafe_entries += walk.unsafe_entries
    report.stage1_metadata.read_errors += walk.read_errors

    // Count UUID conversation dirs under brain/ in Stage 1 (0 file content read)
    const resolvedDir = resolve(dir)
    const brainDir = basename(resolvedDir) === 'brain' ? resolvedDir : join(resolvedDir, 'brain')
    if (existsSync(brainDir) && !walk.root_unsafe) {
      try {
        const canonicalDir = realpathSync.native(resolvedDir)
        const brainCheck = checkPathInsideBoundary(canonicalDir, brainDir, bindingCtx.moonmemStore)
        if (brainCheck.ok && brainCheck.stat.isDirectory()) {
          for (const child of readdirSync(brainDir)) {
            if (!UUID_EXACT_RE.test(child)) continue
            const childPath = join(brainDir, child)
            const childCheck = checkPathInsideBoundary(canonicalDir, childPath, bindingCtx.moonmemStore)
            if (childCheck.ok && childCheck.stat.isDirectory()) {
              seenConvDirs.add(normPath(childPath))
            }
          }
        }
      } catch {
        // skip
      }
    }

    for (const fileEntry of walk.files) {
      const convId = extractAgyConversationId(source, fileEntry.path)
      if (!convId) {
        if (!fileEntry.unsafeReason) report.stage1_metadata.other_files_in_root++
        continue
      }

      const fileKey = normPath(fileEntry.path)
      if (seenTranscripts.has(fileKey)) continue
      seenTranscripts.add(fileKey)

      report.stage1_metadata.transcript_jsonl_files++
      inc(report.stage1_metadata.transcript_size_buckets, sizeBucket(fileEntry.bytes))

      if (fileEntry.unsafeReason) {
        const verdict = `held:${fileEntry.unsafeReason}`
        inc(report.stage2_structural.verdicts, verdict)
        inc(report.stage2_structural.observed_causes, 'UNSAFE_SOURCE')
        report.stage2_structural.unauthorized_files_skipped_zero_bytes++
        matrix.record('agy', source, verdict, 'UNSAFE_SOURCE', 'hold_unrecoverable')
        continue
      }

      // Stage 2 Gate: STRICTLY enforce AGY approval boundary BEFORE opening file (0 bytes read if unauthorized!)
      if (approvalBucket.legacyVerifiedFinals) {
        report.stage2_structural.unauthorized_files_skipped_zero_bytes++
        inc(report.stage2_structural.verdicts, 'blocked:AGY_REAPPROVAL_REQUIRED')
        inc(report.stage2_structural.observed_causes, 'NOT_AUTHORIZED')
        matrix.record('agy', source, 'blocked:AGY_REAPPROVAL_REQUIRED', 'NOT_AUTHORIZED', 'collect_after_approval')
        continue
      }

      if (!approvalBucket.hasConversationsField) {
        const blockCode = AGY_NO_EXPORT_REASONS[source]
        report.stage2_structural.unauthorized_files_skipped_zero_bytes++
        inc(report.stage2_structural.verdicts, `blocked:${blockCode}`)
        inc(report.stage2_structural.observed_causes, 'NOT_AUTHORIZED')
        matrix.record('agy', source, `blocked:${blockCode}`, 'NOT_AUTHORIZED', 'collect_after_approval')
        continue
      }

      const mapping = approvalBucket.conversations.get(convId)
      if (!mapping) {
        report.stage2_structural.unauthorized_files_skipped_zero_bytes++
        inc(report.stage2_structural.verdicts, 'held:PROJECT_UNKNOWN')
        inc(report.stage2_structural.observed_causes, 'NOT_AUTHORIZED')
        matrix.record('agy', source, 'held:PROJECT_UNKNOWN', 'NOT_AUTHORIZED', 'collect_after_approval')
        continue
      }

      // Check binding attribution BEFORE reading any bytes
      if (bindingCtx.bindingsFileLoaded && bindingCtx.targetRoots.length > 0) {
        const matchedTarget = bindingCtx.targetBindings.some(
          b => b.project_id.toLowerCase() === mapping.project_id && b.binding_id.toLowerCase() === mapping.binding_id
        )
        if (!matchedTarget) {
          report.stage2_structural.unauthorized_files_skipped_zero_bytes++
          inc(report.stage2_structural.verdicts, 'held:PROJECT_MISMATCH')
          inc(report.stage2_structural.observed_causes, 'NOT_AUTHORIZED')
          matrix.record('agy', source, 'held:PROJECT_MISMATCH', 'NOT_AUTHORIZED', 'collect_after_approval')
          continue
        }
      }

      if (mapping.root_conversation_id !== undefined && mapping.root_conversation_id !== convId) {
        report.stage2_structural.unauthorized_files_skipped_zero_bytes++
        inc(report.stage2_structural.verdicts, 'held:PARENT_UNKNOWN')
        inc(report.stage2_structural.observed_causes, 'AGY_ROOT_CONVERSATION_MISMATCH')
        matrix.record('agy', source, 'held:PARENT_UNKNOWN', 'AGY_ROOT_CONVERSATION_MISMATCH', 'hold_unrecoverable')
        continue
      }

      // Explicitly authorized v2 conversation -> Stage 2 read-only structural inspection
      const res = await inspectAuthorizedAgyTranscript(fileEntry)
      report.stage2_structural.authorized_files_inspected++
      report.stage2_structural.bytes_read_total += res.readBytes
      inc(report.stage2_structural.verdicts, res.baselineVerdict)
      inc(report.stage2_structural.observed_causes, res.observedCause)
      matrix.record('agy', source, res.baselineVerdict, res.observedCause, res.recommendedAction)

      if (res.structural) {
        const s = res.structural
        for (const [k, v] of Object.entries(s.stepTypes)) inc(report.stage2_structural.step_types, k, v)
        for (const [k, v] of Object.entries(s.sources)) inc(report.stage2_structural.sources, k, v)
        for (const [k, v] of Object.entries(s.statuses)) inc(report.stage2_structural.statuses, k, v)
        for (const [k, v] of Object.entries(s.typeSourceStatus)) inc(report.stage2_structural.type_source_status, k, v)
        for (const [k, v] of Object.entries(s.truncatedFieldsByType)) inc(report.stage2_structural.truncated_fields_by_type, k, v)
        for (const [k, v] of Object.entries(s.rowKeys)) inc(report.stage2_structural.row_keys, k, v)
        report.stage2_structural.unknown_row_key_count += s.unknownRowKeys.count
        report.stage2_structural.planner_with_tool_calls += s.plannerWithToolCalls
        report.stage2_structural.planner_without_tool_calls += s.plannerWithoutToolCalls

        if (s.stepContinuity.startsAtZero === true) report.stage2_structural.step_index_continuity.files_starting_at_zero++
        else if (s.stepContinuity.startsAtZero === false) report.stage2_structural.step_index_continuity.files_not_starting_at_zero++
        if (s.stepContinuity.strictlyIncreasing) report.stage2_structural.step_index_continuity.files_strictly_increasing++
        if (s.stepContinuity.contiguousPlusOne) report.stage2_structural.step_index_continuity.files_contiguous_plus_one++
        report.stage2_structural.step_index_continuity.total_duplicate_step_index += s.stepContinuity.duplicateStepIndex
        report.stage2_structural.step_index_continuity.total_decreasing_step_index += s.stepContinuity.decreasingStepIndex
        report.stage2_structural.step_index_continuity.total_non_integer_step_index += s.stepContinuity.nonIntegerStepIndex

        report.stage2_structural.created_at_formats.iso_utc_z += s.createdAtFormats.iso_utc_z
        report.stage2_structural.created_at_formats.iso_offset += s.createdAtFormats.iso_offset
        report.stage2_structural.created_at_formats.invalid_or_missing += s.createdAtFormats.invalid_or_missing
        report.stage2_structural.created_at_formats.time_reversals += s.createdAtFormats.time_reversals
      }
    }
  }

  report.stage1_metadata.conversation_dirs_uuid = seenConvDirs.size
  if (report.stage2_structural.authorized_files_inspected > 0) {
    report.compatibility_status = 'OBSERVED_AUTHORIZED_SAMPLE'
  } else {
    report.compatibility_status = 'NOT_AUTHORIZED'
  }

  report.stage1_metadata.transcript_size_buckets = sortedRecord(report.stage1_metadata.transcript_size_buckets)
  report.stage2_structural.verdicts = sortedRecord(report.stage2_structural.verdicts)
  report.stage2_structural.observed_causes = sortedRecord(report.stage2_structural.observed_causes)
  report.stage2_structural.step_types = sortedRecord(report.stage2_structural.step_types)
  report.stage2_structural.sources = sortedRecord(report.stage2_structural.sources)
  report.stage2_structural.statuses = sortedRecord(report.stage2_structural.statuses)
  report.stage2_structural.type_source_status = sortedRecord(report.stage2_structural.type_source_status)
  report.stage2_structural.truncated_fields_by_type = sortedRecord(report.stage2_structural.truncated_fields_by_type)
  report.stage2_structural.row_keys = sortedRecord(report.stage2_structural.row_keys)

  return report
}

// ---------------------------------------------------------------------------
// Qwen Baseline & Structural Analyzer
// ---------------------------------------------------------------------------

function qwenActionForCause(verdict, cause) {
  if (verdict === 'synced') return 'keep_synced'
  switch (cause) {
    case 'CWD_OTHER_PROJECT':
      return 'silent_exclude_other_project'
    case 'CWD_SIBLING_WORKTREE_APPROVED':
    case 'CWD_SIBLING_WORKTREE_UNAPPROVED':
      return 'collect_after_approval'
    case 'CWD_DELETED_IN_BINDING_HISTORY':
      return 'restore_candidate_needs_approval'
    case 'INCOMPLETE_TURN_PENDING_BYTES':
    case 'INCOMPLETE_TURN_AWAITING_MODEL_TEXT':
      return 'wait_active_turn'
    case 'UNSUPPORTED_FORMAT':
      return 'review_unknown_format'
    default:
      return 'hold_unrecoverable'
  }
}

async function analyzeQwenJsonl(fileEntry, bindingCtx) {
  const childFile = /[\\/]subagents[\\/]/i.test(fileEntry.path)
  const initialSource = childFile ? 'qwen_subagents' : 'qwen'

  if (fileEntry.bytes === 0) {
    return {
      source: initialSource,
      isSubagent: childFile,
      baselineVerdict: 'held:EMPTY_SOURCE',
      observedCause: 'EMPTY_SOURCE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      structural: null
    }
  }
  if (fileEntry.bytes > MAX_DECODED_BYTES) {
    return {
      source: initialSource,
      isSubagent: childFile,
      baselineVerdict: 'held:SOURCE_TOO_LARGE',
      observedCause: 'SOURCE_TOO_LARGE',
      recommendedAction: 'hold_unrecoverable',
      readBytes: 0,
      structural: null
    }
  }

  let baselineError = null
  let baselineCause = null
  let sessionKey = null
  let parentKey = undefined
  let hasRow = false
  let childDetected = childFile
  let unknownParent = false
  let finished = false
  let eventsCount = 0
  const seenEventDigests = new Map()

  const structural = {
    rowKeys: {},
    unknownRowKeys: { count: 0 },
    rowTypes: {},
    messageRoles: {},
    provenance: {},
    stopReasons: {},
    partsStats: {
      rows_with_parts: 0,
      text_parts: 0,
      thought_parts: 0,
      functionCall_parts: 0,
      functionResponse_parts: 0,
      tool_use_parts: 0,
      tool_result_parts: 0,
      inlineData_parts: 0,
      other_part_entries: 0
    }
  }

  function failBaseline(code, cause) {
    if (!baselineError) {
      baselineError = code
      baselineCause = cause
    }
  }

  const streamResult = await streamJsonlFile(fileEntry.path, false, (raw, _lineNum, parseErr) => {
    if (parseErr) {
      failBaseline('INVALID_JSONL', 'PARSE_ERROR')
      return
    }
    const row = asObject(raw)
    countAllowedKeys(row, QWEN_ROW_KEYS, structural.rowKeys, structural.unknownRowKeys)
    inc(structural.rowTypes, allowValue(row.type, QWEN_ROW_TYPES))
    inc(structural.provenance, allowValue(row.provenance, QWEN_PROVENANCE))

    if (typeof row.type !== 'string') {
      failBaseline('INVALID_ROW', 'PARSE_ERROR')
      return
    }
    if (row.project_id !== undefined && bindingCtx.primaryBinding?.project_id &&
        row.project_id !== bindingCtx.primaryBinding.project_id) {
      failBaseline('PROJECT_MISMATCH', 'CWD_OTHER_PROJECT')
    }

    const message = asObject(row.message)
    if (message.role !== undefined) {
      inc(structural.messageRoles, allowValue(message.role, MESSAGE_ROLES))
    }
    const stopVal = message.stop_reason !== undefined ? message.stop_reason : message.finishReason
    if (row.type === 'assistant') {
      inc(structural.stopReasons, allowValue(stopVal, QWEN_STOP_REASONS))
    }

    const parts = asObjectArray(message.parts)
    if (parts.length > 0) structural.partsStats.rows_with_parts++
    for (const part of parts) {
      let matched = false
      if (part.thought) { structural.partsStats.thought_parts++; matched = true }
      if (part.functionCall) { structural.partsStats.functionCall_parts++; matched = true }
      if (part.functionResponse) { structural.partsStats.functionResponse_parts++; matched = true }
      if (part.type === 'tool_use') { structural.partsStats.tool_use_parts++; matched = true }
      if (part.type === 'tool_result') { structural.partsStats.tool_result_parts++; matched = true }
      if (part.inlineData) { structural.partsStats.inlineData_parts++; matched = true }
      if (asText(part.text) && !part.thought) { structural.partsStats.text_parts++; matched = true }
      if (!matched) structural.partsStats.other_part_entries++
    }

    const parent = asText(row.parentSessionId)
    const agent = asText(row.agentId) ?? asText(row.subagentId)
    if (childFile || row.isSidechain === true || Boolean(parent) || Boolean(agent)) {
      childDetected = true
    }

    // Exact 0fb15ae Messages('qwen').accept()
    if (!['summary', 'user', 'assistant', 'tool_result'].includes(String(row.type))) return
    if (row.isMeta === true || row.isApiErrorMessage === true) return

    if (!baselineError) {
      const cwdCheck = inspectCwd(row.cwd, bindingCtx)
      if (!cwdCheck.ok && (bindingCtx.targetRoots.length > 0 || cwdCheck.baselineError === 'PROJECT_UNKNOWN')) {
        failBaseline(cwdCheck.baselineError, cwdCheck.cause)
        return
      }

      const session = asText(row.sessionId)
      if (!session || session.length > 512) {
        failBaseline('MISSING_ID', 'LEGACY_OR_OTHER')
        return
      }

      const rowChild = childFile || row.isSidechain === true || Boolean(parent) || Boolean(agent)
      const parentSessionId = rowChild ? (parent ?? session) : undefined
      if (rowChild && !agent && !(parent && parent !== session)) {
        failBaseline('PARENT_UNKNOWN', 'PARENT_UNKNOWN')
        return
      }

      const derivedId = rowChild && parentSessionId === session
        ? sha256(JSON.stringify(['subagent', session, agent]))
        : session
      const derivedKey = sha256(JSON.stringify(['qwen', derivedId]))
      if (sessionKey && sessionKey !== derivedKey) {
        failBaseline('MIXED_SESSION', 'LEGACY_OR_OTHER')
        return
      }
      sessionKey = derivedKey

      const pKey = parentSessionId ? sha256(JSON.stringify(['qwen', parentSessionId])) : undefined
      if (pKey && pKey === sessionKey) unknownParent = true
      if (hasRow && parentKey !== pKey) unknownParent = true
      else if (!hasRow) parentKey = pKey
      hasRow = true

      const isSummary = row.type === 'summary' || row.isCompactSummary === true || row.provenance === 'summary'
      const isResumed = row.isResume === true || row.provenance === 'resume' || row.provenance === 'history'
      const isQuoted = row.isQuote === true || row.provenance === 'quote'
      const isUser = row.type === 'user'

      if (!isSummary && !isResumed && !isQuoted && row.type !== 'tool_result') {
        const validRole = isUser ? message.role === 'user' : (message.role === 'assistant' || message.role === 'model')
        if (!validRole) {
          failBaseline('UNSUPPORTED_ROLE', 'LEGACY_OR_OTHER')
          return
        }
      }

      const single = isSummary ? (asText(row.summary) ?? asText(message.content)) : asText(message.content)
      const pieces = []
      if (single) pieces.push({ body: single })
      for (const part of parts) {
        if (part.thought || part.type === 'thinking' || part.type === 'redacted_thinking') continue
        if (part.type === 'tool_use' || part.functionCall) pieces.push({ call: true })
        else if (part.type === 'tool_result' || part.functionResponse) pieces.push({ result: true })
        else if (row.type !== 'tool_result' && (part.type === 'text' || !part.type) && asText(part.text)) {
          pieces.push({ body: asText(part.text) })
        }
      }

      if (!pieces.length) {
        if ((isUser && !isSummary && !isResumed && !isQuoted) ||
            (row.type === 'assistant' && message.stop_reason !== 'end_turn')) {
          finished = false
        }
        return
      }

      const hasResultPiece = pieces.some(pc => pc.result) || row.provenance === 'tool_result'
      const ts = asText(row.timestamp)
      const rowUuid = asText(row.uuid)
      for (let i = 0; i < pieces.length; i++) {
        const pc = pieces[i]
        if (pc.call || pc.result) {
          if (!ts || !Number.isFinite(Date.parse(ts))) {
            failBaseline('MISSING_TIME', 'LEGACY_OR_OTHER')
            return
          }
          const eid = rowUuid ? (i ? `${rowUuid}:${i}` : rowUuid) : undefined
          if (eid) {
            const d = sha256(JSON.stringify(['tool', ts, eid, pc.call ? 'call' : 'res']))
            const prev = seenEventDigests.get(eid)
            if (prev && prev !== d) { failBaseline('EVENT_CONFLICT', 'LEGACY_OR_OTHER'); return }
            if (prev) continue
            seenEventDigests.set(eid, d)
          }
          eventsCount++
        } else if (!hasResultPiece && row.type !== 'tool_result' && pc.body) {
          if (INJECTED_HOST_CONTEXT_RE.test(pc.body)) continue
          if (!ts || !Number.isFinite(Date.parse(ts))) {
            failBaseline('MISSING_TIME', 'LEGACY_OR_OTHER')
            return
          }
          const eid = rowUuid ? (i ? `${rowUuid}:${i}` : rowUuid) : undefined
          if (eid) {
            const d = sha256(JSON.stringify(['msg', ts, eid, pc.body]))
            const prev = seenEventDigests.get(eid)
            if (prev && prev !== d) { failBaseline('EVENT_CONFLICT', 'LEGACY_OR_OTHER'); return }
            if (prev) continue
            seenEventDigests.set(eid, d)
          }
          eventsCount++
        }
      }

      finished = row.type === 'assistant' && (
        message.stop_reason === 'end_turn' ||
        (pieces.some(pc => pc.body) && !pieces.some(pc => pc.call))
      )
    }
  })

  if (!streamResult.ok && streamResult.errorCode) {
    failBaseline(
      streamResult.errorCode,
      streamResult.errorCode === 'SOURCE_TOO_LARGE' ? 'SOURCE_TOO_LARGE' : 'PARSE_ERROR'
    )
  }

  const finalSource = childDetected ? 'qwen_subagents' : 'qwen'
  let baselineVerdict
  let observedCause

  if (baselineError) {
    baselineVerdict = baselineError === 'PROJECT_MISMATCH'
      ? 'excluded:PROJECT_MISMATCH'
      : `held:${baselineError}`
    observedCause = baselineCause ?? 'LEGACY_OR_OTHER'
  } else if (!sessionKey || eventsCount === 0) {
    baselineVerdict = 'held:NO_PUBLIC_EVENTS'
    observedCause = 'NO_PUBLIC_EVENTS'
  } else if (unknownParent) {
    baselineVerdict = 'held:PARENT_UNKNOWN'
    observedCause = 'PARENT_UNKNOWN'
  } else if (!finished || streamResult.pendingBytes > 0) {
    baselineVerdict = 'partial:INCOMPLETE_TURN'
    observedCause = streamResult.pendingBytes > 0
      ? 'INCOMPLETE_TURN_PENDING_BYTES'
      : 'INCOMPLETE_TURN_AWAITING_MODEL_TEXT'
  } else if (bindingCtx.targetRoots.length === 0) {
    baselineVerdict = 'unattributed:NO_BINDING_ROOT'
    observedCause = 'NO_BINDING_ROOT_CONFIGURED'
  } else {
    baselineVerdict = 'synced'
    observedCause = 'OK_SYNCABLE'
  }

  return {
    source: finalSource,
    isSubagent: childDetected,
    baselineVerdict,
    observedCause,
    recommendedAction: qwenActionForCause(baselineVerdict, observedCause),
    readBytes: streamResult.readBytes,
    structural
  }
}

async function auditQwen(qwenDirs, bindingCtx, matrix) {
  const report = {
    configured: qwenDirs.length > 0,
    roots_configured: qwenDirs.length,
    subagents_status: 'NOT_OBSERVED',
    stage1_metadata: {
      total_files: 0,
      symlink_or_junction_blocked: 0,
      unsafe_entries: 0,
      read_errors: 0,
      subagents_dirs_found: 0,
      extensions: {},
      size_buckets: {}
    },
    stage2_structural: {
      bytes_read_total: 0,
      main_files: 0,
      subagent_files: 0,
      verdicts: {},
      observed_causes: {},
      row_types: {},
      message_roles: {},
      provenance: {},
      stop_reasons: {},
      parts_stats: {
        rows_with_parts: 0,
        text_parts: 0,
        thought_parts: 0,
        functionCall_parts: 0,
        functionResponse_parts: 0,
        tool_use_parts: 0,
        tool_result_parts: 0,
        inlineData_parts: 0,
        other_part_entries: 0
      },
      row_keys: {},
      unknown_row_key_count: 0
    },
    baseline_comparison: {
      baseline_synced_ref: BASELINE_REFERENCE.qwen_synced,
      observed_synced: 0,
      delta_synced: -BASELINE_REFERENCE.qwen_synced,
      observed_held: 0,
      observed_partial: 0,
      observed_excluded: 0
    }
  }

  const seenFiles = new Set()

  for (const dir of qwenDirs) {
    const walk = safeWalkRoot(dir, bindingCtx.moonmemStore)
    report.stage1_metadata.symlink_or_junction_blocked += walk.symlink_or_junction_blocked
    report.stage1_metadata.unsafe_entries += walk.unsafe_entries
    report.stage1_metadata.read_errors += walk.read_errors
    report.stage1_metadata.subagents_dirs_found += walk.subagents_dirs_found

    for (const fileEntry of walk.files) {
      const key = normPath(fileEntry.path)
      if (seenFiles.has(key)) continue
      seenFiles.add(key)

      report.stage1_metadata.total_files++
      inc(report.stage1_metadata.extensions, fileEntry.extension)
      inc(report.stage1_metadata.size_buckets, sizeBucket(fileEntry.bytes))

      const inSubagents = /[\\/]subagents[\\/]/i.test(fileEntry.path)
      const defaultSource = inSubagents ? 'qwen_subagents' : 'qwen'

      if (fileEntry.unsafeReason) {
        const verdict = `held:${fileEntry.unsafeReason}`
        const cause = fileEntry.unsafeReason === 'UNSAFE_SOURCE' ? 'UNSAFE_SOURCE' : 'LEGACY_OR_OTHER'
        inc(report.stage2_structural.verdicts, verdict)
        inc(report.stage2_structural.observed_causes, cause)
        report.baseline_comparison.observed_held++
        matrix.record('qwen', defaultSource, verdict, cause, 'hold_unrecoverable')
        continue
      }

      if (fileEntry.extension !== '.jsonl') {
        inc(report.stage2_structural.verdicts, 'held:UNSUPPORTED_FORMAT')
        inc(report.stage2_structural.observed_causes, 'UNSUPPORTED_FORMAT')
        report.baseline_comparison.observed_held++
        matrix.record('qwen', defaultSource, 'held:UNSUPPORTED_FORMAT', 'UNSUPPORTED_FORMAT', 'review_unknown_format')
        continue
      }

      const res = await analyzeQwenJsonl(fileEntry, bindingCtx)
      report.stage2_structural.bytes_read_total += res.readBytes
      if (res.isSubagent) report.stage2_structural.subagent_files++
      else report.stage2_structural.main_files++

      inc(report.stage2_structural.verdicts, res.baselineVerdict)
      inc(report.stage2_structural.observed_causes, res.observedCause)
      matrix.record('qwen', res.source, res.baselineVerdict, res.observedCause, res.recommendedAction)

      if (res.baselineVerdict === 'synced') report.baseline_comparison.observed_synced++
      else if (res.baselineVerdict.startsWith('held:')) report.baseline_comparison.observed_held++
      else if (res.baselineVerdict.startsWith('partial:')) report.baseline_comparison.observed_partial++
      else if (res.baselineVerdict.startsWith('excluded:')) report.baseline_comparison.observed_excluded++

      if (res.structural) {
        for (const [k, v] of Object.entries(res.structural.rowTypes)) inc(report.stage2_structural.row_types, k, v)
        for (const [k, v] of Object.entries(res.structural.messageRoles)) inc(report.stage2_structural.message_roles, k, v)
        for (const [k, v] of Object.entries(res.structural.provenance)) inc(report.stage2_structural.provenance, k, v)
        for (const [k, v] of Object.entries(res.structural.stopReasons)) inc(report.stage2_structural.stop_reasons, k, v)
        for (const [k, v] of Object.entries(res.structural.rowKeys)) inc(report.stage2_structural.row_keys, k, v)
        report.stage2_structural.unknown_row_key_count += res.structural.unknownRowKeys.count
        for (const [k, v] of Object.entries(res.structural.partsStats)) {
          report.stage2_structural.parts_stats[k] += v
        }
      }
    }
  }

  report.subagents_status = report.stage2_structural.subagent_files > 0 ? 'OBSERVED' : 'NOT_OBSERVED'
  report.baseline_comparison.delta_synced =
    report.baseline_comparison.observed_synced - BASELINE_REFERENCE.qwen_synced

  report.stage1_metadata.extensions = sortedRecord(report.stage1_metadata.extensions)
  report.stage1_metadata.size_buckets = sortedRecord(report.stage1_metadata.size_buckets)
  report.stage2_structural.verdicts = sortedRecord(report.stage2_structural.verdicts)
  report.stage2_structural.observed_causes = sortedRecord(report.stage2_structural.observed_causes)
  report.stage2_structural.row_types = sortedRecord(report.stage2_structural.row_types)
  report.stage2_structural.message_roles = sortedRecord(report.stage2_structural.message_roles)
  report.stage2_structural.provenance = sortedRecord(report.stage2_structural.provenance)
  report.stage2_structural.stop_reasons = sortedRecord(report.stage2_structural.stop_reasons)
  report.stage2_structural.row_keys = sortedRecord(report.stage2_structural.row_keys)

  return report
}

// ---------------------------------------------------------------------------
// Scope Manifest Loader & Main Audit Runner
// ---------------------------------------------------------------------------

function mergeScopeManifest(options) {
  if (!options.scopeManifest) return
  const loaded = readJsonSafe(options.scopeManifest, MAX_MANIFEST_BYTES)
  if (!loaded.ok || !Array.isArray(loaded.data)) {
    throw new AuditFault('INVALID_SCOPE_MANIFEST')
  }
  for (const entry of loaded.data) {
    if (!entry || typeof entry !== 'object' || typeof entry.root !== 'string') continue
    switch (entry.source) {
      case 'codex':
        options.codexDirs.push(entry.root)
        break
      case 'codex_archive':
        options.codexArchiveDirs.push(entry.root)
        break
      case 'claude':
        options.claudeDirs.push(entry.root)
        break
      case 'qwen':
        options.qwenDirs.push(entry.root)
        break
      case 'agy_cli':
        options.agyCliDirs.push(entry.root)
        break
      case 'agy_app':
        options.agyAppDirs.push(entry.root)
        break
      default:
        break
    }
  }
}

export async function runAudit(rawOptions = {}) {
  const options = {
    codexDirs: [...(rawOptions.codexDirs ?? [])],
    codexArchiveDirs: [...(rawOptions.codexArchiveDirs ?? [])],
    claudeDirs: [...(rawOptions.claudeDirs ?? [])],
    agyAppDirs: [...(rawOptions.agyAppDirs ?? [])],
    agyCliDirs: [...(rawOptions.agyCliDirs ?? [])],
    agyManifest: rawOptions.agyManifest ?? null,
    qwenDirs: [...(rawOptions.qwenDirs ?? [])],
    bindingRoots: [...(rawOptions.bindingRoots ?? [])],
    bindingsFile: rawOptions.bindingsFile ?? null,
    moonmemHome: rawOptions.moonmemHome ?? null,
    scopeManifest: rawOptions.scopeManifest ?? null
  }

  mergeScopeManifest(options)

  const bindingCtx = loadBindingContext(options)
  const agyManifests = [options.agyManifest, options.scopeManifest].filter(Boolean)
  const agyApprovals = loadAgyApprovalManifest(agyManifests)
  const matrix = createMatrixCollector()

  const codex = await auditCodex(options.codexDirs, options.codexArchiveDirs, bindingCtx, matrix)
  const claude = await auditClaude(options.claudeDirs, bindingCtx, matrix)
  const agy_cli = await auditAgySource('agy_cli', options.agyCliDirs, agyApprovals.agy_cli, bindingCtx, matrix)
  const agy_app = await auditAgySource('agy_app', options.agyAppDirs, agyApprovals.agy_app, bindingCtx, matrix)
  const qwen = await auditQwen(options.qwenDirs, bindingCtx, matrix)

  const report = {
    schema_version: 1,
    audit_mode: 'read_only_4stage',
    baseline_commit: '0fb15ae',
    hosts_configured: {
      codex: options.codexDirs.length > 0,
      codex_archive: options.codexArchiveDirs.length > 0,
      claude: options.claudeDirs.length > 0,
      agy_cli: options.agyCliDirs.length > 0,
      agy_app: options.agyAppDirs.length > 0,
      qwen: options.qwenDirs.length > 0
    },
    binding_context: {
      configured_roots_count: bindingCtx.targetRoots.length,
      bindings_file_loaded: bindingCtx.bindingsFileLoaded,
      bindings_loaded_count: bindingCtx.bindingsLoadedCount,
      sibling_worktrees_detected: bindingCtx.activeSiblingNorms.size,
      approved_siblings_detected: bindingCtx.approvedSiblingNorms.size,
      historical_target_roots_count: bindingCtx.historicalTargetNorms.size
    },
    baseline_reference: BASELINE_REFERENCE,
    hosts: {
      codex,
      claude,
      agy: {
        agy_cli,
        agy_app
      },
      qwen
    },
    classification_matrix: matrix.toArray(),
    sanitization_self_check: {
      ok: true,
      violation_count: 0
    }
  }

  const serialized = JSON.stringify(report)
  const check = checkSanitizedText(serialized)
  if (!check.ok) {
    throw new AuditFault('SELF_SANITIZE_CHECK_FAILED')
  }

  return report
}

// ---------------------------------------------------------------------------
// CLI Argument Parsing & Entrypoint
// ---------------------------------------------------------------------------

function splitEnvPaths(value) {
  if (!value) return []
  return value.split(process.platform === 'win32' ? ';' : ':').map(s => s.trim()).filter(Boolean)
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    codexDirs: splitEnvPaths(env.AUDIT_CODEX_DIR),
    codexArchiveDirs: splitEnvPaths(env.AUDIT_CODEX_ARCHIVE_DIR),
    claudeDirs: splitEnvPaths(env.AUDIT_CLAUDE_DIR),
    agyAppDirs: splitEnvPaths(env.AUDIT_AGY_APP_DIR),
    agyCliDirs: splitEnvPaths(env.AUDIT_AGY_CLI_DIR),
    agyManifest: env.AUDIT_AGY_MANIFEST || null,
    qwenDirs: splitEnvPaths(env.AUDIT_QWEN_DIR),
    bindingRoots: splitEnvPaths(env.AUDIT_BINDING_ROOT),
    bindingsFile: env.AUDIT_BINDINGS_FILE || null,
    moonmemHome: env.AUDIT_MOONMEM_HOME || null,
    scopeManifest: env.AUDIT_SCOPE_MANIFEST || null,
    json: false,
    checkSanitized: null,
    help: false
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new AuditFault('MISSING_FLAG_VALUE')
      return argv[++i]
    }
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true
        break
      case '--json':
        opts.json = true
        break
      case '--codex-dir':
        opts.codexDirs.push(next())
        break
      case '--codex-archive-dir':
        opts.codexArchiveDirs.push(next())
        break
      case '--claude-dir':
        opts.claudeDirs.push(next())
        break
      case '--agy-app-dir':
        opts.agyAppDirs.push(next())
        break
      case '--agy-cli-dir':
        opts.agyCliDirs.push(next())
        break
      case '--agy-manifest':
        opts.agyManifest = next()
        break
      case '--qwen-dir':
        opts.qwenDirs.push(next())
        break
      case '--binding-root':
        opts.bindingRoots.push(next())
        break
      case '--bindings-file':
        opts.bindingsFile = next()
        break
      case '--moonmem-home':
        opts.moonmemHome = next()
        break
      case '--scope-manifest':
        opts.scopeManifest = next()
        break
      case '--check-sanitized':
        opts.checkSanitized = next()
        break
      default:
        throw new AuditFault('UNKNOWN_FLAG')
    }
  }

  return opts
}

export function formatHelp() {
  return [
    'Usage: node research/session-format-audit.mjs [options]',
    '',
    'Read-only 4-stage privacy-safe session format auditor for Codex, Claude Code, AGY, and Qwen.',
    'All paths must be supplied explicitly via CLI flags or AUDIT_* environment variables.',
    '',
    'Host directory options (repeatable):',
    '  --codex-dir <dir>           Codex active sessions root (env: AUDIT_CODEX_DIR)',
    '  --codex-archive-dir <dir>   Codex archived sessions root (env: AUDIT_CODEX_ARCHIVE_DIR)',
    '  --claude-dir <dir>          Claude Code sessions root (env: AUDIT_CLAUDE_DIR)',
    '  --agy-app-dir <dir>         AGY App brain/product root (env: AUDIT_AGY_APP_DIR)',
    '  --agy-cli-dir <dir>         AGY CLI brain/product root (env: AUDIT_AGY_CLI_DIR)',
    '  --agy-manifest <file>       AGY v2 conversation approval manifest JSON (env: AUDIT_AGY_MANIFEST)',
    '  --qwen-dir <dir>            Qwen Code sessions root (env: AUDIT_QWEN_DIR)',
    '',
    'Attribution & scope options (read-only):',
    '  --binding-root <dir>        Target project checkout root (repeatable; env: AUDIT_BINDING_ROOT)',
    '  --bindings-file <file>      Read-only bindings.json path (env: AUDIT_BINDINGS_FILE)',
    '  --moonmem-home <dir>        Read-only Moonmem data home (env: AUDIT_MOONMEM_HOME)',
    '  --scope-manifest <file>     Moonmem scope manifest JSON array (env: AUDIT_SCOPE_MANIFEST)',
    '',
    'Output & validation options:',
    '  --json                      Emit anonymized JSON report to stdout',
    '  --check-sanitized <file>    Validate file (or "-" for stdin) for zero paths/UUIDs/PII',
    '  --help, -h                  Show this help message'
  ].join('\n')
}

function formatSummaryText(report) {
  const lines = [
    '=== Session Format Audit (Read-Only 4-Stage, Baseline 0fb15ae) ===',
    `Configured hosts: codex=${report.hosts_configured.codex}, codex_archive=${report.hosts_configured.codex_archive}, claude=${report.hosts_configured.claude}, agy_cli=${report.hosts_configured.agy_cli}, agy_app=${report.hosts_configured.agy_app}, qwen=${report.hosts_configured.qwen}`,
    `Binding context: roots=${report.binding_context.configured_roots_count}, bindings_loaded=${report.binding_context.bindings_loaded_count}, active_siblings=${report.binding_context.sibling_worktrees_detected} (approved=${report.binding_context.approved_siblings_detected})`,
    '',
    `[Codex] files=${report.hosts.codex.stage1_metadata.total_files}, held=${report.hosts.codex.baseline_comparison.observed_held} (ref=${BASELINE_REFERENCE.codex_held}, delta=${report.hosts.codex.baseline_comparison.delta_held}), partial=${report.hosts.codex.baseline_comparison.observed_partial}, excluded=${report.hosts.codex.baseline_comparison.observed_excluded}, synced=${report.hosts.codex.baseline_comparison.observed_synced}`,
    `[Claude] files=${report.hosts.claude.stage1_metadata.total_files}, held=${report.hosts.claude.baseline_comparison.observed_held} (ref=${BASELINE_REFERENCE.claude_held}, delta=${report.hosts.claude.baseline_comparison.delta_held}), incomplete=${report.hosts.claude.baseline_comparison.observed_incomplete} (ref=${BASELINE_REFERENCE.claude_incomplete}, delta=${report.hosts.claude.baseline_comparison.delta_incomplete}), excluded=${report.hosts.claude.baseline_comparison.observed_excluded}, synced=${report.hosts.claude.baseline_comparison.observed_synced}`,
    `[AGY CLI] transcripts=${report.hosts.agy.agy_cli.stage1_metadata.transcript_jsonl_files}, authorized_inspected=${report.hosts.agy.agy_cli.stage2_structural.authorized_files_inspected}, skipped_zero_bytes=${report.hosts.agy.agy_cli.stage2_structural.unauthorized_files_skipped_zero_bytes}, status=${report.hosts.agy.agy_cli.compatibility_status}`,
    `[AGY App] transcripts=${report.hosts.agy.agy_app.stage1_metadata.transcript_jsonl_files}, authorized_inspected=${report.hosts.agy.agy_app.stage2_structural.authorized_files_inspected}, skipped_zero_bytes=${report.hosts.agy.agy_app.stage2_structural.unauthorized_files_skipped_zero_bytes}, status=${report.hosts.agy.agy_app.compatibility_status}`,
    `[Qwen] files=${report.hosts.qwen.stage1_metadata.total_files}, synced=${report.hosts.qwen.baseline_comparison.observed_synced} (ref=${BASELINE_REFERENCE.qwen_synced}, delta=${report.hosts.qwen.baseline_comparison.delta_synced}), subagents=${report.hosts.qwen.subagents_status}`,
    '',
    `3-axis matrix rows: ${report.classification_matrix.length}`,
    `Sanitization self-check: ok=${report.sanitization_self_check.ok}, violations=${report.sanitization_self_check.violation_count}`
  ]
  return lines.join('\n')
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write(formatHelp() + '\n')
      return
    }
    if (opts.checkSanitized !== null) {
      const result = checkSanitizedFile(opts.checkSanitized)
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      if (!result.ok) process.exitCode = 1
      return
    }
    const report = await runAudit(opts)
    const output = opts.json
      ? JSON.stringify(report, null, 2)
      : formatSummaryText(report)
    const finalCheck = checkSanitizedText(output)
    if (!finalCheck.ok) {
      process.stderr.write(JSON.stringify({ ok: false, error: 'SELF_SANITIZE_CHECK_FAILED' }) + '\n')
      process.exitCode = 2
      return
    }
    process.stdout.write(output + '\n')
  } catch (err) {
    const code = err instanceof AuditFault ? err.code : 'AUDIT_FAILED'
    process.stderr.write(JSON.stringify({ ok: false, error: code }) + '\n')
    process.exitCode = 1
  }
}

const isDirectRun = process.argv[1] &&
  samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url))

if (isDirectRun) {
  await main()
}
