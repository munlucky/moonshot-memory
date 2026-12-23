import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { inputDigest } from '../domain/records.js'
import { propose } from '../domain/knowledge.js'
import {
  EXTRACT_SYSTEM_PROMPT,
  serializeSessionsForExtraction,
  verifyExtractedKnowledge,
  type RawSession,
  type VerifiedKnowledge
} from '../domain/session-extract.js'
import { home, type Binding } from './bindings.js'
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
  const command = `node "${safeCli}" hook-context`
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
  const status = sessionStatus(binding)
  const list = status.sessions.slice(-maxSessions)
  const sessions: RawSession[] = []

  for (const row of list) {
    const key = String(row.session_key)
    const events: RawSession['events'] = []
    let from = 0
    while (true) {
      const page = showSession(binding, key, from, 100)
      for (const e of page.events) {
        if (e.masking !== 'clear' && e.masking !== 'masked') continue
        if (!e.body) continue
        if (e.role === 'user') {
          events.push({ role: 'user', body: e.body })
        } else if (e.role === 'assistant') {
          events.push({ role: 'assistant', body: e.body.slice(0, maxAssistantChars) })
        } else {
          events.push({ role: 'tool', body: e.body.slice(0, maxAssistantChars) })
        }
      }
      if (!page.more || page.events.length === 0) break
      from += page.events.length
    }
    if (events.length) {
      sessions.push({ id: key.slice(0, 12), events })
    }
  }
  return sessions
}

export function serializeStoredSessions(binding: Binding, opts: ExtractBridgeOptions = {}) {
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  return {
    sessions: sessions.length,
    prompt: EXTRACT_SYSTEM_PROMPT,
    transcript: serializeSessionsForExtraction(sessions)
  }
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
  const verified = verifyExtractedKnowledge(candidates, sessions)
  const proposals: Array<{ proposal_id: string; claim: string; type: string }> = []

  if (opts.apply && verified.length) {
    const taskId = opts.taskId ?? 'session-extract'
    withProject(binding, p => {
      for (const item of verified) {
        const request_id = 'ext-' + inputDigest('extract-propose', [taskId, item.type, item.claim]).slice(0, 24)
        const res = propose(p, {
          task_id: taskId,
          request_id,
          kind: item.type === 'choice' ? 'decision' : 'preference',
          basis: 'user_statement',
          claim: item.claim,
          evidence_ids: []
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
    ], { cwd, env, encoding: 'utf8', input: transcript, timeout: 120000 })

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
    timeout: 120000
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
  const transcript = serializeSessionsForExtraction(sessions)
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

// Zero-manual watermarked extraction with automatic Claude -> Codex fallback on rate limit.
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

  const hosts: ExtractHost[] = opts.hosts?.length ? opts.hosts : ['claude', 'codex']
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
  if (process.env.MOONSHOT_MEMORY_AUTO_EXTRACT === '0' || process.env.NODE_TEST_CONTEXT) return false
  try {
    const wm = computeSessionWatermark(binding)
    if (wm.count === 0 || readWatermark(binding) === wm.fingerprint) return false
    const child = spawn(process.execPath, [cliPath, 'extract', 'auto', '--json'], {
      cwd: binding.root,
      env: { ...process.env, MOONSHOT_MEMORY_AUTO_EXTRACT: '0' },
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
