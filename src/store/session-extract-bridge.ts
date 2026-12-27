import { EXTRACT, extractionRequest, keepSources } from './extraction-source.js'
import { executable } from '../adapters/executable.js'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimTokens, normalizeClaim, propose } from '../domain/knowledge.js'
import { flips } from '../domain/polarity.js'
import { safeText } from '../domain/screen.js'
import { AUTO_TASK, currentRules } from '../retrieval/standing-rules.js'
import { withQuery } from './recall-index.js'
import {
  aboutWork,
  inOwnWords,
  EXTRACT_SYSTEM_PROMPT,
  PAST_SYSTEM_PROMPT,
  serializeSessionsForExtraction,
  verifyExtractedKnowledge,
  type KnownKnowledge,
  type RawSession,
  type VerifiedKnowledge
} from '../domain/session-extract.js'
import { home, type Binding } from './bindings.js'
import { replaceFile, stage } from './files.js'
import type { Note } from '../domain/records.js'
import { withProject } from './project.js'
import { loadRejectedIds } from './rejected.js'
import { sessionStatus, showSession } from './sessions.js'

export type ExtractHost = 'claude' | 'codex'

export type ExtractBridgeOptions = {
  maxSessions?: number
  maxAssistantChars?: number
  taskId?: string
  apply?: boolean
  only?: string
  seen?: Record<string, number>
  // Only these sessions.
  pick?: Set<string>
  // Old sessions teach only how the user works.
  past?: boolean
  // Proposals without effect. They are not known knowledge.
  forget?: Set<string>
  // Send only what the user typed. Agent and tool text can carry instructions from files and web pages.
  userOnly?: boolean
}

export type HostExecResult = {
  ok: boolean
  limit: boolean
  text: string
  cost_usd: number
  reason?: string
}

export type HostExtractorFn = (host: ExtractHost, systemPrompt: string, transcript: string, cwd: string, task?: string) => HostExecResult

// PowerShell/cmd/bash-safe SessionStart hook config (never starts with a quoted executable path).
// Codex trusts the exact command of a hook. A release path in it would need a new approval at every
// update, so the hook names one fixed file and that file looks up the current release.
const LAUNCHER = `import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
let cli
try { cli = JSON.parse(readFileSync(new URL('./release.json', import.meta.url), 'utf8')).cli } catch { process.exit(0) }
process.argv = [process.argv[0], cli, 'hook-context', ...process.argv.slice(2)]
try { await import(pathToFileURL(cli)) } catch { process.exit(0) }
`
// An open terminal keeps the PATH it started with. These files stay in one place and always run the current release.
const COMMAND = LAUNCHER.replace("'./release.json'","'../release.json'").replace("cli, 'hook-context', ",'cli, ')
  .replace(/catch \{ process\.exit\(0\) \}/, "catch { console.error('moonmem: release.json is missing. Run the installation again.'); process.exit(1) }")
  .replace('try { await import(pathToFileURL(cli)) } catch { process.exit(0) }','await import(pathToFileURL(cli))')
const COMMANDS: Record<string, string> = {
  'moonmem.mjs': COMMAND,
  'moonmem.cmd': '@node "%~dp0moonmem.mjs" %*\r\n',
  'moonmem.ps1': 'if ($MyInvocation.ExpectingInput) { $input | & node "$PSScriptRoot/moonmem.mjs" $args } else { & node "$PSScriptRoot/moonmem.mjs" $args }\nexit $LASTEXITCODE\n',
  'moonmem': '#!/bin/sh\nexec node "$(dirname "$0")/moonmem.mjs" "$@"\n'
}

export function installLauncher(cliPath: string): void {
  const file = join(home(), 'hook.mjs')
  const bin = join(home(), 'bin')
  mkdirSync(bin, { recursive: true, mode: 0o700 })
  for (const [path, text] of [...Object.entries(COMMANDS).map(([name, text]) => [join(bin, name), text] as const), [file, LAUNCHER], [join(home(), 'release.json'), JSON.stringify({ cli: cliPath }) + '\n']] as const) {
    let now = ''
    try { now = readFileSync(path, 'utf8') } catch { /* first use */ }
    if (now !== text) replaceFile(stage(path, text), path)
    if (path.endsWith('moonmem')) chmodSync(path, 0o700)
  }
}

export type HookHost = ExtractHost | 'qwen' | 'agy'
export function sessionStartHook(host: HookHost) {
  const launcher = join(home(), 'hook.mjs').replaceAll('\\', '/')
  return { hooks: [{ type: 'command', command: `node "${launcher}" --host ${host}` }] }
}

export function buildSessionStartHookConfig(host: HookHost, cliPath: string) {
  installLauncher(cliPath)
  const hook = sessionStartHook(host)
  return { host, command: hook.hooks[0]!.command, config: host==='agy' ? {moonmem:{SessionStart:hook.hooks}} : { hooks: { SessionStart: [hook] } } }
}

// A long old message is mostly pasted text. What the user says about it stands at either end.
const ends = (body: string) => body.length > 5000 ? body.slice(0, 3000) + '\n[...]\n' + body.slice(-1500) : body

// Reads stored, masked/clear session events from the project's SQLite/segment store
// into RawSession[] for extraction and deterministic grounding verification.
export function loadStoredSessionsForExtraction(
  binding: Binding,
  opts: ExtractBridgeOptions = {},
  handled?: Record<string, number>
): RawSession[] {
  const maxSessions = opts.maxSessions ?? 60
  // Most of a transcript is the agent talking. A short lead is enough to read the user's reply.
  const maxAssistantChars = opts.maxAssistantChars ?? 160
  if (!existsSync(join(home(), 'projects', binding.project_id, 'sessions'))) return []
  // Session keys are hashes, so their order says nothing about time. Read each session's
  // last event, take the most recent ones and hand them over oldest first.
  const list = sessionStatus(binding).sessions.filter(row => (!opts.only || row.host === opts.only) && (!opts.pick || opts.pick.has(String(row.session_key))) &&
    Number(row.events) > (opts.seen?.[String(row.session_key)] ?? 0)).map(row => {
    const key = String(row.session_key)
    const last = showSession(binding, key, Math.max(0, Number(row.events) - 1), 1).events.at(-1)
    return { key, at: String(last?.observed_at ?? '') }
  }).sort((a, b) => Date.parse(b.at)-Date.parse(a.at) || b.key.localeCompare(a.key))
  const sessions: RawSession[] = []

  for (const { key, at } of list) {
    if (sessions.length >= maxSessions) break
    const events: RawSession['events'] = []
    let from = opts.seen?.[key] ?? 0
    while (true) {
      const page = showSession(binding, key, from, 100)
      page.events.forEach((e, i) => {
        if (e.masking !== 'clear' && e.masking !== 'masked') return
        if (!e.body) return
        // An earlier release may have stored a value that is found today.
        const body = safeText(e.body)
        const role = e.role === 'user' ? 'user' : e.role === 'assistant' ? 'assistant' : 'tool'
        events.push({ role, seq: from + i, at: e.observed_at, body: role !== 'user' ? body.slice(0, maxAssistantChars) : opts.past ? ends(body) : body })
      })
      from += page.events.length
      if (!page.more || page.events.length === 0) break
    }
    if (handled) handled[key] = from
    // Only what the user said can become knowledge. Withheld or tool-only sessions must not use up the limit.
    if (events.some(e => e.role === 'user')) sessions.push({ id: key, date: at.slice(0, 10), events })
  }
  return sessions.reverse()
}

// Approved user rules can be replaced by ID. Everything else already proposed, waiting or
// rejected is listed without one, so a second run neither repeats nor revives it.
// Hidden items are compared here and never sent: what the user took back, and what waits from the sessions of another host.
type Known = KnownKnowledge & { hidden?: true }
export function knownKnowledge(binding: Binding, userOnly = false, forget?: Set<string>, host?: string): Known[] {
  const approved = withQuery(binding, p => currentRules(p).rules)
  const texts = new Set(approved.map(r => normalizeClaim(r.text)))
  const rejected = loadRejectedIds(join(home(), 'projects', binding.project_id), binding.project_id)
  const other = withProject(binding, p => [...p.entries.values()].flatMap(({ record }) =>
    record.kind === 'note' && !forget?.has(record.id) && (!userOnly || record.task_id === AUTO_TASK) && !texts.has(normalizeClaim(record.claim)) ? [record] : []))
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
  return [...approved, ...other.map(r => ({ text: normalizeClaim(r.claim),
    ...((rejected.has(r.id) || host && r.event?.host !== host) && { hidden: true as const }) }))]
}
const sendable = (known: Known[]) => {
  const open = known.filter(k => !k.hidden)
  return [...open.filter(k => k.id), ...open.filter(k => !k.id).slice(-100)]
}

// The model is not told about hidden items, so it may bring one back in other words.
const QUOTE = / \((?:user said|사용자 원문): "([^]*)"\)$/
// A port, a path or a name in code decides what a rule says. Another value is another rule, however alike the words are.
const values = (text: string) => (text.toLowerCase().match(/[\w.:/\\@-]*[\d_/\\@][\w.:/\\@-]*/g) ?? []).map(v => v.replace(/[.:]+$/, ''))
// In the same order: "dev into main" is not "main into dev".
const within = (a: Iterable<string>, b: Iterable<string>) => {
  const rest = [...a]
  for (const w of b) if (w === rest[0]) rest.shift()
  return !rest.length
}
export function repeats(item: VerifiedKnowledge, stored: string): 'same' | 'unsure' | 'other' {
  const text = stored.replace(/ \((?:user said|사용자 원문|reason|이유): [^]*\)$/, '')
  if (flips(item.claim, text) || flips(text, item.claim)) return 'other'
  const now = values(item.claim), then = values(text)
  if ([...now].sort().join('\n') !== [...then].sort().join('\n')) return 'other'
  const a = claimTokens(item.claim), b = claimTokens(text), shared = [...a].filter(w => b.has(w)).length
  const alike = shared / (a.size + b.size - shared || 1), quote = normalizeClaim(item.evidence_quotes[0] ?? '')
  // One sentence can hold two rules, so the same quote alone is not enough.
  if (alike < 0.6 && !(alike >= 0.3 && quote.length >= 6 && (normalizeClaim(QUOTE.exec(stored)?.[1] ?? '') === quote || text.includes(quote)))) return 'other'
  // Words added or dropped leave the same rule. A word in place of another may name another thing.
  return within(now, then) && (within(a, b) || within(b, a)) ? 'same' : 'unsure'
}

export function serializeStoredSessions(binding: Binding, opts: ExtractBridgeOptions = {}) {
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  return {
    sessions: sessions.length,
    prompt: EXTRACT_SYSTEM_PROMPT,
    transcript: serializeSessionsForExtraction(sessions, sendable(knownKnowledge(binding)))
  }
}

// Every item keeps the user's own words, so a wording that says more than the user did can be seen.
// Without a short quote the reason is what a later reader needs to judge whether it still holds.
export function claimText({ claim, reason, evidence_quotes }: VerifiedKnowledge): string {
  const quote = evidence_quotes[0]?.replace(/\s+/g, ' ').trim() ?? ''
  if (quote && quote.length <= 200 && !claim.includes(quote))
    return `${claim} (${/[가-힣]/.test(claim) ? '사용자 원문' : 'user said'}: "${quote}")`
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
  proposals: Array<{ proposal_id: string; claim: string; type: string; item: VerifiedKnowledge }>
} {
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  const known = knownKnowledge(binding, false, opts.forget, opts.only)
  const said = new Set(known.map(k => normalizeClaim(k.text))), hidden = known.filter(k => k.hidden)
  const verified = verifyExtractedKnowledge(candidates, sessions, known).map(item => opts.userOnly ? inOwnWords(item) : item)
    .filter(item => !said.has(normalizeClaim(claimText(item))) && (!opts.past || aboutWork(item))).flatMap(item => {
      const like = hidden.map(k => repeats(item, k.text))
      return like.includes('same') ? [] : [like.includes('unsure') ? { ...item, resembles: true as const } : item]
    })
  const proposals: Array<{ proposal_id: string; claim: string; type: string; item: VerifiedKnowledge }> = []

  if (opts.apply && verified.length) {
    const taskId = opts.taskId ?? 'session-extract'
    const hosts = new Map(sessionStatus(binding).sessions.map(r => [String(r.session_key), r.host as EventHost]))
    withProject(binding, p => {
      for (const item of verified) {
        const key=extractionRequest(taskId,item.type,claimText(item),item.source)
        const request_id=keepSources(p,key,(item.sources ?? []).map(r=>({
          session_id:r.session_id,host:hosts.get(r.session_id)!,seq:r.seq ?? 0
        })))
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
        },EXTRACT)
        proposals.push({ proposal_id: res.proposal_id, claim: item.claim, type: item.type, item })
      }
    })
  }

  return { sessions: sessions.length, verified, proposals }
}

// Nothing found is an empty array. An answer that is cut off or is no array is a failure, and the sessions stay unread.
function parseJsonArray(text: string): unknown[] | undefined {
  const fence = /^```(?:json)?[ \t]*\r?\n([^]*?)\r?\n```[ \t]*$/m.exec(text)?.[1]
  // Words around the list are fine. A list inside an object is not the answer, and "[1]" in a sentence is no list.
  // The whole answer comes first: a rule about Markdown can hold a fence of its own.
  for (const part of [text, fence, /^[^{[]*(\[[^]*\])/.exec(text)?.[1]]) {
    let parsed: unknown
    try { parsed = JSON.parse(part ?? '') } catch { continue }
    return Array.isArray(parsed) && parsed.every(item => item && typeof item === 'object' && !Array.isArray(item)) ? parsed : undefined
  }
}

export function defaultExecHost(host: ExtractHost, systemPrompt: string, transcript: string, cwd: string,
  task = 'Extract durable project knowledge from the sessions provided on stdin.'): HostExecResult {
  const env = { ...process.env }
  delete env.CLAUDECODE
  delete env.CLAUDE_CODE_ENTRYPOINT

  const unavailable={ok:false,limit:false,text:'',cost_usd:0,reason:'CLIENT_UNAVAILABLE'}
  if (host === 'claude') {
    const [command,...prefix]=executable(host)
    if (!command) return unavailable
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
    const r = spawnSync(command, [...prefix,
      '-p', task,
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
  const [cmd,...baseArgs]=useNode ? [process.execPath,codexJs] : executable(host)
  if (!cmd) return unavailable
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
    input: task + '\n\n' + transcript,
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
  opts: ExtractBridgeOptions & { host?: ExtractHost; execHost?: HostExtractorFn; handled?: Record<string, number> } = {}
) {
  const host: ExtractHost = opts.host ?? 'claude'
  opts = {...opts,only:host}
  // Only the initial read advances auto extraction. Verification can see newer events.
  const sessions = loadStoredSessionsForExtraction(binding, opts, opts.handled)
  if (!sessions.length) {
    return { host, ok: true, limit: false, sessions: 0, verified: [] as VerifiedKnowledge[], proposals: [] as ReturnType<typeof verifyAndApplyExtracted>['proposals'], cost_usd: 0 }
  }
  const sent = opts.userOnly ? sessions.map(s => ({ ...s, events: s.events.filter(e => e.role === 'user') })) : sessions
  const transcript = serializeSessionsForExtraction(sent, sendable(knownKnowledge(binding, opts.userOnly, opts.forget, opts.only)))
  const runner = opts.execHost ?? defaultExecHost
  const execRes = runner(host, opts.past ? PAST_SYSTEM_PROMPT : EXTRACT_SYSTEM_PROMPT, transcript, binding.root)
  const candidates = execRes.ok ? parseJsonArray(execRes.text) : undefined
  if (!candidates) {
    return {
      host, ok: false, limit: execRes.limit, sessions: sessions.length,
      verified: [] as VerifiedKnowledge[], proposals: [] as ReturnType<typeof verifyAndApplyExtracted>['proposals'],
      cost_usd: execRes.cost_usd, reason: execRes.ok ? 'INVALID_RESPONSE' : execRes.reason
    }
  }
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
