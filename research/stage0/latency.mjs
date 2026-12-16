import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const sizes = [1000, 10000]
const samples = 50

export function benchmarkEnv(dir) {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    MOONSHOT_MEMORY_HOME: join(dir, 'home'), MOONSHOT_MEMORY_BENCH_MODE: 'indexed',
    MOONSHOT_MEMORY_BENCH_SIZES: sizes.join(','), MOONSHOT_MEMORY_BENCH_SAMPLES: String(samples)
  }
}

export function summarizeLatency(rows, planned = sizes, count = samples) {
  assert.deepEqual(rows.map(r => r.size), planned)
  return rows.map(({ size, samples, query, report }) => {
    assert.equal(query, '캐시')
    assert.equal(samples, count)
    assert.deepEqual(Object.keys(report), ['indexed'])
    const m = report.indexed
    const times = m.warm_samples_ms
    assert.ok(Array.isArray(times) && times.length === count && count > 0)
    const fields = ['first_with_mcp_ms', 'warm_p50_ms', 'warm_p95_ms', 'warm_service_p50_ms',
      'warm_reconcile_p50_ms', 'memory_recall_once_ms', 'memory_read_once_ms', 'memory_resume_once_ms']
    assert.deepEqual(Object.keys(m).sort(), [...fields, 'warm_samples_ms'].sort())
    for (const t of [...times, ...fields.map(k => m[k])]) {
      assert.ok(Number.isFinite(t) && t >= 0 && Math.round(t * 10) / 10 === t)
    }
    // Nearest rank commutes with the benchmark's monotone rounding to tenths.
    const sorted = [...times].sort((a, b) => a - b)
    const rank = q => sorted[Math.ceil(count * q) - 1]
    assert.equal(m.warm_p50_ms, rank(.5))
    assert.equal(m.warm_p95_ms, rank(.95))
    return { size, firstCalls: 1, firstMs: m.first_with_mcp_ms, warmCalls: count,
      warmP50Ms: rank(.5), warmP95Ms: rank(.95), serviceP50Ms: m.warm_service_p50_ms }
  })
}

export function runLatency() {
  const dir = mkdtempSync(join(tmpdir(), 'stage0-speed-'))
  try {
    const child = spawnSync(process.execPath, ['research/recall-benchmark.mjs'], {
      cwd: root, env: benchmarkEnv(dir), encoding: 'utf8', timeout: 570000
    })
    if (child.status !== 0) throw new Error('benchmark exit', { cause: child.error })
    return { mode: 'indexed', watchedFiles: 0, measurements:
      summarizeLatency(child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))) }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
