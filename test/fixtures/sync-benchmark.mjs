import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { bind } from '../../dist/store/bindings.js'
import { withProject } from '../../dist/store/project.js'
import { checkpoint } from '../../dist/store/sessions.js'
import { check } from '../../dist/domain/check.js'
import { approve, pendingReviews, propose, review } from '../../dist/domain/knowledge.js'
import { localKey } from '../../dist/domain/session.js'
import { enableSync, runSync } from '../../dist/adapters/sessions/sync.js'
import { scheduleSync } from '../../dist/adapters/sessions/schedule.js'
import { episodeTool } from '../../dist/adapters/mcp/episode.js'
import { bounded, watchWorker } from './sync-worker.mjs'

const entry = resolve('dist/cli/main.js')
const catalog = JSON.parse(readFileSync('docs/sot/mcp-tools.v1.json', 'utf8'))
const ajv = new Ajv2020({ strict: false })
const outputValidators = new Map([
  ...catalog.tools.map(t => [t.name, ajv.compile(t.outputSchema)]),
  [episodeTool.name, ajv.compile(episodeTool.outputSchema)]
])

function percentile(values, p) {
  assert.ok(values.length > 0, 'percentile requires non-empty sample')
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return Number(sorted[Math.max(0, idx)].toFixed(3))
}

function makeCodexLine(type, payload, timestamp) {
  return JSON.stringify({ timestamp, type, payload })
}

function writeCodexSession(filePath, cwd, sessionId, turns, baseIso = '2026-12-15T01:00:00.000Z') {
  const baseMs = Date.parse(baseIso)
  const lines = [
    makeCodexLine('session_meta', { id: sessionId, cwd, runtime_workspace_roots: [cwd] }, new Date(baseMs).toISOString())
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
  lines.push(makeCodexLine('event_msg', { type: 'task_complete' }, new Date(baseMs + (turns.length + 1) * 1000).toISOString()))
  writeFileSync(filePath, lines.join('\n') + '\n')
}

function createFixture(t, prefix = 'moonmem-contention-') {
  return setupFixture(prefix, cleanup => t.after(cleanup))
}

function setupFixture(prefix, registerCleanup) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const oldHome = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  registerCleanup(() => {
    if (oldHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = oldHome
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = join(dir, 'repo')
  const logs = join(dir, 'logs')
  mkdirSync(root, { recursive: true })
  mkdirSync(logs, { recursive: true })
  const binding = bind(root)
  const data = join(home, 'projects', binding.project_id)
  const dbPath = join(data, 'index.sqlite')
  const manifest = join(dir, 'scope.json')
  writeFileSync(manifest, JSON.stringify([{ source: 'codex', root: logs }]))

  const approveScope = () => {
    const plan = enableSync(binding, manifest)
    enableSync(binding, manifest, plan.digest)
  }
  const registerSchedule = () => {
    const plan = scheduleSync(binding, 'schedule')
    scheduleSync(binding, 'schedule', plan.digest, () => {})
  }
  const env = { ...process.env, MOONSHOT_MEMORY_HOME: home }
  delete env.MOONSHOT_MEMORY_BINDING

  return { dir, home, root, logs, binding, data, dbPath, manifest, env, approveScope, registerSchedule }
}

async function connectMcp(root, home, bindingId, scope) {
  const client = new Client({ name: 'contention-bench', version: '1' }, { capabilities: { roots: {} } })
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: [{ uri: pathToFileURL(root).href }]
  }))
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, 'serve'],
    cwd: root,
    env: { ...process.env, MOONSHOT_MEMORY_HOME: home, MOONSHOT_MEMORY_BINDING: bindingId },
    stderr: 'ignore'
  })
  // SDK close can return immediately after SIGKILL. Wait for stdio close too.
  const closed = Promise.withResolvers()
  transport.onclose = closed.resolve
  let closing
  async function close() {
    return closing ??= bounded(client.close().then(() => closed.promise), 'MCP close', 6000)
  }
  scope.closeMcp = close
  await bounded(client.connect(transport), 'MCP connect', 10000)
  const listed = await bounded(client.listTools(), 'MCP listTools', 10000)
  const expected = structuredClone(catalog)
  // The listing states memory_propose's condition in words instead of a top-level allOf.
  const proposal = expected.tools.find(t => t.name === 'memory_propose').inputSchema
  delete proposal.allOf
  proposal.properties.target_id.description = 'Approved wiki ID to replace. Required when kind is correction.'
  expected.tools.push(episodeTool)
  assert.deepEqual(listed, expected)

  let callCount = 0
  async function call(name, args) {
    callCount++
    const t0 = performance.now()
    const remaining = scope.deadline - t0
    if (remaining <= 0) throw new Error(`MCP ${name} #${callCount}: arm deadline exceeded`)
    const request = client.callTool({ name, arguments: args })
    const result = await bounded(scope.worker ? Promise.race([request, scope.worker.failed]) : request,
      `MCP ${name} #${callCount}`, Math.min(10000, remaining))
    const elapsedMs = performance.now() - t0
    const body = JSON.parse(result.content[0].text)
    if (result.isError) {
      return { ok: false, elapsedMs, body }
    }
    assert.deepEqual(body, result.structuredContent)
    const validator = outputValidators.get(name)
    assert.ok(validator(body), JSON.stringify(validator.errors))
    return { ok: true, elapsedMs, body }
  }
  return {
    call,
    getCallCount: () => callCount,
    close
  }
}

function seedBenchmarkProject(f) {
  const wikiCount = 10
  const checkCount = 4
  const checkIds = []
  for (let i = 0; i < checkCount; i++) {
    const res = check(f.binding, `T-bench-${i}`, [], [process.execPath, '-e', 'process.exit(0)'], undefined, `bench-check-${i}`)
    checkIds.push(res.evidence_id)
  }
  const approvedWikiIds = []
  withProject(f.binding, p => {
    for (let i = 0; i < wikiCount; i++) {
      const claim = `벤치마크 기준 정책 ${i}: 항상 캐시 일관성과 읽기 성능을 보장한다`
      const prop = propose(p, {
        request_id: `seed-wiki-${i}`,
        task_id: `T-bench-${i % checkCount}`,
        kind: 'decision',
        basis: 'user_statement',
        claim,
        evidence_ids: [checkIds[i % checkCount]]
      })
      const r = review(p, prop.proposal_id)
      const app = approve(p, prop.proposal_id, r.digest)
      approvedWikiIds.push(app.wiki_id)
    }
  })

  // Large background session corpus: 10 sessions x 80 turns (800 events total) with decisions + checks
  const bgSessionCount = 10
  const turnsPerSession = 80
  const bgSessionKeys = []
  for (let s = 0; s < bgSessionCount; s++) {
    const sid = `bg-large-sess-${String(s).padStart(2, '0')}`
    const tid = `T-bench-${s % checkCount}`
    const evId = checkIds[s % checkCount]
    const turns = []
    for (let k = 0; k < turnsPerSession / 2; k++) {
      if (k === 0) {
        turns.push({
          role: 'user',
          id: `${sid}-u-${k}`,
          text: `task_id=${tid} 근거 ${evId}. 앞으로 대형 세션 ${s}의 모든 인덱스는 비차단 방식으로 처리하기로 결정한다.`
        })
      } else {
        turns.push({
          role: 'user',
          id: `${sid}-u-${k}`,
          text: `세션 ${s} 턴 ${k}: 성능 측정과 락 경합을 점검하고 로그 ${'내용 '.repeat(18)} 확인해 주세요.`
        })
      }
      turns.push({
        role: 'assistant',
        id: `${sid}-a-${k}`,
        text: `변경: 세션 ${s} 턴 ${k} 처리 완료. ${'세부 결과 '.repeat(14)}`
      })
    }
    writeCodexSession(join(f.logs, `${sid}.jsonl`), f.root, sid, turns, `2026-12-15T02:${String(s).padStart(2, '0')}:00.000Z`)
    bgSessionKeys.push(localKey(f.binding.project_id, 'codex', sid))
  }

  f.approveScope()
  f.registerSchedule()

  return {
    wikiCount,
    checkCount,
    checkIds,
    approvedWikiIds,
    bgSessionCount,
    turnsPerSession,
    totalBgEvents: bgSessionCount * turnsPerSession,
    bgSessionKeys
  }
}

function spawnBgScheduledWorker(root, home, rounds) {
  const syncModuleUrl = pathToFileURL(resolve('dist/adapters/sessions/sync.js')).href
  const bindingsModuleUrl = pathToFileURL(resolve('dist/store/bindings.js')).href
  const code = `
    import { current } from ${JSON.stringify(bindingsModuleUrl)}
    import { runSync } from ${JSON.stringify(syncModuleUrl)}
    const binding = current()
    const cpuStart = process.cpuUsage()
    const windows = []
    let readBytes = 0
    let yields = 0
    let syncedRuns = 0
    process.stdout.write('BG_READY\\n')
    for (let i = 0; i < ${rounds}; i++) {
      const start = Date.now()
      const res = await runSync(binding, {}, 'scheduled')
      const end = Date.now()
      windows.push({ start, end, status: res.status, reason: res.reason ?? null, added: res.added_events })
      readBytes += res.metrics.read_bytes
      if (res.status === 'partial' && res.reason === 'CONTENTION_YIELD') yields++
      else syncedRuns++
    }
    const cpu = process.cpuUsage(cpuStart)
    process.stdout.write('BG_RESULT:' + JSON.stringify({
      windows,
      read_bytes: readBytes,
      yields,
      synced_runs: syncedRuns,
      cpu_user_ms: Number((cpu.user / 1000).toFixed(3)),
      cpu_system_ms: Number((cpu.system / 1000).toFixed(3))
    }) + '\\n')
  `
  return spawn(process.execPath, ['--input-type=module', '-e', code], {
    cwd: root,
    env: { ...process.env, MOONSHOT_MEMORY_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe']
  })
}

async function runArm(_t, armName, mode, spawnWorker = spawnBgScheduledWorker) {
  const scope = { deadline: performance.now() + 45000 }
  const errors = []
  let result
  try {
    const f = setupFixture(`moonmem-arm-${armName}-`, cleanup => { scope.remove = cleanup })
    result = await measureArm(f, mode, scope, spawnWorker)
  } catch (error) {
    errors.push(error)
  } finally {
    const children = await Promise.allSettled([scope.worker?.close(), scope.closeMcp?.()])
    for (const child of children) {
      if (child.status === 'rejected' && !errors.includes(child.reason)) errors.push(child.reason)
    }
    try {
      scope.remove?.()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, `Arm ${armName}: ${errors.map(e => e.message).join('; ')}`, { cause: errors[0] })
  }
  if (errors.length) throw errors[0]
  return result
}

async function measureArm(f, mode, scope, spawnWorker) {
  const seed = seedBenchmarkProject(f)
  const dbSizeBefore = existsSync(f.dbPath) ? statSync(f.dbPath).size : 0
  const fgCpuStart = process.cpuUsage()

  // 1. Cold latency: fresh MCP stdio process startup + first memory_recall
  const coldStart = performance.now()
  const mcp = await connectMcp(f.root, f.home, f.binding.binding_id, scope)
  const coldRecall = await mcp.call('memory_recall', { query: '캐시 일관성' })
  const coldMs = Number((performance.now() - coldStart).toFixed(3))
  assert.equal(coldRecall.ok, true)

  // Start background scheduled sync worker for Arms B & C BEFORE warm foreground workload to guarantee overlap
  if (mode === 'B' || mode === 'C') {
    scope.worker = watchWorker(spawnWorker(f.root, f.home, 3))
    await scope.worker.ready
  }

  // 2. Warm foreground workload: 20 recall + 20 read + 20 propose writes (+ summary CLI in Arm C)
  const warmRecallN = 20
  const warmReadN = 20
  const fgWriteN = 20
  const warmRecallLat = []
  const warmReadLat = []
  const fgWriteLat = []
  const fgWindows = []
  let fgLockErrors = 0
  let fgFailures = 0
  let summaryRuns = 0
  let walPeakBytes = 0

  const sampleWal = () => {
    const walPath = f.dbPath + '-wal'
    // The last connection to close removes the file, so ask once instead of checking first.
    walPeakBytes = Math.max(walPeakBytes, statSync(walPath,{throwIfNoEntry:false})?.size ?? 0)
  }

  // Canonical payload captures for schema/payload invariance check across arms
  let canonicalRecallPayload
  let canonicalReadPayload
  const targetReadIds = seed.approvedWikiIds.slice(0, 3)

  for (let i = 0; i < warmRecallN; i++) {
    const ws = Date.now()
    const r = await mcp.call('memory_recall', { query: '캐시 일관성' })
    const we = Date.now()
    fgWindows.push({ start: ws, end: we, op: 'recall' })
    sampleWal()
    if (!r.ok) {
      fgFailures++
      if (r.body?.code === 'BUSY') fgLockErrors++
    } else {
      warmRecallLat.push(r.elapsedMs)
      if (!canonicalRecallPayload) canonicalRecallPayload = r.body
    }

    const rs = Date.now()
    const rd = await mcp.call('memory_read', { ids: targetReadIds })
    const re = Date.now()
    fgWindows.push({ start: rs, end: re, op: 'read' })
    sampleWal()
    if (!rd.ok) {
      fgFailures++
      if (rd.body?.code === 'BUSY') fgLockErrors++
    } else {
      warmReadLat.push(rd.elapsedMs)
      if (!canonicalReadPayload) canonicalReadPayload = rd.body
    }

    if (i < fgWriteN) {
      const ps = Date.now()
      const pr = await mcp.call('memory_propose', {
        request_id: `fg-propose-${i}`,
        task_id: `T-bench-${i % seed.checkCount}`,
        kind: 'decision',
        basis: 'user_statement',
        claim: `전경 수동 제안 ${i}: 항상 전경 쓰기 응답성을 보장한다`,
        evidence_ids: [seed.checkIds[i % seed.checkCount]]
      })
      const pe = Date.now()
      fgWindows.push({ start: ps, end: pe, op: 'propose' })
      sampleWal()
      if (!pr.ok) {
        fgFailures++
        if (pr.body?.code === 'BUSY') fgLockErrors++
      } else {
        fgWriteLat.push(pr.elapsedMs)
      }
    }

    if (mode === 'C' && i % 4 === 0) {
      const sumRes = spawnSync(process.execPath, [entry, 'status', '--summary', '--quiet'], {
        cwd: f.root,
        env: f.env,
        encoding: 'utf8',
        timeout: 10000
      })
      assert.equal(sumRes.status, 0, `summary #${summaryRuns + 1}: ${sumRes.error?.message ?? sumRes.stderr}`)
      summaryRuns++
    }
  }

  let bgResult = { windows: [], read_bytes: 0, yields: 0, synced_runs: 0, cpu_user_ms: 0, cpu_system_ms: 0 }
  if (scope.worker) {
    bgResult = await scope.worker.done
  }

  const expectedMcpCalls = 1 + warmRecallN + warmReadN + fgWriteN
  const actualMcpCalls = mcp.getCallCount()
  const extraMcpCalls = actualMcpCalls - expectedMcpCalls
  await mcp.close()

  const fgCpu = process.cpuUsage(fgCpuStart)
  const dbSizeAfter = existsSync(f.dbPath) ? statSync(f.dbPath).size : 0

  // Compute true temporal overlap between background sync windows and foreground operations
  let overlapMs = 0
  let overlappingFgOps = 0
  if (bgResult.windows.length > 0) {
    const bgMin = Math.min(...bgResult.windows.map(w => w.start))
    const bgMax = Math.max(...bgResult.windows.map(w => w.end))
    const fgMin = Math.min(...fgWindows.map(w => w.start))
    const fgMax = Math.max(...fgWindows.map(w => w.end))
    overlapMs = Math.max(0, Math.min(bgMax, fgMax) - Math.max(bgMin, fgMin))
    for (const fg of fgWindows) {
      if (bgResult.windows.some(bg => bg.start <= fg.end && bg.end >= fg.start)) {
        overlappingFgOps++
      }
    }
  }

  // Final catch-up sync for Arms B & C -> verify 0 missing, 0 duplicates
  let recovery = { missing: 0, duplicates: 0, sessions: 0, events: 0, proposals: 0 }
  if (mode === 'B' || mode === 'C') {
    const catchup = await runSync(f.binding, {}, 'scheduled')
    assert.equal(catchup.status, 'synced')
    let totalEvents = 0
    let missing = 0
    let duplicates = 0
    for (const sk of seed.bgSessionKeys) {
      const cp = checkpoint(f.binding, sk)
      if (!cp) {
        missing += seed.turnsPerSession
        continue
      }
      totalEvents += cp.count
      if (cp.count < seed.turnsPerSession) missing += (seed.turnsPerSession - cp.count)
      if (cp.count > seed.turnsPerSession) duplicates += (cp.count - seed.turnsPerSession)
    }
    const repeat = await runSync(f.binding, {}, 'scheduled')
    assert.equal(repeat.status, 'synced')
    if (repeat.added_events > 0 || repeat.boundaries.proposal_ids.length > 0) {
      duplicates += repeat.added_events + repeat.boundaries.proposal_ids.length
    }
    const pendingCount = withProject(f.binding, p => pendingReviews(p).pending.length)
    const expectedProposals = fgWriteN + seed.bgSessionCount
    if (pendingCount < expectedProposals) missing += (expectedProposals - pendingCount)
    if (pendingCount > expectedProposals) duplicates += (pendingCount - expectedProposals)
    recovery = {
      missing,
      duplicates,
      sessions: seed.bgSessionKeys.length,
      events: totalEvents,
      proposals: pendingCount
    }
  }

  const combinedWarmRead = [...warmRecallLat, ...warmReadLat]
  return {
    arm: mode,
    cold_mcp_recall_ms: coldMs,
    samples: { warm_recall_n: warmRecallLat.length, warm_read_n: warmReadLat.length, fg_write_n: fgWriteLat.length, summary_runs: summaryRuns },
    warm_recall_p50_ms: percentile(warmRecallLat, 50),
    warm_recall_p95_ms: percentile(warmRecallLat, 95),
    warm_read_p50_ms: percentile(warmReadLat, 50),
    warm_read_p95_ms: percentile(warmReadLat, 95),
    warm_combined_read_p50_ms: percentile(combinedWarmRead, 50),
    warm_combined_read_p95_ms: percentile(combinedWarmRead, 95),
    fg_write_p50_ms: percentile(fgWriteLat, 50),
    fg_write_p95_ms: percentile(fgWriteLat, 95),
    overlap: {
      overlap_ms: overlapMs,
      overlapping_fg_ops: overlappingFgOps,
      bg_runs: bgResult.windows.length,
      bg_yields: bgResult.yields,
      bg_synced_runs: bgResult.synced_runs
    },
    cpu_ms: {
      foreground_user_ms: Number((fgCpu.user / 1000).toFixed(3)),
      foreground_system_ms: Number((fgCpu.system / 1000).toFixed(3)),
      background_user_ms: bgResult.cpu_user_ms,
      background_system_ms: bgResult.cpu_system_ms,
      attribution: 'foreground=parent_test_and_mcp_client_ops; background=scheduled_sync_child_process'
    },
    disk_io: {
      background_read_bytes: bgResult.read_bytes,
      db_size_before_bytes: dbSizeBefore,
      db_size_after_bytes: dbSizeAfter,
      db_growth_bytes: Math.max(0, dbSizeAfter - dbSizeBefore),
      wal_peak_bytes: walPeakBytes,
      attribution: 'background_read_bytes=scheduled_child_process; db_growth_bytes=combined_sqlite_writes'
    },
    foreground_lock_errors: fgLockErrors,
    foreground_failures: fgFailures,
    extra_mcp_calls: extraMcpCalls,
    canonicalRecallPayload,
    canonicalReadPayload,
    recovery
  }
}

export { runArm, createFixture, writeCodexSession }
