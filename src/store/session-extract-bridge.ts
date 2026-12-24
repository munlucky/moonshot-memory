import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { inputDigest } from '../domain/records.js'
import { normalizeClaim, propose } from '../domain/knowledge.js'
import { currentRules } from '../retrieval/standing-rules.js'
import { withQuery } from './recall-index.js'
import {
  EXTRACT_SYSTEM_PROMPT,
  serializeSessionsForExtraction,
  verifyExtractedKnowledge,
  type KnownKnowledge,
  type RawSession,
  type VerifiedKnowledge
} from '../domain/session-extract.js'
import { home, type Binding } from './bindings.js'
import type { Note } from '../domain/records.js'
import { stage } from './files.js'
import { withProject } from './project.js'
import { sessionStatus, showSession } from './sessions.js'

export type ExtractHost = 'claude' | 'codex'

export type ExtractBridgeOptions = {
  maxSessions?: number
  maxAssistantChars?: number
  taskId?: string
  apply?: boolean
}

export type HostExecResult = {
  ok: boolean
  limit: boolean
  text: string
  cost_usd: number
  reason?: string
}

export type HostExtractorFn = (host: ExtractHost, systemPrompt: string, transcript: string, cwd: string) => HostExecResult

// PowerShell/cmd/bash-safe SessionStart hook config (never starts with a quoted executable path).
export function buildSessionStartHookConfig(host: ExtractHost, cliPath: string) {
  const safeCli = cliPath.replaceAll('\\', '/')
  const command = `node "${safeCli}" hook-context --host ${host}`
  return {
    host,
    command,
    config: {
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command
              }
            ]
          }
        ]
      }
    }
  }
}

// Reads stored, masked/clear session events from the project's SQLite/segment store
// into RawSession[] for extraction and deterministic grounding verification.
export function loadStoredSessionsForExtraction(
  binding: Binding,
  opts: { maxSessions?: number; maxAssistantChars?: number } = {}
): RawSession[] {
  const maxSessions = opts.maxSessions ?? 60
  const maxAssistantChars = opts.maxAssistantChars ?? 400
  if (!existsSync(join(home(), 'projects', binding.project_id, 'sessions'))) return []
  // Session keys are hashes, so their order says nothing about time. Read each session's
  // last event, take the most recent ones and hand them over oldest first.
  const list = sessionStatus(binding).sessions.map(row => {
    const key = String(row.session_key)
    const last = showSession(binding, key, Math.max(0, Number(row.events) - 1), 1).events.at(-1)
    return { key, at: String(last?.observed_at ?? '') }
  }).sort((a, b) => b.at.localeCompare(a.at) || b.key.localeCompare(a.key))
  const sessions: RawSession[] = []

  for (const { key, at } of list) {
    if (sessions.length >= maxSessions) break
    const events: RawSession['events'] = []
    let from = 0
    while (true) {
      const page = showSession(binding, key, from, 100)
      page.events.forEach((e, i) => {
        if (e.masking !== 'clear' && e.masking !== 'masked') return
        if (!e.body) return
        const role = e.role === 'user' ? 'user' : e.role === 'assistant' ? 'assistant' : 'tool'
        events.push({ role, seq: from + i, body: role === 'user' ? e.body : e.body.slice(0, maxAssistantChars) })
      })
      if (!page.more || page.events.length === 0) break
      from += page.events.length
    }
    // Only what the user said can become knowledge. Withheld or tool-only sessions must not use up the limit.
    if (events.some(e => e.role === 'user')) sessions.push({ id: key, date: at.slice(0, 10), events })
  }
  return sessions.reverse()
}

// Approved user rules can be replaced by ID. Everything else already proposed, waiting or
// rejected is listed without one, so a second run neither repeats nor revives it.
export function knownKnowledge(binding: Binding): KnownKnowledge[] {
  const approved = withQuery(binding, p => currentRules(p).rules)
  const texts = new Set(approved.map(r => normalizeClaim(r.text)))
  const other = withProject(binding, p => [...p.entries.values()].flatMap(({ record }) =>
    record.kind === 'note' && !texts.has(normalizeClaim(record.claim)) ? [record] : []))
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at)).slice(-100)
  return [...approved, ...other.map(r => ({ text: normalizeClaim(r.claim) }))]
}

export function serializeStoredSessions(binding: Binding, opts: ExtractBridgeOptions = {}) {
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  return {
    sessions: sessions.length,
    prompt: EXTRACT_SYSTEM_PROMPT,
    transcript: serializeSessionsForExtraction(sessions, knownKnowledge(binding))
  }
}

// The reason is what a later reader needs to judge whether the rule still holds.
function claimText({ claim, reason }: VerifiedKnowledge): string {
  if (!reason || reason.length > 200 || claim.includes(reason)) return claim
  return `${claim} (${/[가-힣]/.test(claim) ? '이유' : 'reason'}: ${reason})`
}

export function verifyAndApplyExtracted(
  binding: Binding,
  candidates: unknown,
  opts: ExtractBridgeOptions = {}
): {
  sessions: number
  verified: VerifiedKnowledge[]
  proposals: Array<{ proposal_id: string; claim: string; type: string }>
} {
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  const known = knownKnowledge(binding)
  const said = new Set(known.map(k => normalizeClaim(k.text)))
  const verified = verifyExtractedKnowledge(candidates, sessions, known).filter(item => !said.has(normalizeClaim(claimText(item))))
  const proposals: Array<{ proposal_id: string; claim: string; type: string }> = []

  if (opts.apply && verified.length) {
    const taskId = opts.taskId ?? 'session-extract'
    const hosts = new Map(sessionStatus(binding).sessions.map(r => [String(r.session_key), r.host as EventHost]))
    withProject(binding, p => {
      for (const item of verified) {
        const request_id = 'ext-' + inputDigest('extract-propose', [taskId, item.type, claimText(item), item.source]).slice(0, 24)
        const res = propose(p, {
          task_id: taskId,
          request_id,
          kind: item.replaces ? 'correction' : item.type === 'choice' ? 'decision' : 'preference',
          basis: 'user_statement',
          claim: claimText(item),
          ...(item.replaces && { target_id: item.replaces }),
          evidence_ids: [],
          // Opens with: moonmem session show SESSION_ID --from N
          event: { host: hosts.get(item.source.session_id)!, session_id: item.source.session_id, event_id: `seq-${item.source.seq ?? 0}` }
        })
        proposals.push({ proposal_id: res.proposal_id, claim: item.claim, type: item.type })
      }
    })
  }

  return { sessions: sessions.length, verified, proposals }
}

function parseJsonArray(text: string): unknown[] {
  const m = text.match(/\[[\s\S]*\]/)
  if (!m) return []
  try {
    const parsed = JSON.parse(m[0])
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function defaultExecHost(host: ExtractHost, systemPrompt: string, transcript: string, cwd: string): HostExecResult {
  const env = { ...process.env }
  delete env.CLAUDECODE
  delete env.CLAUDE_CODE_ENTRYPOINT

  if (host === 'claude') {
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
    const r = spawnSync('claude', [
      '-p', 'Extract durable project knowledge from the sessions provided on stdin.',
      '--no-session-persistence',
      '--tools', '',
      '--setting-sources', 'project',
      '--model', 'sonnet',
      '--output-format', 'stream-json',
      '--verbose',
      '--append-system-prompt', systemPrompt
    ], { cwd, env, encoding: 'utf8', input: transcript, timeout: 300000 })

    const out = (r.stdout ?? '') + '\n' + (r.stderr ?? '')
    const lines = out.split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
    const end = lines.filter(l => l.type === 'result').at(-1)
    const text = String(end?.result ?? out.slice(-300))
    const isLimit = /hit your limit|rate.?limit|usage.?limit|overloaded|resets \d/i.test(text)
    if (r.status !== 0 || !end || end.is_error || isLimit) {
      return { ok: false, limit: isLimit, text: '', cost_usd: end?.total_cost_usd ?? 0, reason: text.slice(0, 240) }
    }
    return { ok: true, limit: false, text, cost_usd: end.total_cost_usd ?? 0 }
  }

  // Codex local CLI (read-only, ephemeral, no hook trust bypass)
  const appData = process.env.APPDATA ?? ''
  const codexJs = appData ? join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js') : ''
  const useNode = Boolean(codexJs && existsSync(codexJs))
  const cmd = useNode ? process.execPath : (process.platform === 'win32' ? 'codex.cmd' : 'codex')
  const baseArgs = useNode ? [codexJs] : []
  const args = [
    ...baseArgs,
    'exec',
    '--ephemeral',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--json',
    '-C', cwd,
    '-s', 'read-only',
    '-m', 'gpt-6.3-astra',
    '--effort', 'low',
    '--disable', 'memories',
    '-c', `developer_instructions=${JSON.stringify(systemPrompt)}`,
    '-'
  ]
  const r = spawnSync(cmd, args, {
    cwd, env, encoding: 'utf8',
    input: 'Extract durable project knowledge from these sessions:\n\n' + transcript,
    timeout: 300000
  })
  const out = (r.stdout ?? '') + '\n' + (r.stderr ?? '')
  const lines = out.split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
  const isLimit = /usage limit|rate.?limit|try again at|exceeded.*quota|HTTP 429/i.test(out)
  const msgs = lines.filter(l => l.type === 'item.completed' && l.item?.type === 'agent_message').map(l => String(l.item.text ?? ''))
  const turn = lines.filter(l => l.type === 'turn.completed').at(-1)
  if (r.status !== 0 || isLimit || !turn) {
    return { ok: false, limit: isLimit, text: '', cost_usd: 0, reason: out.slice(-240) }
  }
  return { ok: true, limit: false, text: msgs.join('\n'), cost_usd: 0 }
}

export function runHostExtraction(
  binding: Binding,
  opts: ExtractBridgeOptions & { host?: ExtractHost; execHost?: HostExtractorFn } = {}
) {
  const host: ExtractHost = opts.host ?? 'claude'
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  if (!sessions.length) {
    return { host, ok: true, limit: false, sessions: 0, verified: [] as VerifiedKnowledge[], proposals: [] as Array<{ proposal_id: string; claim: string; type: string }>, cost_usd: 0 }
  }
  const transcript = serializeSessionsForExtraction(sessions, knownKnowledge(binding))
  const runner = opts.execHost ?? defaultExecHost
  const execRes = runner(host, EXTRACT_SYSTEM_PROMPT, transcript, binding.root)
  if (!execRes.ok) {
    return {
      host, ok: false, limit: execRes.limit, sessions: sessions.length,
      verified: [] as VerifiedKnowledge[], proposals: [] as Array<{ proposal_id: string; claim: string; type: string }>,
      cost_usd: execRes.cost_usd, reason: execRes.reason
    }
  }
  const candidates = parseJsonArray(execRes.text)
  const applied = verifyAndApplyExtracted(binding, candidates, { ...opts, apply: opts.apply ?? true })
  return {
    host, ok: true, limit: false,
    sessions: applied.sessions,
    verified: applied.verified,
    proposals: applied.proposals,
    cost_usd: execRes.cost_usd
  }
}

type EventHost = NonNullable<Note['event']>['host']

function watermarkPath(binding: Binding): string {
  return join(home(), 'projects', binding.project_id, 'extract-watermark.json')
}

export function computeSessionWatermark(binding: Binding): { count: number; fingerprint: string } {
  const sessionsDir = join(home(), 'projects', binding.project_id, 'sessions')
  if (!existsSync(sessionsDir)) {
    return {
      count: 0,
      fingerprint: inputDigest('extract-watermark', [binding.project_id, []])
    }
  }
  const rows = sessionStatus(binding).sessions
  const summary = rows.map(r => [String(r.session_key), Number(r.events)])
  return {
    count: rows.length,
    fingerprint: inputDigest('extract-watermark', [binding.project_id, summary])
  }
}

function readWatermark(binding: Binding): string | undefined {
  const path = watermarkPath(binding)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return typeof parsed?.fingerprint === 'string' ? parsed.fingerprint : undefined
  } catch {
    return undefined
  }
}

export function noteAutoExtract(binding: Binding) { markAttempt(binding) }

function writeWatermark(binding: Binding, fingerprint: string, host: ExtractHost, proposals: number) {
  const path = watermarkPath(binding)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const payload = JSON.stringify({
    schema_version: 1,
    project_id: binding.project_id,
    fingerprint,
    last_host: host,
    last_proposals: proposals,
    updated_at: new Date().toISOString()
  }) + '\n'
  renameSync(stage(path, payload), path)
}

// Each run sends up to 60 sessions to a model and spends the user's quota, so it is off until the
// user names the host: MOONSHOT_MEMORY_AUTO_EXTRACT=claude or codex.
export function autoExtractHost(): ExtractHost | undefined {
  const v = process.env.MOONSHOT_MEMORY_AUTO_EXTRACT
  return v === 'claude' || v === 'codex' ? v : undefined
}
const AUTO_INTERVAL_MS = 20 * 3600_000
export function autoExtractDue(binding: Binding, now = Date.now()): boolean {
  if (!autoExtractHost() || process.env.NODE_TEST_CONTEXT) return false
  try { return now - statSync(attemptPath(binding)).mtimeMs >= AUTO_INTERVAL_MS } catch { return true }
}
const attemptPath = (binding: Binding) => join(home(), 'projects', binding.project_id, 'extract-attempt')
// Failed runs count too: a limit must not be retried at every session start.
function markAttempt(binding: Binding) {
  mkdirSync(dirname(attemptPath(binding)), { recursive: true, mode: 0o700 })
  writeFileSync(attemptPath(binding), new Date().toISOString() + '\n', { mode: 0o600 })
}

// Watermarked extraction. A second host is used only when the caller lists it.
// Does nothing (0 LLM calls, $0) when no new sessions/events arrived since last run.
export function runAutoExtractIfChanged(
  binding: Binding,
  opts: ExtractBridgeOptions & { hosts?: ExtractHost[]; execHost?: HostExtractorFn } = {}
) {
  const wm = computeSessionWatermark(binding)
  if (wm.count === 0) {
    return { ran: false, skipped: 'empty' as const, sessions: 0, proposals: [] as Array<{ proposal_id: string; claim: string; type: string }> }
  }
  if (readWatermark(binding) === wm.fingerprint) {
    return { ran: false, skipped: 'unchanged' as const, sessions: wm.count, proposals: [] as Array<{ proposal_id: string; claim: string; type: string }> }
  }

  // One host by default. Falling back would hand one vendor's sessions to another.
  const hosts: ExtractHost[] = opts.hosts?.length ? opts.hosts : [autoExtractHost() ?? 'claude']
  let lastFail: ReturnType<typeof runHostExtraction> | undefined
  for (const host of hosts) {
    const res = runHostExtraction(binding, { ...opts, host, apply: opts.apply ?? true })
    if (res.ok) {
      if (opts.apply ?? true) writeWatermark(binding, wm.fingerprint, host, res.proposals.length)
      return { ran: true, ...res }
    }
    lastFail = res
    if (!res.limit) break
  }
  return {
    ran: true,
    ok: false,
    limit: lastFail?.limit ?? false,
    host: lastFail?.host ?? hosts[0]!,
    sessions: wm.count,
    verified: [] as VerifiedKnowledge[],
    proposals: [] as Array<{ proposal_id: string; claim: string; type: string }>,
    cost_usd: lastFail?.cost_usd ?? 0,
    reason: lastFail?.reason ?? 'extraction failed'
  }
}

// Fires detached background auto-extract only when new sessions exist (never blocks hook-context).
export function triggerBackgroundAutoExtract(binding: Binding, cliPath: string): boolean {
  if (!autoExtractDue(binding)) return false
  try {
    const wm = computeSessionWatermark(binding)
    if (wm.count === 0 || readWatermark(binding) === wm.fingerprint) return false
    markAttempt(binding)
    const child = spawn(process.execPath, [cliPath, 'extract', 'auto', '--json'], {
      cwd: binding.root,
      env: process.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    child.unref()
    return true
  } catch {
    return false
  }
}
