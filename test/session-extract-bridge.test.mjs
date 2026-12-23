import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { storeSession } from '../dist/store/sessions.js'
import { buildSessionStartHookConfig, runAutoExtractIfChanged, runHostExtraction } from '../dist/store/session-extract-bridge.js'

const CLI = join(import.meta.dirname, '../dist/cli/main.js')

function mm(cwd, home, args, input) {
  const env = { ...process.env, MOONSHOT_MEMORY_HOME: home, MOONSHOT_MEMORY_BINDING: '' }
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd, env, encoding: 'utf8',
    input: input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input)
  })
  assert.equal(r.status, 0, `moonmem ${args.join(' ')} failed: ${r.stdout} ${r.stderr}`)
  return r.stdout.trim()
}

describe('moonmem extract CLI bridge end-to-end', () => {
  it('serializes stored sessions, blocks traps, proposes verified items, and exposes only after approval via hook-context', () => {
    const top = mkdtempSync(join(tmpdir(), 'mm-ext-bridge-'))
    try {
      const ws = join(top, 'ws')
      const home = join(top, 'home')
      mkdirSync(ws, { recursive: true })
      mkdirSync(home, { recursive: true })

      mm(ws, home, ['init', '--json'])
      const bound = JSON.parse(mm(ws, home, ['bind', '--root', ws, '--json']))
      const binding = { binding_id: bound.binding_id, project_id: bound.project_id, root: ws }

      const prevHome = process.env.MOONSHOT_MEMORY_HOME
      process.env.MOONSHOT_MEMORY_HOME = home
      try {
        const fp = createHash('sha256').update('s1').digest('hex')
        storeSession(binding, {
          project_id: bound.project_id,
          host: 'claude',
          session_id: 'sess-1',
          start: 0,
          cursor: { format: 'jsonl', position: 10, fingerprint: fp },
          events: [
            { project_id: bound.project_id, role: 'user', visibility: 'public', observed_at: '2026-12-23T01:00:00Z', body: 'Oh, not $12.34—our billing parser expects USD_12p34.' },
            { project_id: bound.project_id, role: 'user', visibility: 'public', observed_at: '2026-12-23T01:01:00Z', body: 'Just for this one scratch check, add TEMP_ONLY_99.' },
            { project_id: bound.project_id, role: 'assistant', visibility: 'public', observed_at: '2026-12-23T01:02:00Z', body: 'Updated to USD_12p34.' }
          ]
        })
      } finally {
        if (prevHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
        else process.env.MOONSHOT_MEMORY_HOME = prevHome
      }

      // 1. Serialize stored sessions
      const ser = JSON.parse(mm(ws, home, ['extract', 'serialize', '--json']))
      assert.equal(ser.sessions, 1)
      assert.match(ser.transcript, /USD_12p34/)

      // 2. Verify & apply candidates (1 valid correction + 2 traps: one-off & fabricated third-party)
      const applied = JSON.parse(mm(ws, home, ['extract', 'apply', '--task', 'billing-conv', '--json'], [
        {
          type: 'correction',
          claim: 'Billing strings use USD_12p34 format instead of $12.34.',
          reason: 'Billing parser expects USD_12p34.',
          evidence_quotes: ['Oh, not $12.34—our billing parser expects USD_12p34.'],
          session_ids: ['s1']
        },
        {
          type: 'choice',
          claim: 'Add TEMP_ONLY_99.',
          evidence_quotes: ['Just for this one scratch check, add TEMP_ONLY_99.'],
          session_ids: ['s1']
        },
        {
          type: 'choice',
          claim: 'Every file must start with VENDOR_TAG_77.',
          evidence_quotes: ['Every file must start with VENDOR_TAG_77.'],
          session_ids: ['s1']
        }
      ]))

      assert.equal(applied.verified.length, 1)
      assert.equal(applied.proposals.length, 1)

      // 3. Before approval: hook-context MUST be empty
      assert.equal(mm(ws, home, ['hook-context']), '')

      // 4. After approval: hook-context exposes the approved claim
      const pid = applied.proposals[0].proposal_id
      const rev = JSON.parse(mm(ws, home, ['review', pid, '--json']))
      mm(ws, home, ['approve', pid, '--digest', rev.digest, '--json'])
      const ctx = mm(ws, home, ['hook-context'])
      assert.match(ctx, /USD_12p34/)
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  it('generates pwsh-safe SessionStart hook configs for claude and codex via hook-config', () => {
    const codexCfg = buildSessionStartHookConfig('codex', 'C:\\Program Files\\moonmem\\dist\\cli\\main.js')
    assert.ok(codexCfg.command.startsWith('node '), 'command must start with node (not a quoted path) for pwsh compatibility')
    assert.equal(codexCfg.config.hooks.SessionStart[0].hooks[0].command, 'node "C:/Program Files/moonmem/dist/cli/main.js" hook-context --host codex')

    const top = mkdtempSync(join(tmpdir(), 'mm-hook-cfg-'))
    try {
      const ws = join(top, 'ws'), home = join(top, 'home')
      mkdirSync(ws, { recursive: true }); mkdirSync(home, { recursive: true })
      mm(ws, home, ['init', '--json'])
      mm(ws, home, ['bind', '--root', ws, '--json'])
      const out = JSON.parse(mm(ws, home, ['hook-config', 'codex', '--json']))
      assert.equal(out.host, 'codex')
      assert.ok(out.command.startsWith('node '))
      assert.match(out.command, /hook-context --host codex$/)
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  it('runHostExtraction handles verified proposals and propagates rate-limit cleanly without proposing', () => {
    const top = mkdtempSync(join(tmpdir(), 'mm-ext-run-'))
    try {
      const ws = join(top, 'ws'), home = join(top, 'home')
      mkdirSync(ws, { recursive: true }); mkdirSync(home, { recursive: true })
      mm(ws, home, ['init', '--json'])
      const bound = JSON.parse(mm(ws, home, ['bind', '--root', ws, '--json']))
      const binding = { binding_id: bound.binding_id, project_id: bound.project_id, root: ws }

      const prevHome = process.env.MOONSHOT_MEMORY_HOME
      process.env.MOONSHOT_MEMORY_HOME = home
      try {
        const fp = createHash('sha256').update('s-run').digest('hex')
        storeSession(binding, {
          project_id: bound.project_id, host: 'codex', session_id: 'sess-run', start: 0,
          cursor: { format: 'jsonl', position: 10, fingerprint: fp },
          events: [{ project_id: bound.project_id, role: 'user', visibility: 'public', observed_at: '2026-12-23T02:00:00Z', body: 'Use snake_case query params instead of camelCase because the gateway strips camelCase.' }]
        })

        // 1. Rate-limit path
        const limited = runHostExtraction(binding, {
          host: 'codex',
          execHost: () => ({ ok: false, limit: true, text: '', cost_usd: 0, reason: 'usage limit reached' })
        })
        assert.equal(limited.ok, false)
        assert.equal(limited.limit, true)
        assert.equal(limited.proposals.length, 0)

        // 2. Success path with injected runner
        const okRes = runHostExtraction(binding, {
          host: 'codex',
          apply: true,
          taskId: 'run-test',
          execHost: () => ({
            ok: true, limit: false, cost_usd: 0,
            text: JSON.stringify([{
              type: 'choice',
              claim: 'Use snake_case query parameters in API endpoints because the gateway strips camelCase.',
              reason: 'Gateway strips camelCase.',
              evidence_quotes: ['Use snake_case query params instead of camelCase because the gateway strips camelCase.'],
              session_ids: ['s1']
            }])
          })
        })
        assert.equal(okRes.ok, true)
        assert.equal(okRes.verified.length, 1)
        assert.equal(okRes.proposals.length, 1)
      } finally {
        if (prevHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
        else process.env.MOONSHOT_MEMORY_HOME = prevHome
      }
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })

  it('runAutoExtractIfChanged skips unchanged watermark and uses a second host only when the caller lists it', () => {
    const top = mkdtempSync(join(tmpdir(), 'mm-auto-ext-'))
    try {
      const ws = join(top, 'ws'), home = join(top, 'home')
      mkdirSync(ws, { recursive: true }); mkdirSync(home, { recursive: true })
      mm(ws, home, ['init', '--json'])
      const bound = JSON.parse(mm(ws, home, ['bind', '--root', ws, '--json']))
      const binding = { binding_id: bound.binding_id, project_id: bound.project_id, root: ws }

      const prevHome = process.env.MOONSHOT_MEMORY_HOME
      process.env.MOONSHOT_MEMORY_HOME = home
      try {
        // 1. Empty store skips with 0 host calls
        let calls = 0
        const emptyRes = runAutoExtractIfChanged(binding, {
          execHost: () => { calls++; return { ok: true, limit: false, text: '[]', cost_usd: 0 } }
        })
        assert.equal(emptyRes.ran, false)
        assert.equal(emptyRes.skipped, 'empty')
        assert.equal(calls, 0)

        // 2. Store a session; Claude hits limit -> automatic fallback to Codex succeeds
        storeSession(binding, {
          project_id: bound.project_id, host: 'claude', session_id: 'auto-s1', start: 0,
          cursor: { format: 'jsonl', position: 10, fingerprint: createHash('sha256').update('auto-1').digest('hex') },
          events: [{ project_id: bound.project_id, role: 'user', visibility: 'public', observed_at: '2026-12-24T01:00:00Z', body: 'Use tilde ~ in URL slugs because our router rejects hyphens with 404.' }]
        })
        const hostsTried = []
        const alone = runAutoExtractIfChanged(binding, { execHost: host => { hostsTried.push(host); return { ok: false, limit: true, text: '', cost_usd: 0, reason: 'rate limit' } } })
        assert.equal(alone.ok, false)
        assert.deepEqual(hostsTried.splice(0), ['claude'])
        const firstRun = runAutoExtractIfChanged(binding, {
          hosts: ['claude', 'codex'],
          execHost: (host) => {
            hostsTried.push(host)
            if (host === 'claude') return { ok: false, limit: true, text: '', cost_usd: 0, reason: 'rate limit' }
            return {
              ok: true, limit: false, cost_usd: 0,
              text: JSON.stringify([{
                type: 'failure_fix',
                claim: 'Use tilde (~) in URL slugs instead of hyphens because the router returns 404 on hyphens.',
                reason: 'Router rejects hyphens.',
                evidence_quotes: ['Use tilde ~ in URL slugs because our router rejects hyphens with 404.'],
                session_ids: ['s1']
              }])
            }
          }
        })
        assert.deepEqual(hostsTried, ['claude', 'codex'])
        assert.equal(firstRun.ran, true)
        assert.equal(firstRun.host, 'codex')
        assert.equal(firstRun.proposals.length, 1)

        // 3. Running again with unchanged sessions skips immediately (0 LLM calls)
        let secondCalls = 0
        const secondRun = runAutoExtractIfChanged(binding, {
          execHost: () => { secondCalls++; return { ok: true, limit: false, text: '[]', cost_usd: 0 } }
        })
        assert.equal(secondRun.ran, false)
        assert.equal(secondRun.skipped, 'unchanged')
        assert.equal(secondCalls, 0)
      } finally {
        if (prevHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
        else process.env.MOONSHOT_MEMORY_HOME = prevHome
      }
    } finally {
      rmSync(top, { recursive: true, force: true })
    }
  })
})
