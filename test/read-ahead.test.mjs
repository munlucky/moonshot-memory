import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import * as zod from 'zod'
import { z } from '../dist/domain/z.js'
import { base, hash } from '../dist/domain/records.js'
import { bind } from '../dist/store/bindings.js'
import { readAhead } from '../dist/store/read-ahead.js'
import { readStableFile } from '../dist/store/read-stable.js'
import { encode, withDoctorAsync, withProject, withReindexAsync, withSummarySnapshot } from '../dist/store/project.js'

const N = 1200
function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'read-ahead-'))
  const before = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  t.after(() => {
    if (before === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = before
    rmSync(dir, { recursive: true, force: true })
  })
  mkdirSync(join(dir, 'work'))
  const b = bind(join(dir, 'work')), files = []
  const root = withProject(b, p => p.root)
  for (let i = 0; i < N; i++) {
    const e = base(b.project_id, 'T' + i % 3, 'case ' + String(i).padStart(4, '0') + ' 한글')
    const file = join(root, 'evidence', e.id + '.json')
    writeFileSync(file, encode({ ...e, kind: 'evidence', source: 'check', label: 'case', observed: 'passed', observed_at: e.recorded_at, exit_code: 0, refs: [], watched: [] }))
    files.push(file)
  }
  return { b, root, dir, files: files.sort() }
}
const seen = p => ({ records: p.entries.size, diagnostics: [...p.diagnostics],
  entries: [...p.entries].map(([id, e]) => [id, e.digest, JSON.stringify(e.record)]) })
const tables = root => {
  const db = new DatabaseSync(join(root, 'index.sqlite'), { readOnly: true })
  try {
    return ['docs', 'refs', 'record_meta', 'evidence_meta', 'review_tokens', 'layer_stats', 'file_marks', 'source_dirs']
      .map(name => db.prepare(`SELECT * FROM ${name} ORDER BY 1,2`).all())
      .concat([db.prepare('SELECT rowid,title,body FROM search ORDER BY rowid').all()])
  } finally { db.close() }
}

test('threads return the same bytes, digest and identity as a direct read', async t => {
  const { files } = store(t)
  const queue = files.map((path, i) => ({ path, known: i % 2 ? readStableFile(path).mark : i % 4 ? 'old' : undefined }))
  queue[N - 2] = { path: files[N - 2] + '.missing' }
  // Asking for a file tells the threads that it was passed, so ask once, after a pause that grows on a busy machine.
  let ahead, last
  for (let pause = 500; pause <= 8000 && !last; pause *= 2) {
    ahead = readAhead(queue)
    await sleep(pause)
    last = ahead.take(0)
  }
  assert.ok(last, 'threads read the whole list when the caller does nothing')
  assert.equal(ahead.take(N - 2), undefined)
  for (const i of [0, 1, 2, 3, N - 1]) {
    const direct = readStableFile(files[i]), read = ahead.take(i)
    assert.deepEqual({ ...read, bytes: read.bytes.toString() }, { bytes: direct.bytes.toString(), mark: direct.mark, digest: hash(direct.bytes) })
  }
  ahead.stop()
  assert.equal(readAhead(queue.slice(0, 10)).take(0), undefined)
  for (const name of ['app', 'serve']) assert.match(readFileSync(new URL(`../dist/cli/${name}.js`, import.meta.url), 'utf8'), /\.\.\/store\/read-ahead-worker\.js/)
  assert.ok(existsSync(new URL('../dist/cli/../store/read-ahead-worker.js', import.meta.url)))
})

test('synchronous and asynchronous whole-store scans agree on every kind of damage', async t => {
  const { b, root, dir, files } = store(t)
  const sync = withProject(b, seen, true), first = tables(root)
  assert.equal(sync.records, N)
  assert.deepEqual(await withReindexAsync(b, seen), sync)
  assert.deepEqual(tables(root), first)
  // Damage at both ends and in the middle, so the caller and the threads both meet it.
  const at = [2, 3, 4, 5, 6, 7, N / 2, N - 7, N - 6, N - 5, N - 4, N - 3, N - 2], original = new Map(at.map(i => [i, readFileSync(files[i])]))
  const same = i => { // Same length and same modification time.
    const s = statSync(files[i])
    writeFileSync(files[i], original.get(i).toString().replace('case 0', 'case 9').replace('case 1', 'case 9'))
    utimesSync(files[i], s.atime, s.mtime)
  }
  const damage = [same, i => writeFileSync(files[i], Buffer.from([0xc0, 0x80])), i => writeFileSync(files[i], ''),
    i => { writeFileSync(files[i] + '.x', original.get(i).toString().replace('passed', 'failed')); renameSync(files[i] + '.x', files[i]) },
    i => { unlinkSync(files[i]); mkdirSync(files[i]) },
    i => writeFileSync(files[i], original.get(i).toString().replace('{', '{"extra":1,'))]
  damage.forEach((change, k) => { change(at[k]); change(at.at(-1 - k)) })
  let extra = 0
  try {
    unlinkSync(files[N / 2])
    symlinkSync(files[0], files[N / 2], 'file')
  } catch { writeFileSync(files[N / 2], '{}') } // Links need a privilege on Windows.
  linkSync(files[1], join(root, 'evidence', '00000000-0000-4000-8000-000000000000.json')); extra++
  const damaged = withProject(b, seen)
  assert.equal(damaged.diagnostics.length, at.length + extra)
  assert.equal(damaged.records, N - at.length)
  assert.deepEqual(await withDoctorAsync(b, () => {}), { records: damaged.records, diagnostics: damaged.diagnostics })
  assert.equal((await withSummarySnapshot(b, () => 1)).index_state, 'stale')
  unlinkSync(join(root, 'evidence', '00000000-0000-4000-8000-000000000000.json'))
  for (const i of at) { rmSync(files[i], { recursive: true, force: true }); writeFileSync(files[i], original.get(i)) }
  assert.deepEqual(withProject(b, seen), sync)
  assert.equal((await withSummarySnapshot(b, () => 1)).index_state, 'ready')
  assert.ok(dir)
})

test('an object reader gives the results of zod however often it runs', () => {
  const make = z => { const inner = z.strictObject({ k: z.enum(['a', 'b']), d: z.string().optional() })
    return z.strictObject({ s: z.string().min(1).max(3), n: z.number().int(), l: z.array(inner), o: inner.optional(), u: z.unknown(), e: z.string().min(2).nullable(), 'x-y': z.boolean().optional(), f: z.number().default(7) }) }
  const ours = make(z), theirs = make(zod.z)
  const good = { u: 1, s: 'ab', n: 1, l: [{ d: 'q', k: 'a' }], e: null }
  const cases = [good, { ...good, o: undefined }, { ...good, o: { k: 'b', d: undefined } }, { ...good, 'x-y': true, f: 1 }, { ...good, 'x-y': null }, { ...good, z: 1 },
    { ...good, l: [{ k: 'c' }] }, { ...good, l: [{ k: 'a', q: 1 }] }, { ...good, s: '' }, { ...good, s: 'abcd' }, { ...good, s: '😀😀😀' }, { ...good, s: '😀😀😀😀' }, { ...good, s: '😀😀😀a' },
    { ...good, e: '😀' }, { ...good, e: '😀a' }, { ...good, e: 'a' }, { ...good, u: undefined }, { ...good, n: 1.5 }, null, [], 'x', 1, undefined,
    ...Object.keys(good).map(key => { const { [key]: _, ...rest } = good; return rest }), JSON.parse('{"__proto__":{"s":"a"},"n":1}')]
  for (let round = 0; round < 12; round++) for (const [i, value] of cases.entries()) {
    const a = ours.safeParse(value), e = theirs.safeParse(value)
    assert.equal(a.success, e.success, round + ':' + i)
    if (a.success) { assert.deepEqual(a.data, e.data); assert.deepEqual(Object.keys(a.data), Object.keys(e.data)) }
  }
})
