import assert from 'node:assert/strict'
import fs from 'node:fs'
import promises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendedGold, parserGold, parserInputs } from './parser-cases.mjs'
import { SYNTHETIC_UUIDS as ids, PRIVACY_SENTINELS } from '../../test/fixtures/real-session-shapes.mjs'

const file = fileURLToPath(import.meta.url)
const hosts = ['codex', 'claude', 'agy', 'qwen']
const sha = text => createHash('sha256').update(text).digest('hex')
const fileHash = path => sha(fs.readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n'))
const gold = parserGold()
const storesEvents = c => statusOf(c) === 'synced' || c.id === 'CL-tail'
const statusOf = c => c.status ?? 'synced'
const reasonOf = c => c.reject ?? c.reason ?? null
const auditOf = c => c.audit ?? (c.status ? c.status + ':' + reasonOf(c) : 'synced')
function auditSource(c) {
  if (c.host === 'codex') return 'codex_jsonl'
  if (c.host === 'agy') return c.id === 'AG-app' ? 'agy_app' : 'agy_cli'
  return c.agent || ['CL-meta', 'QW-orphan'].includes(c.id) ? c.host + '_subagents' : c.host
}
const total = (rows, field) => rows.reduce((n, row) => n + row[field], 0)

function metadata() {
  const head = execFileSync('git', ['--git-dir=.git', 'rev-parse', 'HEAD'], {
    cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  }).trim()
  assert.match(head, /^[a-f0-9]{40}$/)
  return {
    version: 1, model: 'synthetic', arm: 'C', seed: 'fixed', repetitions: 1,
    base: '76b6040767b45b395fac3d6157651f53eab041bb', head, node: process.version, platform: process.platform,
    source: 'stage0-handwritten-parser', goldVersion: 1, goldHash: sha(JSON.stringify([gold, appendedGold])),
    casesHash: fileHash('./parser-cases.mjs'), fixtureHash: fileHash('../../test/fixtures/real-session-shapes.mjs'),
    evaluatorHash: fileHash('./parser-parity.mjs'), qwenChildren: 'synthetic_unobserved'
  }
}

function aggregate(rows) {
  return hosts.map(host => {
    const cases = rows.filter(c => c.host === host)
    const allowed = cases.filter(storesEvents)
    const excluded = cases.filter(c => !storesEvents(c))
    return {
      host, files: { planned: gold.filter(c => c.host === host).length, discovered: cases.length,
        analyzed: cases.filter(c => c.analyzed).length, allowed: allowed.length, excluded: excluded.length },
      sessions: { eligible: new Set(allowed.map(c => c.id)).size, stored: allowed.filter(c => c.stored > 0).length },
      events: { expected: total(cases, 'expected'), parserMatched: total(cases, 'matched'),
        eligible: total(allowed, 'expected'), l0: total(cases, 'stored') }
    }
  })
}

export function verifyParserParity(report) {
  const text = JSON.stringify(report)
  for (const marker of Object.values(PRIVACY_SENTINELS.syntheticSecretsInBody)) {
    if (text.includes(marker)) throw new Error('FAILED parser sensitive marker')
  }
  if (/PUBLIC_FIXTURE|SYNTHETIC_THINKING|[a-z]:[\\/]|\/home\//i.test(text)) throw new Error('FAILED parser private data')
  const cases = gold.map(c => ({
    id: c.id, host: c.host, analyzed: !['CL-meta', 'AG-denied'].includes(c.id),
    audit: auditOf(c), status: statusOf(c), reason: reasonOf(c), terminal: c.terminal ?? null,
    duplicates: c.duplicates ?? 0, expected: c.events.length, matched: c.events.length - Number(c.id === 'AG-cli'),
    maskingDifference: c.id === 'AG-cli' ? 'masked_to_held' : null,
    stored: storesEvents(c) ? c.events.length : 0
  }))
  const expected = { status: 'PASS', metadata: metadata(), cases, hosts: aggregate(cases),
    metaInspected: 1, unauthorizedBytes: 0, appended: 2, replayAdded: 0, incrementalReads: 1 }
  assert.deepEqual(report, expected)
  return report
}

// This hook lives only in the disposable child. Count attempted opens even if
// an adapter catches the exception and translates it to a held file.
export function watchReads(denied) {
  const key = p => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p)
  const opens = new Set()
  let attempts = 0
  const restore = []
  for (const [api, methods] of [[fs, ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream']],
    [promises, ['open', 'readFile']]]) {
    for (const method of methods) {
      const original = api[method]
      restore.push(() => { api[method] = original })
      api[method] = function (path, ...args) {
        if (path instanceof URL) path = fileURLToPath(path)
        if (Buffer.isBuffer(path)) path = path.toString()
        if (typeof path === 'string') {
          opens.add(key(path))
          if (key(path) === key(denied)) {
            attempts++
            throw new Error('unauthorized transcript read')
          }
        }
        return original.call(this, path, ...args)
      }
    }
  }
  syncBuiltinESMExports()
  return {
    opened: p => opens.has(key(p)),
    assertUntouched() { assert.equal(attempts, 0, 'unauthorized opens') },
    restore() { for (const reset of restore) reset(); syncBuiltinESMExports() }
  }
}

function workspace(dir, bind) {
  const folder = name => {
    const path = join(dir, name)
    fs.mkdirSync(path)
    return path
  }
  const target = folder('checkout')
  const other = folder('foreign')
  // The audit runs git worktree list. Stop discovery at a fresh local repository.
  execFileSync('git', ['init', '--quiet', '--template=', target], { stdio: 'ignore' })
  const binding = bind(target)
  const { project_id, binding_id } = binding
  const roots = { codex: folder('codex'), claude: folder('claude'), qwen: folder('qwen'),
    agy_cli: folder('antigravity-cli'), agy_app: folder('antigravity') }
  const inputs = parserInputs(target, other)
  const paths = new Map()
  for (const [id, source, name, body] of inputs.files) {
    const path = join(roots[source], name)
    assert.ok(path.startsWith(dir + '/') || path.startsWith(dir + '\\'))
    assert.ok(!paths.has(id))
    paths.set(id, path)
    fs.mkdirSync(dirname(path), { recursive: true })
    fs.writeFileSync(path, body, { flag: 'wx' })
  }
  assert.deepEqual([...paths.keys()].sort(), gold.map(c => c.id).sort())
  const entries = Object.entries(roots).map(([source, root]) => {
    if (!source.startsWith('agy_')) return { source, root }
    const conversation_id = source === 'agy_cli' ? ids.agyCliAuthorized : ids.agyAppAuthorized
    return { source, root, conversations: [{ conversation_id, project_id, binding_id }] }
  })
  const manifest = join(dir, 'scope.json')
  fs.writeFileSync(manifest, JSON.stringify(entries))
  const empty = join(dir, 'empty.json')
  fs.writeFileSync(empty, '[]')
  const moonmemHome = process.env.MOONSHOT_MEMORY_HOME
  const audit = {
    codexDirs: [roots.codex], codexArchiveDirs: [folder('archives')], claudeDirs: [roots.claude],
    qwenDirs: [roots.qwen], agyCliDirs: [roots.agy_cli], agyAppDirs: [roots.agy_app],
    agyManifest: manifest, scopeManifest: empty, bindingRoots: [target],
    bindingsFile: join(moonmemHome, 'bindings.json'), moonmemHome
  }
  return { paths, audit, binding, manifest, append: inputs.append }
}

function checkAudit(report, paths, guard) {
  assert.equal(report.sanitization_self_check.ok, true)
  const { codex, claude, agy, qwen } = report.hosts
  const channels = [agy.agy_cli, agy.agy_app]
  assert.equal(total(channels.map(a => a.stage2_structural), 'unauthorized_files_skipped_zero_bytes'), 1)
  assert.equal(total(channels.map(a => a.stage2_structural), 'authorized_files_inspected'), 2)
  for (const [i, id] of ['AG-cli', 'AG-app'].entries()) {
    assert.equal(channels[i].stage2_structural.bytes_read_total, fs.statSync(paths.get(id)).size)
  }
  assert.equal(claude.stage1_metadata.non_jsonl_breakdown.meta_json_paired_with_jsonl, 1)
  assert.equal(qwen.subagents_status, 'OBSERVED')
  const counts = [codex.stage1_metadata.total_files, claude.stage1_metadata.total_files,
    total(channels.map(a => a.stage1_metadata), 'transcript_jsonl_files'), qwen.stage1_metadata.total_files]
  const matrix = report.classification_matrix
  for (const [i, host] of hosts.entries()) {
    const plan = gold.filter(c => c.host === host)
    assert.equal(counts[i], plan.length)
    const observed = matrix.filter(r => r.host === host).flatMap(r => Array(r.count).fill(r.source + '/' + r.baseline_verdict))
    assert.deepEqual(observed.sort(), plan.map(c => auditSource(c) + '/' + auditOf(c)).sort(), host)
  }
  const observed = new Map()
  for (const c of gold) {
    const opened = guard.opened(paths.get(c.id))
    assert.equal(opened, c.id !== 'AG-denied')
    const row = matrix.find(r => r.host === c.host && r.source === auditSource(c) && r.baseline_verdict === auditOf(c))
    if (c.id === 'CL-meta') assert.equal(row.observed_cause, 'SIDECAR_META_JSON_PAIRED')
    if (c.id === 'AG-denied') assert.equal(row.observed_cause, 'NOT_AUTHORIZED')
    observed.set(c.id, { analyzed: opened && c.id !== 'CL-meta', audit: row.baseline_verdict })
  }
  return { observed, metaInspected: claude.stage1_metadata.meta_json_structure.files_inspected }
}

export function compareEvents(expected, actual, protectedId) {
  const differences = new Set()
  const ids = expected.map(e => e[0])
  const seen = actual.map(e => e[0])
  if (new Set(seen).size !== seen.length) differences.add('duplicate')
  if (ids.some(id => !seen.includes(id))) differences.add('missing')
  if (seen.some(id => !ids.includes(id))) differences.add('extra')
  if (ids.filter(id => seen.includes(id)).join('|') !== seen.filter(id => ids.includes(id)).join('|')) differences.add('order')
  for (const [id, role, masking, body, status] of expected) {
    const event = actual.find(e => e[0] === id)
    if (!event) continue
    if (event[1] !== role || event[5] !== true) differences.add('attribution')
    if (id === protectedId && masking === 'masked' && event[2] === 'held' &&
        event[3] === null && event[4] === status) continue
    if (event[2] !== masking) differences.add('masking')
    if (event[3] !== body || event[4] !== status) differences.add('content')
  }
  if (differences.size) throw new Error('mismatch ' + [...differences].join('_'))
  return actual.filter((e, i) => e[2] === expected[i][2]).length
}

let phase = 'workspace'
async function measure(dir) {
  const { bind } = await import('../../dist/store/bindings.js')
  const { binding, paths, audit, manifest, append } = workspace(dir, bind)
  const guard = watchReads(paths.get('AG-denied'))
  try {
    phase = 'audit'
    const { runAudit } = await import('../session-format-audit.mjs')
    const { observed, metaInspected } = checkAudit(await runAudit(audit), paths, guard)
    guard.assertUntouched()
    phase = 'discovery'
    const { discover } = await import('../../dist/adapters/sessions/discover.js')
    const { readSource } = await import('../../dist/adapters/sessions/read.js')
    const { enableSync, runSync } = await import('../../dist/adapters/sessions/sync.js')
    const { loadSyncState } = await import('../../dist/adapters/sessions/sync-state.js')
    const { localKey, hostEventKey, selectEvents } = await import('../../dist/domain/session.js')
    const { inputDigest } = await import('../../dist/domain/records.js')
    const { childKey } = await import('../../dist/adapters/sessions/transcript.js')
    const { showSession, sessionStatus } = await import('../../dist/store/sessions.js')
    const project = binding.project_id
    const session = c => localKey(project, c.host, c.agent ? childKey(c.session, c.agent) : c.session)
    function check(c, events, stored, expected = c.events) {
      const key = session(c)
      const parent = c.agent ? localKey(project, c.host, c.session) : undefined
      const planned = expected.map(([id, ...rest], i) => [
        id ? hostEventKey(key, id) : inputDigest('session-event', [key, ['local', i]]), ...rest
      ])
      // The fixture credential contains the word Token. select() applies the
      // protected-body hold before credential replacement. Preserve the miss.
      const held = c.id === 'AG-cli' && events[0]?.masking === 'held'
      if (held) assert.equal(events[0].masks[0].type, 'protected')
      const count = compareEvents(planned, events.map((e, i) => [
        e.event_key, e.role, e.masking, e.body ?? null, e.status,
        e.session_key === key && e.host === c.host && e.project_id === project &&
        e.parent_session_key === parent && (!stored || e.seq === i) && e.ordinal === i
      ]), held ? planned[0][0] : undefined)
      if (stored) assert.equal(held, c.id === 'AG-cli')
      return stored ? events.length : count
    }
    const { candidates } = discover(manifest)
    assert.equal(candidates.length, gold.length)
    const candidate = c => candidates.find(item => item.path === paths.get(c.id))
    const rows = []
    for (const c of gold) {
      phase = 'parse-' + c.id
      const item = candidate(c)
      assert.equal(item.host, c.host)
      let matched = 0, terminal = null, duplicates = 0
      if (item.sidecar) {
        assert.equal(item.reason, c.reject)
      } else if (c.reject) {
        await assert.rejects(readSource(binding, item.host, item.path, undefined, item.agy), { code: c.reject })
      } else {
        const { batch, report } = await readSource(binding, item.host, item.path, undefined, item.agy)
        assert.equal(batch.session_key, session(c))
        assert.equal(report.pending_bytes > 0, !!c.pending)
        assert.equal(report.events, c.events.length)
        matched = check(c, selectEvents(project, batch).events, false)
        terminal = report.terminal_turn
        duplicates = report.duplicates
      }
      rows.push({ id: c.id, host: c.host, ...observed.get(c.id),
        terminal, duplicates, expected: c.events.length, matched,
        maskingDifference: matched < c.events.length ? 'masked_to_held' : null })
    }
    guard.assertUntouched()
    phase = 'enable'
    enableSync(binding, manifest, enableSync(binding, manifest).digest)
    async function cycle(name, extended) {
      phase = name
      const result = await runSync(binding, {}, 'manual')
      guard.assertUntouched()
      assert.equal(result.status, 'synced')
      const state = loadSyncState(binding)
      assert.equal(Object.keys(state.files).length, gold.length)
      const sessions = sessionStatus(binding).sessions
      const keys = gold.filter(storesEvents).map(session)
      assert.equal(new Set(keys).size, keys.length)
      assert.deepEqual(sessions.map(s => s.session_key).sort(), keys.sort())
      for (const [i, c] of gold.entries()) {
        phase = name + '-' + c.id
        const record = state.files[candidate(c).file_key]
        assert.equal(record.status, statusOf(c))
        assert.equal(record.reason ?? null, reasonOf(c))
        let stored = 0
        if (storesEvents(c)) {
          assert.equal(record.session_key, session(c))
          const view = showSession(binding, record.session_key)
          assert.equal(view.more, false)
          const expected = extended && c.id === 'CX-main' ? [...c.events, ...appendedGold] : c.events
          stored = check(c, view.events, true, expected)
        }
        if (!extended) Object.assign(rows[i], { status: record.status, reason: record.reason ?? null, stored })
      }
      return result
    }
    const first = await cycle('initial', false)
    assert.equal(first.added_events, total(rows, 'stored'))
    fs.appendFileSync(paths.get('CX-main'), append)
    const next = await cycle('append', true)
    const replay = await cycle('replay', true)
    guard.assertUntouched()
    return { status: 'PASS', cases: rows, hosts: aggregate(rows), metaInspected, unauthorizedBytes: 0,
      appended: next.added_events, replayAdded: replay.added_events, incrementalReads: next.metrics.incremental_reads }
  } finally {
    guard.restore()
  }
}

export function runParserParity() {
  const provenance = metadata()
  const dir = fs.mkdtempSync(join(tmpdir(), 'stage0-parser-'))
  try {
    const child = spawnSync(process.execPath, [file, '--isolated'], {
      cwd: dir, encoding: 'utf8', timeout: 90000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
        TEMP: dir, TMP: dir, TMPDIR: dir, APPDATA: dir, LOCALAPPDATA: dir,
        MOONSHOT_MEMORY_HOME: join(dir, 'memory') }
    })
    if (child.status !== 0) {
      const reason = child.stderr?.match(/FAILED parser [\w -]+/)?.[0] ?? 'FAILED parser child ' + (child.error?.code ?? child.status)
      throw new Error(reason)
    }
    return verifyParserParity({ ...JSON.parse(child.stdout), metadata: provenance })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv[2] === '--isolated') {
    try {
      const dir = process.cwd()
      assert.equal(dir, tmpdir())
      assert.equal(process.env.MOONSHOT_MEMORY_HOME, join(dir, 'memory'))
      console.log(JSON.stringify(await measure(dir)))
    } catch (error) {
      const line = error.stack?.match(/parser-parity\.mjs:(\d+)/)?.[1]
      const reason = error.message.match(/^mismatch [a-z_]+$/)?.[0] ?? error.code ?? 'ERROR'
      console.error('FAILED parser ' + phase + ' ' + reason + ' L' + line)
      process.exitCode = 1
    }
  } else console.log(JSON.stringify(runParserParity()))
}
