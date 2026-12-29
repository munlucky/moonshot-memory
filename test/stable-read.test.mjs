import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs, { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bind } from '../dist/store/bindings.js'
import { base, hash } from '../dist/domain/records.js'
import { stamp } from '../dist/store/recall-catalog.js'
import { withDoctorAsync, withProject, withReindexAsync } from '../dist/store/project.js'

// Read only, also with the flags that are added outside Windows.
const reading = flags => (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0
const wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const info = p => ({records:p.entries.size, diagnostics:p.diagnostics})
const modes = {
  'sync doctor': b => withProject(b, info),
  'async doctor': b => withDoctorAsync(b, () => {}),
  'async reindex': b => withReindexAsync(b, info),
  'sync reindex': b => withProject(b, info, true)
}

function store(t, n = 6) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'moon-stable-')))
  const before = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  t.after(() => {
    if (before === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = before
    rmSync(dir, {recursive:true, force:true})
  })
  const root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root)
  const ids = withProject(b, p => Array.from({length:n}, (_, i) => {
    const r = base(b.project_id, 'T', 'row ' + i)
    p.save({...r, kind:'evidence', source:'check', label:'row ' + i, observed:'passed', observed_at:r.recorded_at,
      exit_code:0, refs:[], watched:i === 5 ? Array.from({length:1200}, (_, k) => ({path:'file' + k, sha256:'a'.repeat(64)})) : []})
    return r.id
  }))
  const data = join(dir, 'home', 'projects', b.project_id)
  return {b, data, file:i => join(data, 'evidence', ids[i] + '.json'), name:i => 'evidence/' + ids[i] + '.json'}
}

test('a write between the read and the identity check is never accepted as unchanged', async t => {
  const {b, file, name} = store(t)
  const target = file(2), original = readFileSync(target), changed = Buffer.from(original.toString().replaceAll('row 2', 'row X'))
  assert.equal(changed.length, original.length)
  for (const [mode, scan] of Object.entries(modes)) {
    await withReindexAsync(b, info)
    wait(30)
    const {atime, mtime} = statSync(target), opened = new Set()
    let hits = 0
    const change = fd => {
      if (!opened.delete(fd)) return
      hits++
      writeFileSync(target, changed)
      utimesSync(target, atime, mtime)
    }
    const {openSync, open, readSync, read} = fs
    fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); if (!hits && p === target && reading(a[0])) opened.add(fd); return fd }
    fs.open = (p, flags, cb) => open(p, flags, (e, fd) => { if (!hits && !e && p === target && reading(flags)) opened.add(fd); cb(e, fd) })
    fs.readSync = (fd, ...a) => { const n = readSync(fd, ...a); change(fd); return n }
    fs.read = (fd, ...a) => { const cb = a.pop(); read(fd, ...a, (e, n) => { change(fd); cb(e, n) }) }
    syncBuiltinESMExports()
    let result
    try { result = await scan(b) } finally {
      Object.assign(fs, {openSync, open, readSync, read})
      syncBuiltinESMExports()
    }
    assert.equal(hits, 1, mode)
    assert.deepEqual(result, {records:5, diagnostics:[name(2)]}, mode)
    writeFileSync(target, original)
    assert.deepEqual(await scan(b), {records:6, diagnostics:[]}, mode)
  }
})

test('the recorded identity ends with a rename, a link and a replacement', t => {
  const {file} = store(t)
  const target = file(0), other = target + '.moved'
  for (const change of [
    () => { renameSync(target, other); renameSync(other, target) },
    () => { linkSync(target, other); unlinkSync(other) },
    () => { const text = readFileSync(target), {atime, mtime} = statSync(target); unlinkSync(target); writeFileSync(target, text); utimesSync(target, atime, mtime) }
  ]) {
    const before = stamp(target)
    wait(30)
    change()
    assert.notEqual(stamp(target), before)
  }
})

test('scans do not depend on the recorded marks, and read records larger than the shared buffer', async t => {
  const {b, data, file, name} = store(t)
  assert.ok(statSync(file(5)).size > 65_536)
  const sql = change => { const db = new DatabaseSync(join(data, 'index.sqlite')); try { db.exec(change) } finally { db.close() } }
  const large = readFileSync(file(5))
  for (const [mode, scan] of Object.entries(modes)) {
    for (const damage of ["UPDATE file_marks SET mark='0:0:0:0:0'", 'DELETE FROM file_marks', 'DROP TABLE file_marks',
      'DROP TABLE file_marks; CREATE TABLE file_marks(id TEXT, mark BLOB)']) {
      await withReindexAsync(b, info)
      sql(damage)
      assert.deepEqual(await scan(b), {records:6, diagnostics:[]}, mode + ' ' + damage)
    }
    await withReindexAsync(b, info)
    writeFileSync(file(5), Buffer.concat([large, Buffer.from(' ')]))
    assert.deepEqual(await scan(b), {records:5, diagnostics:[name(5)]}, mode)
    writeFileSync(file(5), large)
    assert.deepEqual(await scan(b), {records:6, diagnostics:[]}, mode)
  }
})

test('the one-shot digest is the same for text, bytes and lone surrogates', () => {
  for (const value of ['', 'abc', '한글 캐시', '\ud800x\udc00', 'a\0b', 'x'.repeat(100_000), Buffer.from([0, 255, 192, 128])])
    assert.equal(hash(value), createHash('sha256').update(value).digest('hex'))
})
