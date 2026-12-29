import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'moonmem-real-start-'))
const before = process.env.MOONSHOT_MEMORY_HOME
process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
// Count the Git processes of one call. The modules see this replacement because they import it afterwards.
let asked = []
const { execFile } = childProcess
childProcess.execFile = (file, args, ...rest) => { asked.push(args.slice(3)); return execFile(file, args, ...rest) }
syncBuiltinESMExports()
const { bind, home } = await import('../dist/store/bindings.js')
const { placeCards } = await import('../dist/store/work-card.js')
const { headState } = await import('../dist/adapters/git/head.js')
const { enableSync, hasSyncState, loadSyncState, saveSyncState } = await import('../dist/adapters/sessions/sync-state.js')
test.after(() => {
  childProcess.execFile = execFile
  syncBuiltinESMExports()
  if (before === undefined) delete process.env.MOONSHOT_MEMORY_HOME
  else process.env.MOONSHOT_MEMORY_HOME = before
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim()
let made = 0
const commit = cwd => { git(cwd, 'commit', '-q', '--allow-empty', '-m', 'c' + made++); return git(cwd, 'rev-parse', 'HEAD') }

test('cards keep what Git said about two commits, and nothing else', async () => {
  const root = join(dir, 'repo')
  mkdirSync(root)
  git(root, 'init', '-q', '-b', 'main')
  const first = commit(root), second = commit(root)
  git(root, 'checkout', '-q', '-b', 'side', first)
  const side = commit(root)
  git(root, 'checkout', '-q', 'main')
  const b = bind(root), folder = join(home(), 'projects', b.project_id), kept = join(folder, 'card-places.json')
  mkdirSync(folder, { recursive: true })
  const at = new Date().toISOString(), missing = 'a'.repeat(40)
  const cards = heads => writeFileSync(join(folder, 'work-cards.json'), JSON.stringify({ read: [], made: [], cards: heads.map((head, i) =>
    ({ session_key: String(i), host: 'codex', events: 1, at, branch: 'main', head, goal: 'g' + i, done: [], next: [], dead_ends: [], decided: [] })) }))
  const look = async () => { asked = []; const out = (await placeCards(b, root)).map(({ here, note }) => [here, note]); return [out, asked.length] }
  // The same answers without the kept numbers.
  const fresh = async () => { rmSync(kept, { force: true }); return look() }

  cards([first, second])
  const [notes, processes] = await fresh()
  assert.equal(processes, 2)
  assert.match(JSON.stringify(notes), /1 commit since/)
  assert.deepEqual(await look(), [notes, 0])
  // Another branch, an unknown commit: only a number is kept.
  cards([side, missing])
  const [others] = await fresh()
  assert.ok(others.every(([here, note]) => !here && /not part of the current branch/.test(note)))
  assert.deepEqual(await look(), [others, 3])
  // HEAD moves, a packed ref, a detached HEAD, a linked worktree.
  cards([first, second])
  await look()
  commit(root)
  const [moved, again] = await look()
  assert.ok(again > 0)
  assert.match(JSON.stringify(moved), /2 commits since/)
  assert.deepEqual((await fresh())[0], moved)
  git(root, 'pack-refs', '--all')
  assert.deepEqual(await look(), [moved, 0])
  assert.equal(headState(root)[0], git(root, 'rev-parse', 'HEAD'))
  git(root, 'worktree', 'add', '-q', '--detach', join(dir, 'linked'), first)
  assert.equal(headState(join(dir, 'linked'))[0], first)
  // A replaced commit changes the history, so the kept number does not count.
  git(root, 'replace', git(root, 'rev-parse', 'HEAD'), second)
  const [replaced, asks] = await look()
  assert.ok(asks > 0)
  assert.deepEqual((await fresh())[0], replaced)
  git(root, 'replace', '-d', git(root, 'rev-parse', '--no-replace-objects', 'HEAD').split('\n').at(-1))
  // Damage only means asking again.
  for (const bad of ['', '[]', 'null', JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(readFileSync(kept))).map(k => [k, 'x'])))]) {
    await look()
    writeFileSync(kept, bad)
    assert.deepEqual((await look())[0], moved)
  }
})

test('a checked state is not checked twice, and every other state is', () => {
  const root = join(dir, 'state'), logs = join(dir, 'logs'), scope = join(dir, 'scope.json')
  mkdirSync(root); mkdirSync(logs)
  git(root, 'init', '-q')
  const b = bind(root)
  assert.equal(hasSyncState(b), false)
  writeFileSync(scope, JSON.stringify([{ source: 'codex', root: logs }]))
  enableSync(b, scope, enableSync(b, scope).digest)
  const folder = join(home(), 'projects', b.project_id), mark = join(folder, 'checked-sync-' + b.binding_id + '.json')
  const own = join(folder, 'sync-' + b.binding_id + '.json'), file = existsSync(own) ? own : join(folder, 'collection', 'sync-state.json')
  const good = readFileSync(file, 'utf8'), state = loadSyncState(b), saved = readFileSync(mark, 'utf8')
  assert.equal(hasSyncState(b), true)
  rmSync(mark)
  assert.deepEqual(loadSyncState(b), state)
  assert.equal(hasSyncState(b), true)
  // An edit with a valid form is read, an edit with a wrong form is refused, with and without the old mark.
  for (const old of [undefined, saved, 'x', '{}']) {
    if (old !== undefined) writeFileSync(mark, old)
    writeFileSync(file, good.replace('"active"', '"paused"'))
    assert.equal(loadSyncState(b).status, 'paused')
    for (const bad of [good.replace('"active"', '"other"'), good.replace('{', '{"extra":1,'), good.slice(0, -9), '']) {
      writeFileSync(file, bad)
      assert.throws(() => loadSyncState(b))
      assert.throws(() => hasSyncState(b))
    }
    writeFileSync(file, good)
    assert.deepEqual(loadSyncState(b), state)
  }
  // The mark follows the next save.
  saveSyncState(b, { ...state, status: 'paused' }, state)
  assert.notEqual(readFileSync(mark, 'utf8'), saved)
  assert.equal(loadSyncState(b).status, 'paused')
})

test('the tag of the check is raised together with the schema', async () => {
  const { hash } = await import('../dist/domain/records.js')
  const text = path => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  const state = text('../src/adapters/sessions/sync-state.ts')
  const part = (s, from, to) => { const i = s.indexOf(from), j = s.indexOf(to, i); assert.ok(i >= 0 && j > i, from); return s.slice(i, j) }
  const schema = part(state, 'const syncSourceStatus=', 'export type SyncState=') + part(text('../src/adapters/sessions/discover.ts'), 'scopeSchema', '\n\n') +
    ['cursor', 'parserContext', 'key', 'agySource'].map(name => part(text('../src/domain/session.ts'), 'export const ' + name, '\nexport ')).join('')
  // If this fails, raise CHECKED in sync-state.ts, then write the new digest here.
  assert.deepEqual([part(state, "const CHECKED=", '\n'), hash(schema).slice(0, 16)], ["const CHECKED='sync state 1'", '3db2bdc9ef1f3a05'])
})
