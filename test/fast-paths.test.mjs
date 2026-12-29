import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z as real } from 'zod'
import { bind, forServer } from '../dist/store/bindings.js'
import { cardBlock, saveCards } from '../dist/store/work-card.js'
import { closeConnections, encode, keepConnections, withProject, withReadOnlyProject, withReindexAsync, withSnapshot, withSummarySnapshot } from '../dist/store/project.js'
import { prepareRecall, recall } from '../dist/retrieval/query.js'
import { scopedSearch, scopedSearchBoth } from '../dist/retrieval/scoped-search.js'
import { prepareRules, prepareStandingRules, ruleBlock, standingRules } from '../dist/retrieval/standing-rules.js'
import { withBatchQuery, withQuery } from '../dist/store/recall-index.js'
import { directoryMark } from '../dist/store/recall-catalog.js'
import { docsizeTokens, rebuildLayerStats } from '../dist/store/index-seal.js'
import { base, catalog, reviewDigest } from '../dist/domain/records.js'
import { safeText } from '../dist/domain/screen.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { compile } from '../dist/domain/json-schema.js'
import { applyBatchReview, approve, pendingIds, pendingReviews, projectStatus, propose, review, reviewTask } from '../dist/domain/knowledge.js'
import { release, transaction } from '../dist/store/session-index.js'
import { discoverEntries } from '../dist/adapters/sessions/discover.js'
import { check } from '../dist/domain/check.js'
import { close, handoff, resume } from '../dist/domain/handoffs.js'
import { gitLayout } from '../dist/adapters/git/layout.js'
import { enableSync, runSync } from '../dist/adapters/sessions/sync.js'
import { z } from '../dist/domain/z.js'

function home(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'moonmem-fast-')))
  const old = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return dir
}

// Counts record files opened while run works.
function opened(t, root, run) {
  const spy = t.mock.method(fs, 'readFileSync'), open = t.mock.method(fs, 'openSync')
  syncBuiltinESMExports()
  try {
    run()
    return [...spy.mock.calls, ...open.mock.calls].map(c => String(c.arguments[0]))
      .filter(p => p.startsWith(root) && /[\\/](?:evidence|handoffs|closures|notes|wiki)[\\/][0-9a-f-]{36}\.(?:json|md)$/.test(p))
  } finally {
    spy.mock.restore()
    open.mock.restore()
    syncBuiltinESMExports()
  }
}

test('a write reads the records it names, and a damaged one among them brings back the full comparison', t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root), store = join(dir, 'home', 'projects', b.project_id)
  const ids = Array.from({ length: 12 }, (_, i) => check(b, 'T', [], [process.execPath, '-e', '0'], undefined, 'check ' + i).evidence_id)
  const save = (n, more = {}) => withProject(b, p => handoff(p, { task_id: 'T', request_id: 'h' + n, progress: 'p' + n, next_action: 'n', evidence_ids: [ids[0]], ...more }))
  let first
  const read = opened(t, store, () => { first = save(1).handoff_id })
  assert.ok(read.length > 0 && read.every(p => p.includes(ids[0]) || p.includes(first)), read.join('\n'))

  // A handoff that a closure ended stays closed without a walk over all records.
  withProject(b, p => close(p, 'T'))
  assert.throws(() => save(2, { previous_id: first }), { code: 'INVALID_REFERENCE' })
  assert.equal(withQuery(b, p => resume(p, { task_id: 'T' })).status, 'none')

  const file = join(store, 'evidence', ids[0] + '.json'), bytes = readFileSync(file)
  writeFileSync(file, bytes.toString().replace('check 0', 'check X'))
  assert.throws(() => save(3), { code: 'INVALID_REFERENCE' })
  assert.deepEqual(withProject(b, p => p.diagnostics), ['evidence/' + ids[0] + '.json'])
  writeFileSync(file, bytes)
  assert.equal(save(3).status, 'saved')

  // A file that appeared outside the program changes the folder mark, so the next write compares everything.
  const foreign = join(store, 'evidence', '00000000-0000-4000-8000-000000000000.json')
  writeFileSync(foreign, '{}\n')
  assert.equal(opened(t, store, () => save(4)).filter(p => p.includes(join(store, 'evidence'))).length >= 12, true)
  assert.deepEqual(withProject(b, p => p.diagnostics), ['evidence/00000000-0000-4000-8000-000000000000.json'])
})

const foreign = (b, store, label) => {
  const e = base(b.project_id, 'x', label)
  writeFileSync(join(store, 'evidence', e.id + '.json'), encode({ ...e, kind: 'evidence', source: 'check', label, observed_at: e.recorded_at, observed: 'passed', exit_code: 0, watched: [], refs: [] }))
}

test('one server answers a search and writes at once while the index still has to catch up', async t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root), store = join(dir, 'home', 'projects', b.project_id)
  withProject(b, p => handoff(p, { task_id: 'T', request_id: '0', progress: 'p', next_action: 'n', evidence_ids: [] }))
  const env = { ...process.env, MOONSHOT_MEMORY_BINDING: b.binding_id, MOONSHOT_MEMORY_AUTO_CHILD: '1' }
  const server = spawn(process.execPath, ['dist/cli/main.js', 'serve'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(done => server.once('close', done))
  try {
    const waiting = new Map(), send = m => server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
    let text = '', id = 0
    server.stdout.setEncoding('utf8').on('data', chunk => {
      text += chunk
      for (let end; (end = text.indexOf('\n')) >= 0;) {
        const m = JSON.parse(text.slice(0, end))
        text = text.slice(end + 1)
        waiting.get(m.id)?.(m.result)
      }
    })
    const ask = (method, params) => new Promise(done => { waiting.set(++id, done); send({ id, method, params }) })
    const call = (name, args) => ask('tools/call', { name, arguments: args })
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    send({ method: 'notifications/initialized' })
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 60; i++) foreign(b, store, 'outside ' + round + ' ' + i)
      const results = await Promise.all([call('memory_recall', { query: 'outside' }),
        call('memory_handoff', { task_id: 'A', request_id: 'a' + round, progress: 'p', next_action: 'n', evidence_ids: [] }),
        call('memory_propose', { task_id: 'A', request_id: 'b' + round, kind: 'decision', basis: 'user_statement', claim: 'rule ' + round, evidence_ids: [] })])
      assert.deepEqual(results.map(r => r.isError ?? false), [false, false, false], JSON.stringify(results.map(r => r.content)))
    }
  } finally {
    server.stdin.end()
    await closed
  }
})

test('a kept connection sees other writers, follows a replaced index and is let go', t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root), store = join(dir, 'home', 'projects', b.project_id), index = join(store, 'index.sqlite')
  const save = id => withProject(b, p => handoff(p, { task_id: id, request_id: id, progress: 'p', next_action: 'n', evidence_ids: [] }))
  const tasks = () => withQuery(b, p => resume(p, {})).task_ids
  save('A')
  keepConnections()
  try {
    assert.deepEqual(tasks(), ['A'])
    foreign(b, store, 'other')
    assert.deepEqual(withQuery(b, p => recall(p, { query: 'other' })).evidence.length, 1)
    save('B')
    assert.deepEqual(tasks(), ['A', 'B'])
    assert.throws(() => withProject(b, () => { throw new Error('stop') }))
    assert.deepEqual(tasks(), ['A', 'B'])
    // Nothing holds the file after the connections are let go, and a new index is not read through an old one.
    closeConnections()
    for (const end of ['', '-wal', '-shm']) rmSync(index + end, { force: true })
    assert.deepEqual(tasks(), ['A', 'B'])
  } finally {
    keepConnections(false)
    closeConnections()
  }
})

test('a damaged record found on the way gives the same result as a comparison before the write', t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root), store = join(dir, 'home', 'projects', b.project_id)
  const damage = id => {
    const file = join(store, 'handoffs', id + '.json')
    writeFileSync(file, readFileSync(file, 'utf8').replace('"progress":"', '"progress":"X'))
  }
  const save = (task_id, request_id, more = {}) => withProject(b, p =>
    handoff(p, { task_id, request_id, progress: 'p', next_action: 'n', evidence_ids: [], ...more })).handoff_id
  const first = save('T', '1'), second = save('T', '2', { previous_id: first })
  damage(second)
  assert.equal(withProject(b, p => close(p, 'T')).status, 'closed')
  assert.equal(withQuery(b, p => resume(p, { task_id: 'T' })).status, 'none')
  rmSync(join(store, 'handoffs', second + '.json'))

  const { evidence_id } = check(b, 'U', [], [process.execPath, '-e', '0'], undefined, 'shared')
  damage(save('U', '3', { evidence_ids: [evidence_id], topics: ['oldtopic'] }))
  save('V', '4', { evidence_ids: [evidence_id], topics: ['newtopic'] })
  const search = query => withQuery(b, p => recall(p, { query })).evidence.map(e => e.id)
  assert.deepEqual(search('newtopic'), [evidence_id])
  assert.deepEqual(search('oldtopic'), [])
})

test('a registered repository that Git refuses to open is refused here too', t => {
  const root = join(home(t), 'work')
  mkdirSync(root)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://example.invalid/r.git'])
  execFileSync('git', ['-C', root, 'config', 'user.name', '홍 길동'])
  assert.ok(gitLayout(root))
  const b = bind(root)
  const file = join(root, '.git', 'config'), text = readFileSync(file, 'utf8')
  for (const extra of ['[a]\n\tx = "abc\n', '[core]\n\tignorecase = maybe\n', '[core]\n\tworktree = ../x\n', '[extensions]\n\tworktreeConfig = true\n', '[include]\n\tpath = x\n']) {
    writeFileSync(file, text + extra)
    assert.equal(gitLayout(root), undefined, extra)
  }
  // Values that only Git can judge, and white space that only JavaScript trims.
  for (const extra of ['[advice]\n\tdetachedHead = invalid\n', '[user]\n\u00a0name = x\n', '[user]\n\tname\n']) {
    writeFileSync(file, text + extra)
    assert.notEqual(spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel']).status, 0, extra)
    assert.throws(() => forServer(b.binding_id), { code: 'UNBOUND' }, extra)
  }
  writeFileSync(file, text)
  assert.equal(forServer(b.binding_id).project_id, b.project_id)
})

test('work cards are placed against one commit, also when the branch changes meanwhile', async t => {
  const root = join(home(t), 'work'), real = childProcess.execFile
  mkdirSync(root)
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', ...args], { stdio: 'pipe' }).toString().trim()
  git('init', '-qb', 'main')
  git('commit', '--allow-empty', '-qm', 'init')
  const b = bind(root), cards = []
  for (const branch of ['A', 'B']) {
    git('switch', '-qc', branch, 'main')
    git('commit', '--allow-empty', '-qm', branch + '1')
    cards.push({ session_key: branch, host: 'codex', at: new Date(Date.now() - cards.length * 1000).toISOString(), head: git('rev-parse', 'HEAD'),
      branch, goal: 'goal ' + branch, next: ['next ' + branch], dead_ends: [], decided: [], done: [] })
    git('commit', '--allow-empty', '-qm', branch + '2')
  }
  git('switch', '-q', 'A')
  saveCards(b, { cards, read: [], made: [] })
  let calls = 0
  childProcess.execFile = (...args) => {
    const done = args.pop()
    calls++
    return real(...args, (...result) => {
      // The first answer names a commit of A. From here on HEAD is on B.
      if (git('branch', '--show-current') === 'A') git('switch', '-q', 'B')
      done(...result)
    })
  }
  syncBuiltinESMExports()
  try {
    const text = await cardBlock(b, root, 2600)
    assert.match(text, /Next: next A/)
    assert.doesNotMatch(text, /Next: next B/)
    assert.equal(calls, 3)
  } finally {
    childProcess.execFile = real
    syncBuiltinESMExports()
  }
})

test('a Git lock file keeps the known foreign sessions, a replaced repository does not', async t => {
  const dir = home(t), git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
  const repo = name => {
    const root = join(dir, name)
    mkdirSync(root)
    git(root, 'init', '-q')
    git(root, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '--allow-empty', '-qm', 'init')
    return root
  }
  const main = repo('main'), other = repo('other'), logs = join(dir, 'logs')
  mkdirSync(logs)
  const row = (type, payload, s) => JSON.stringify({ timestamp: `2026-12-15T01:00:0${s}.000Z`, type, payload })
  writeFileSync(join(logs, 'other.jsonl'), [row('session_meta', { id: 'o', cwd: other }, 0),
    row('event_msg', { type: 'user_message', id: 'u', message: 'hello' }, 1), row('event_msg', { type: 'task_complete' }, 2)].join('\n') + '\n')
  const b = bind(main), scope = join(dir, 'scope.json')
  writeFileSync(scope, JSON.stringify([{ source: 'codex', root: logs }]))
  enableSync(b, scope, enableSync(b, scope).digest)
  const run = async () => {
    let bytes = 0
    const result = await runSync(b, {}, 'manual', { onFileRead: (_, n) => { bytes += n } })
    assert.equal(result.excluded, 1)
    return bytes
  }
  assert.ok(await run() > 0)
  assert.equal(await run(), 0)
  for (const root of [main, other]) {
    writeFileSync(join(root, '.git', 'index.lock'), '')
    rmSync(join(root, '.git', 'index.lock'))
  }
  assert.equal(await run(), 0)
  renameSync(join(other, '.git'), join(dir, 'old.git'))
  git(other, 'init', '-q')
  assert.ok(await run() > 0)
})

test('the small schema reader gives the results of zod for every form in use', () => {
  const build = z => {
    const text = z.string().min(1).refine(s => [...s].length <= 5)
    const ref = z.strictObject({ relation: z.enum(['a', 'b']), dst: z.string().regex(/^[0-9a-f]{4}$/), digest: text.optional() })
    const both = z.union([z.strictObject({ kind: z.literal('x'), n: z.number().int().nonnegative() }),
      z.strictObject({ kind: z.literal('y'), at: z.iso.datetime({ precision: 3 }), refs: z.array(ref).min(1).max(2) })])
    return [text, ref, both, z.object({ a: z.boolean(), b: z.unknown() }), z.record(z.string(), z.number()), z.string().max(3), z.string().min(3),
      z.number().positive(), z.number().min(1).max(9), ref.extend({ more: text }), text.nullable(), text.nullish(), z.boolean().default(true),
      z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().max(20)), z.iso.datetime({ offset: true }), z.iso.datetime(),
      z.object({ a: z.unknown().optional(), b: z.union([z.string(), z.number().optional()]), n: z.string().nullable(), kind: text.nullish() }),
      both.superRefine((v, ctx) => { if (v.kind === 'x' && v.n > 2) ctx.addIssue({ code: 'custom', message: 'no' }) })]
  }
  const ours = build(z), theirs = build(real)
  let seed = 100
  const next = n => { seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0; return (seed >>> 0) % n }
  const leaves = ['', 'a', 'abc', '가나다', '😀😀', '😀😀😀', '\ud800', 'beef', 'BEEF', '12', '21', 'x', 'y', 'a\u0000b', 0, 1, 2, 3, -1, 1.5, NaN, Infinity, 2 ** 53, true, false, null, undefined,
    '2026-12-28T01:02:03.004Z', '2026-12-28T01:02:03Z', '2026-02-29T01:02:03.004Z', '2028-02-29T01:02:03.004Z', '2026-12-28T24:00:00.000Z', '2026-12-28T01:02:03+09:00', '2026-12-28T01:02Z', '2026-12-28']
  const keys = ['relation', 'dst', 'digest', 'kind', 'n', 'at', 'refs', 'a', 'b', 'more', 'extra', '__proto__', 'constructor']
  const leaf = () => leaves[next(leaves.length)]
  const good = () => ({ relation: 'a', dst: 'beef', ...(next(2) && { digest: leaf() }) })
  const value = depth => {
    const pick = next(10)
    if (!depth || pick < 3) return leaf()
    if (pick === 3) return Array.from({ length: next(4) }, () => value(depth - 1))
    if (pick === 4) return { kind: 'x', n: leaf() }
    if (pick === 5) return { kind: 'y', at: leaf(), refs: Array.from({ length: next(4) }, good) }
    if (pick === 6) return { ...good(), more: leaf() }
    if (pick === 7) return good()
    return Object.fromEntries(Array.from({ length: next(5) }, () => [keys[next(keys.length)], value(depth - 1)]))
  }
  let valid = 0
  for (let i = 0; i < 20000; i++) {
    const input = value(3)
    for (const [k, schema] of ours.entries()) {
      const a = schema.safeParse(input), b = theirs[k].safeParse(input)
      assert.equal(a.success, b.success, `schema ${k} ${JSON.stringify(input)}`)
      if (!a.success) continue
      valid++
      // Key order is part of the result: stored bytes and digests follow it.
      assert.equal(JSON.stringify(a.data), JSON.stringify(b.data))
      assert.deepEqual(a.data, b.data)
    }
  }
  assert.ok(valid > 5000)
})

test('status shares a file read only for this snapshot and still compares each digest', t => {
  const dir = home(t), root = join(dir, 'work'), file = join(root, 'watch.js')
  mkdirSync(root)
  const b = bind(root)
  for (const body of ['before', 'after']) {
    writeFileSync(file, body)
    check(b, 'T', [file], [process.execPath, '-e', '0'])
  }
  const spy = t.mock.method(fs, 'readFileSync')
  syncBuiltinESMExports()
  try {
    const status = () => withProject(b, p => projectStatus(p).comparisons)
    assert.deepEqual(status(), {matched:1, changed:1, unknown:0})
    assert.equal(spy.mock.calls.filter(c => c.arguments[0] === file).length, 1)
    writeFileSync(file, 'new')
    assert.deepEqual(status(), {matched:0, changed:2, unknown:0})
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
  }
})

test('pending review opens referenced evidence, detail and task still use original records', t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root), store = join(dir,'home','projects',b.project_id)
  const make = task => check(b, task, [], [process.execPath,'-e','0'], undefined, 'shared').evidence_id
  const a = make('A'), other = make('B')
  const {proposal_id:id} = withProject(b, p => propose(p, {
    task_id:'A', request_id:'draft', kind:'decision', basis:'user_statement', claim:'shared', evidence_ids:[a]
  }))
  const list = p => pendingReviews(p)
  const full = withProject(b, list, 'verify')
  const paths = opened(t, store, () => assert.deepEqual(withProject(b, list), full))
  assert.ok(paths.some(f => f.includes(a)))
  assert.ok(!paths.some(f => f.includes(other)))

  // A derived task identifier or search term cannot hide evidence from a review.
  withProject(b, p => {
    p.db.prepare('UPDATE docs SET task_id=? WHERE id=?').run('Z',a)
    p.db.prepare('UPDATE search SET body=? WHERE rowid=(SELECT rid FROM docs WHERE id=?)').run('other passed 통과',other)
  })
  const detail = withProject(b, p => review(p,id))
  assert.deepEqual(new Set(detail.related.map(r=>r.id)), new Set([a,other]))
  assert.ok(withProject(b, p => reviewTask(p,'A')).events.some(e => e.id === a))

  writeFileSync(join(store, 'evidence', a+'.json'), '{}')
  const damaged = withProject(b, list)
  assert.equal(damaged.items[0].evidence[0].unavailable, true)
  assert.deepEqual(damaged, withProject(b, list, 'verify'))
})

test('checkpoint discovery revisits the approved path and rejects overlap or new links', t => {
  const dir = home(t), root = join(dir,'logs'), sub = join(root,'day'), other = join(dir,'other')
  for (const path of [root,sub,other]) mkdirSync(path)
  bind(dir)
  const entries = [{source:'codex',root},{source:'claude',root:other}]
  const file = join(sub,'a.jsonl'), sibling = join(other,'b.jsonl')
  writeFileSync(file,'{}\n')
  writeFileSync(sibling,'{}\n')
  const all = discoverEntries(entries)
  assert.equal(all.length,2)
  assert.deepEqual(discoverEntries(entries,file), all.filter(c=>c.path===file))
  assert.throws(() => discoverEntries([...entries,{source:'codex',root:sub}],file), {code:'OVERLAPPING_SCOPE'})
  fs.linkSync(file,join(dir,'second-link'))
  assert.equal(discoverEntries(entries,file)[0].reason,'UNSAFE_SOURCE')
  renameSync(sub,join(dir,'moved'))
  assert.deepEqual(discoverEntries(entries,file),[])
})

test('the precompiled validators match Ajv and a modified schema is compiled on demand', () => {
  const ajv = new Ajv2020({strict:false,ownProperties:true})
  for (const tool of catalog) {
    for (const schema of [tool.inputSchema,tool.outputSchema]) {
      const actual = compile(schema), expected = ajv.compile(schema)
      for (const input of [{},null,[],{query:'캐시'},{ids:['a']},{task_id:'T'},Object.create({query:'hello'})])
        assert.equal(actual(input),expected(input),tool.name)
    }
  }
  const schema = structuredClone(catalog.find(t=>t.name==='memory_recall').inputSchema)
  schema.properties.query.const = 'allowed'
  const changed = compile(schema)
  assert.equal(changed({query:'allowed'}),true)
  assert.equal(changed({query:'other'}),false)
})

test('pending review falls back to the original evidence when its catalog key is missing', t => {
  const dir = home(t), root = join(dir,'work')
  mkdirSync(root)
  const b = bind(root)
  const {evidence_id} = check(b,'A',[],[process.execPath,'-e','0'])
  withProject(b, p=>propose(p,{task_id:'A',request_id:'case',kind:'decision',basis:'user_statement',
    claim:'Use the existing check', evidence_ids:[evidence_id]}))
  const expected = withProject(b,p=>pendingReviews(p),'verify')
  withProject(b,p=>p.db.prepare("UPDATE docs SET id=? WHERE id=?").run('00000000-0000-4000-8000-000000000000',evidence_id))
  const actual = withProject(b,p=>pendingReviews(p))
  assert.equal(actual.items[0].digest,expected.items[0].digest)
  assert.deepEqual(actual,expected)
})

test('summary reports a missing reference table like full status', t => {
  const dir = home(t), root = join(dir,'work')
  mkdirSync(root)
  const b = bind(root)
  withProject(b,p=>p.db.exec('DROP TABLE refs'))
  for (const extra of [[],['--summary']]) {
    const child=spawnSync(process.execPath,[join(process.cwd(),'dist/cli/main.js'),'status',...extra,'--json'],
      {cwd:root,encoding:'utf8',env:{...process.env,MOONSHOT_MEMORY_BINDING:b.binding_id}})
    assert.equal(child.status,4)
    assert.equal(JSON.parse(child.stdout).code,'STORE_ERROR')
  }
})

test('a reused session reader still checks the store before the next transaction', t => {
  const dir = home(t), root = join(dir,'work')
  mkdirSync(root)
  const b = bind(root), kept = {}
  withProject(b,()=>{})
  try {
    transaction(b,false,()=>{},0,kept)
    renameSync(join(kept.reader.root,'wiki'),join(dir,'old-wiki'))
    assert.throws(()=>transaction(b,false,()=>{},0,kept), {code:'RECOVERY_REQUIRED'})
  } finally { release(kept) }
})

test('sealed derived index detects direct SQL tampering and falls back to full verification', t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root)
  const evA = check(b, 'A', [], [process.execPath, '-e', '0'], undefined, 'alpha check').evidence_id
  const evB = check(b, 'B', [], [process.execPath, '-e', '0'], undefined, 'beta check').evidence_id
  const { proposal_id: noteId } = withProject(b, p => propose(p, {
    task_id: 'A', request_id: 'p1', kind: 'decision', basis: 'user_statement',
    claim: 'Use alpha check rule', evidence_ids: [evA]
  }))
  const expectedReview = withProject(b, p => review(p, noteId), 'verify')
  const expectedTask = withProject(b, p => reviewTask(p, 'A'), 'verify')
  const expectedPending = withProject(b, p => pendingReviews(p), 'verify')

  // Verify sealed fast paths match full verify byte-for-byte
  assert.deepEqual(withProject(b, p => review(p, noteId)), expectedReview)
  assert.deepEqual(withProject(b, p => reviewTask(p, 'A')), expectedTask)
  assert.deepEqual(withProject(b, p => pendingReviews(p)), expectedPending)

  // Tamper record_meta, evidence_meta, review_tokens (DELETE & UPDATE), claim_tokens (UPDATE), file_marks, docs, note_meta, layer_stats, and guard triggers -> every case must break seal and match verify
  const tampers = [
    p => p.db.prepare("UPDATE record_meta SET summary='forged' WHERE rid=(SELECT rid FROM docs WHERE id=?)").run(evA),
    p => p.db.prepare("UPDATE evidence_meta SET observed='failed' WHERE id=?").run(evA),
    p => p.db.prepare('DELETE FROM review_tokens WHERE rid=(SELECT rid FROM docs WHERE id=?)').run(evA),
    p => p.db.prepare("UPDATE review_tokens SET token='__forged__' WHERE rid=(SELECT rid FROM docs WHERE id=?) AND token='alpha'").run(evA),
    p => p.db.prepare("UPDATE claim_tokens SET token='__forged__' WHERE rid=(SELECT rid FROM docs WHERE id=?) AND token='alpha'").run(noteId),
    p => p.db.prepare("UPDATE file_marks SET mark='0:0:0:0:0' WHERE id=?").run(evA),
    p => p.db.prepare("UPDATE docs SET task_id='Z' WHERE id=?").run(evA),
    p => p.db.prepare("UPDATE note_meta SET task_id='Z' WHERE id=?").run(noteId),
    p => p.db.exec('DROP TRIGGER trg_seal_docs_u'),
    p => p.db.prepare("UPDATE layer_stats SET rows=999 WHERE layer='evidence'").run()
  ]
  for (const tamper of tampers) {
    withProject(b, tamper)
    assert.equal(withProject(b, p => p.isSealed()), false)
    assert.deepEqual(withProject(b, p => review(p, noteId)), expectedReview)
    assert.deepEqual(withProject(b, p => reviewTask(p, 'A')), expectedTask)
    assert.deepEqual(withProject(b, p => pendingReviews(p)), expectedPending)
    // Reindex restores seal cleanly
    withProject(b, () => {}, true)
    assert.equal(withProject(b, p => p.isSealed()), true)
  }
  assert.ok(evB)
})

test('sealed review order, batch approvals, same-tx tamper, summary drift, and verifyRows missing file match full scan', async t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root)
  const store = join(dir, 'home', 'projects', b.project_id)

  // Interleaved check/propose without reindex: sealed review() must match verify order exactly
  const ev1 = check(b, 'T1', [], [process.execPath, '-e', '0'], undefined, 'alpha rule').evidence_id
  const p1 = withProject(b, p => propose(p, { task_id: 'T1', request_id: 'r1', kind: 'decision', basis: 'user_statement', claim: 'alpha rule first', evidence_ids: [ev1] })).proposal_id
  const ev2 = check(b, 'T1', [], [process.execPath, '-e', '0'], undefined, 'alpha rule').evidence_id
  const p2 = withProject(b, p => propose(p, { task_id: 'T1', request_id: 'r2', kind: 'decision', basis: 'user_statement', claim: 'alpha rule second', evidence_ids: [ev2] })).proposal_id
  assert.deepEqual(withProject(b, p => review(p, p2)), withProject(b, p => review(p, p2), 'verify'))

  // Direct SQL tamper after p.save() in the same transaction must NOT be re-sealed on commit
  withProject(b, p => {
    propose(p, { task_id: 'T2', request_id: 'r3', kind: 'decision', basis: 'user_statement', claim: 'beta rule', evidence_ids: [] })
    p.db.prepare("UPDATE docs SET task_id='Z' WHERE id=?").run(ev1)
  })
  assert.equal(withProject(b, p => p.isSealed()), false)
  withProject(b, () => {}, true)
  assert.equal(withProject(b, p => p.isSealed()), true)

  // applyBatchReview stays on the sealed fast path across multiple approvals and held items, and layer_stats stays exact
  const d1 = withProject(b, p => review(p, p1)).digest
  const d2 = withProject(b, p => review(p, p2)).digest
  const batch = withProject(b, p => {
    const res = applyBatchReview(p, [
      { proposal_id: p1, action: 'approve', digest: d1 },
      { proposal_id: p2, action: 'approve', digest: d2 },
      { proposal_id: p1, action: 'approve', digest: '0'.repeat(64) }
    ])
    return { whole: p.whole, sealed: p.isSealed(), approved: res.approved.length, held: res.held.length }
  })
  assert.equal(batch.whole, false)
  assert.equal(batch.sealed, true)
  assert.equal(batch.approved, 2)
  assert.equal(batch.held, 1)

  // Correction superseding an approved wiki keeps layer_stats equal to rebuildLayerStats
  const w1 = withProject(b, p => p.db.prepare("SELECT id FROM docs WHERE kind='wiki' LIMIT 1").get()).id
  const pCorr = withProject(b, p => propose(p, { task_id: 'T1', request_id: 'r-corr', kind: 'correction', basis: 'user_statement', target_id: w1, claim: 'gamma corrected rule', evidence_ids: [] })).proposal_id
  const dCorr = withProject(b, p => review(p, pCorr)).digest
  withProject(b, p => approve(p, pCorr, dCorr))
  withProject(b, p => {
    const incremental = p.db.prepare('SELECT layer, rows, tokens FROM layer_stats ORDER BY layer').all()
    rebuildLayerStats(p.db)
    const rebuilt = p.db.prepare('SELECT layer, rows, tokens FROM layer_stats ORDER BY layer').all()
    assert.deepEqual(incremental, rebuilt)
  })
  withProject(b, () => {}, true)

  // Approve remaining note so pending=0, then verify status --summary detects both plain and mtime/size-preserved tamper
  const p3 = withProject(b, p => p.db.prepare("SELECT id FROM docs WHERE task_id='T2' AND kind='note'").get()).id
  const d3 = withProject(b, p => review(p, p3)).digest
  withProject(b, p => approve(p, p3, d3))
  const ev1Path = join(store, 'evidence', ev1 + '.json')
  const origEv1 = readFileSync(ev1Path, 'utf8')
  const when = new Date('2025-05-01T00:00:00Z')
  utimesSync(ev1Path, when, when)
  withProject(b, () => {}, true)
  const tamperedEv1 = origEv1.replace('"alpha rule"', '"bravo rule"')
  assert.equal(Buffer.byteLength(tamperedEv1), Buffer.byteLength(origEv1))
  writeFileSync(ev1Path, tamperedEv1)
  utimesSync(ev1Path, when, when)
  const runSummary = () => JSON.parse(spawnSync(process.execPath, [join(process.cwd(), 'dist/cli/main.js'), 'status', '--summary', '--json'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, MOONSHOT_MEMORY_BINDING: b.binding_id } }).stdout)
  assert.equal(runSummary().index_state, 'stale')
  writeFileSync(ev1Path, 'CORRUPTED')
  assert.equal(runSummary().index_state, 'stale')
  writeFileSync(ev1Path, origEv1)
  withProject(b, () => {}, true)
  assert.equal(runSummary().index_state, 'ready')

  // Missing file encountered in verifyRows must classify as stale (RecallDrift), not recovery_required
  rmSync(join(store, 'evidence', ev2 + '.json'))
  const db = new DatabaseSync(join(store, 'index.sqlite'))
  try { db.prepare("UPDATE source_dirs SET mark=? WHERE folder='evidence'").run(directoryMark(store, 'evidence')) }
  finally { db.close() }
  assert.equal((await withSnapshot(b, p => p.entries.size)).index_state, 'stale')
})

test('sealed standing rules, lazy snapshot status, pure-SQL recall, async reindex, and fast summary CLI match full verify', async t => {
  const dir = home(t), root = join(dir, 'work'), watched = join(root, 'target.js')
  mkdirSync(root)
  writeFileSync(watched, 'export const x = 1\n')
  const b = bind(root), store = join(dir, 'home', 'projects', b.project_id)

  // Seed checks (watched + unwatched), lesson, decision, correction, and pending note
  const failEv = check(b, 'T1', [watched], [process.execPath, '-e', 'process.exit(1)'], undefined, '캐시 검사').evidence_id
  const passEv = check(b, 'T1', [watched], [process.execPath, '-e', '0'], undefined, '캐시 검사').evidence_id
  const lessonNote = withProject(b, p => propose(p, {
    task_id: 'T1', request_id: 'l1', kind: 'lesson', basis: 'observed',
    evidence_ids: [failEv, passEv], claim: '캐시 경계값 교훈'
  })).proposal_id
  withProject(b, p => approve(p, lessonNote, review(p, lessonNote).digest))

  const decNote = withProject(b, p => propose(p, {
    task_id: 'T2', request_id: 'd1', kind: 'decision', basis: 'user_statement',
    evidence_ids: [], claim: '캐시 정책 기본 규칙'
  })).proposal_id
  const decWiki = withProject(b, p => approve(p, decNote, review(p, decNote).digest)).wiki_id

  const corrNote = withProject(b, p => propose(p, {
    task_id: 'T2', request_id: 'c1', kind: 'correction', basis: 'user_statement',
    target_id: decWiki, evidence_ids: [], claim: '캐시 정책 신규 규칙'
  })).proposal_id
  const corrWiki = withProject(b, p => approve(p, corrNote, review(p, corrNote).digest)).wiki_id

  withProject(b, p => propose(p, {
    task_id: 'T3', request_id: 'p1', kind: 'decision', basis: 'user_statement',
    evidence_ids: [passEv], claim: '대기 중인 정책 제안'
  }))

  // withReindexAsync produces a valid sealed index
  await withReindexAsync(b, p => { assert.equal(p.diagnostics.length, 0) })
  assert.equal(withProject(b, p => p.isSealed()), true)

  // 1. Sealed lazy withSnapshot matches full projectStatus (including watched file matched -> changed) and preserves keys order
  const expectedStatus = withProject(b, p => projectStatus(p), 'verify')
  const snapStatus = await withSnapshot(b, p => projectStatus(p))
  assert.equal(snapStatus.index_state, 'ready')
  assert.deepEqual(snapStatus.result, expectedStatus)
  assert.deepEqual(snapStatus.result.comparisons, { matched: 2, changed: 0, unknown: 0 })

  writeFileSync(watched, 'export const x = 2\n')
  const snapChanged = await withSnapshot(b, p => projectStatus(p))
  assert.deepEqual(snapChanged.result, withProject(b, p => projectStatus(p), 'verify'))
  assert.deepEqual(snapChanged.result.comparisons, { matched: 0, changed: 2, unknown: 0 })
  writeFileSync(watched, 'export const x = 1\n')

  const snapKeys = await withSnapshot(b, p => [...p.entries.keys()])
  const expectedKeys = withReadOnlyProject(b, p => [...p.entries.keys()])
  assert.deepEqual(snapKeys, expectedKeys)

  // 2. Sealed standingRules & ruleBlock match full verify
  const sealedBlock = await withBatchQuery(b, prepareRules, ruleBlock)
  assert.deepEqual(sealedBlock, withProject(b, ruleBlock, 'verify'))
  const sealedSr = await withBatchQuery(b, p => prepareStandingRules(p, true), p => standingRules(p, true))
  const strictSr = withProject(b, p => standingRules(p, true), 'verify')
  assert.equal(sealedSr.instructions, strictSr.instructions)
  assert.equal(sealedSr.description('tool', 'codex'), strictSr.description('tool', 'codex'))

  // 3. In-place tamper of proposal note for a stated decision must be detected by sealed standingRules
  const corrNotePath = join(store, 'notes', corrNote + '.json')
  const origCorrNote = readFileSync(corrNotePath, 'utf8')
  writeFileSync(corrNotePath, origCorrNote.replace('"user_statement"', '"observed"      '))
  const afterTamperBlock = await withBatchQuery(b, prepareRules, ruleBlock)
  assert.deepEqual(afterTamperBlock, withProject(b, ruleBlock, 'verify'))
  assert.ok(!afterTamperBlock.body.includes('캐시 정책 신규 규칙'))
  writeFileSync(corrNotePath, origCorrNote)
  await withReindexAsync(b, () => {})
  assert.ok((await withBatchQuery(b, prepareRules, ruleBlock)).body.includes('캐시 정책 신규 규칙'))

  // 4. Pure-SQLite-C scopedSearchBoth + prepareRecall + languageHint match strict verify
  for (const q of [
    { query: '캐시' },
    { query: '캐시 검사' },
    { query: '캐시 정책 신규 규칙' },
    { query: '캐시', include_superseded: true },
    { query: '캐시', task_id: 'T2' },
    { query: 'nonexistentEnglishQuery' }
  ]) {
    const fastSync = withQuery(b, p => recall(p, q))
    const fastBatch = await withBatchQuery(b, p => prepareRecall(p, q), p => recall(p, q))
    const strict = withProject(b, p => recall(p, q), 'verify')
    assert.deepEqual(fastSync, strict, JSON.stringify(q))
    assert.deepEqual(fastBatch, strict, JSON.stringify(q))
  }

  // 5. Fast CLI summary.js handles valid flags and falls through to app.js on invalid flags
  const runCli = (...args) => spawnSync(process.execPath, [join(process.cwd(), 'dist/cli/main.js'), ...args],
    { cwd: root, encoding: 'utf8', env: { ...process.env, MOONSHOT_MEMORY_BINDING: b.binding_id } })
  const sumJson = runCli('status', '--summary', '--json')
  assert.equal(sumJson.status, 0)
  assert.equal(JSON.parse(sumJson.stdout).index_state, 'ready')
  assert.equal(JSON.parse(sumJson.stdout).pending_reviews, 1)
  const badFlag = runCli('status', '--summary', '--bogus')
  assert.equal(badFlag.status, 2)
  assert.equal(JSON.parse(badFlag.stdout).code, 'INVALID_INPUT')

  // 6. Sealed zero-read recall detects in-place (mtime+size preserved) tamper of returned evidence and falls back to strict verify
  const passEvPath = join(store, 'evidence', passEv + '.json')
  const origPassEv = readFileSync(passEvPath, 'utf8')
  const fixedTime = new Date('2025-06-01T00:00:00Z')
  utimesSync(passEvPath, fixedTime, fixedTime)
  await withReindexAsync(b, () => {})
  const tamperedPassEv = origPassEv.replace('캐시 검사', '캐시 변조')
  assert.equal(Buffer.byteLength(tamperedPassEv), Buffer.byteLength(origPassEv))
  writeFileSync(passEvPath, tamperedPassEv)
  utimesSync(passEvPath, fixedTime, fixedTime)
  const afterTamperRecall = await withBatchQuery(b, p => prepareRecall(p, { query: '캐시' }), p => recall(p, { query: '캐시' }))
  const strictAfterTamper = withProject(b, p => recall(p, { query: '캐시' }), 'verify')
  assert.deepEqual(afterTamperRecall, strictAfterTamper)
  assert.ok(!afterTamperRecall.evidence.some(e => e.id === passEv))
  writeFileSync(passEvPath, origPassEv)
  await withReindexAsync(b, () => {})

  // 7. Short 15-char Korean token must still be screened (pre-filter boundary check)
  assert.equal(safeText('토큰=abc123def456'), '토큰=[API 키 1]')
  assert.ok(corrWiki)
})

test('sealed index invariants hold across out-of-order save, delta proposal removal, digest mismatch, in-place tamper, and read edge cases', async t => {
  const dir = home(t), root = join(dir, 'work')
  mkdirSync(root)
  const b = bind(root), store = join(dir, 'home', 'projects', b.project_id)

  // 1. Out-of-order save of evidence referenced by existing handoff with extra topics must not double-count layer_stats
  const ev1Id = check(b, 'T1', [], [process.execPath, '-e', '0'], undefined, 'unit').evidence_id
  const ev1Path = join(store, 'evidence', ev1Id + '.json')
  const ev1Raw = readFileSync(ev1Path, 'utf8')
  const ev1Rec = JSON.parse(ev1Raw)
  withProject(b, p => handoff(p, {
    task_id: 'T1', request_id: 'h1', progress: 'done', next_action: 'next',
    evidence_ids: [ev1Id], topics: ['quantum', 'tachyon', 'neutrino', 'boson']
  }))
  unlinkSync(ev1Path)
  await withReindexAsync(b, () => {})
  withProject(b, p => p.save(ev1Rec, ev1Raw))
  withProject(b, p => {
    const stats = p.db.prepare("SELECT rows, tokens FROM layer_stats WHERE layer='evidence'").get()
    const rows = p.db.prepare("SELECT s.sz FROM docs d JOIN search_docsize s ON s.id=d.rid WHERE d.kind='evidence'").all()
    let actualTokens = 0
    for (const r of rows) actualTokens += docsizeTokens(r.sz)
    assert.equal(p.isSealed(), true)
    assert.equal(stats.rows, rows.length)
    assert.equal(stats.tokens, actualTokens)
  })

  // 2. Deleting a proposal note on disk + applyRecallDelta must refresh wiki_claims.is_stated
  const p2 = withProject(b, p => propose(p, {
    task_id: 'T2', request_id: 'p2', kind: 'decision', basis: 'user_statement',
    claim: 'Always enforce lint rule T2', evidence_ids: []
  })).proposal_id
  const r2 = withProject(b, p => review(p, p2))
  withProject(b, p => approve(p, p2, r2.digest))
  await withReindexAsync(b, () => {})
  unlinkSync(join(store, 'notes', p2 + '.json'))
  withQuery(b, p => recall(p, { query: 'lint' }))
  const srAfterDel = await withBatchQuery(b, p => prepareStandingRules(p, true), p => standingRules(p, true))
  const srVerify = withProject(b, p => standingRules(p, true), 'verify')
  assert.equal(srAfterDel?.instructions ?? '', srVerify?.instructions ?? '')
  assert.ok(!(srAfterDel?.instructions ?? '').includes('enforce lint rule T2'))

  // 3. Wiki with mismatched expected_digest on proposal ref must not hide pending note
  const p3 = withProject(b, p => propose(p, {
    task_id: 'T3', request_id: 'p3', kind: 'decision', basis: 'user_statement',
    claim: 'Pending rule three mismatch test', evidence_ids: []
  })).proposal_id
  const r3 = withProject(b, p => review(p, p3))
  const { wiki_id: w3 } = withProject(b, p => approve(p, p3, r3.digest))
  const w3Path = join(store, 'wiki', w3 + '.md')
  const w3Parts = /^---\n([^\n]+)\n---\n([\s\S]+)\n$/.exec(readFileSync(w3Path, 'utf8'))
  const w3Meta = JSON.parse(w3Parts[1])
  w3Meta.refs[0].expected_digest = 'f'.repeat(64)
  w3Meta.review_digest = reviewDigest(w3Meta.refs, w3Parts[2], w3Meta)
  w3Meta.id = randomUUID()
  unlinkSync(w3Path)
  writeFileSync(join(store, 'wiki', w3Meta.id + '.md'), '---\n' + JSON.stringify(w3Meta) + '\n---\n' + w3Parts[2] + '\n')
  await withReindexAsync(b, () => {})
  const verifyPending = withProject(b, p => pendingIds(p), 'verify')
  assert.ok(verifyPending.includes(p3))
  assert.deepEqual(withProject(b, p => pendingIds(p)), verifyPending)
  assert.deepEqual((await withSummarySnapshot(b, p => pendingIds(p))).result, verifyPending)

  // 4. withProject(b, projectStatus) and review() must detect in-place file tamper cleanly
  const ev4 = check(b, 'T4', [], [process.execPath, '-e', '0'], undefined, 'phoenix44').evidence_id
  const p4 = withProject(b, p => propose(p, {
    task_id: 'T4B', request_id: 'p4', kind: 'decision', basis: 'user_statement',
    claim: 'Rule about phoenix44 handling', evidence_ids: []
  })).proposal_id
  await withReindexAsync(b, () => {})
  const ev4Path = join(store, 'evidence', ev4 + '.json')
  const ev4Orig = readFileSync(ev4Path, 'utf8')
  writeFileSync(ev4Path, ev4Orig.replace('phoenix44', 'CORRUPTED'))
  assert.deepEqual(withProject(b, p => review(p, p4)), withProject(b, p => review(p, p4), 'verify'))
  assert.deepEqual(withProject(b, p => projectStatus(p)), withProject(b, p => projectStatus(p), 'verify'))
  writeFileSync(ev4Path, ev4Orig)
  await withReindexAsync(b, () => {})

  // 5. scopedSearchBoth single-term SQLite path matches JS scopedSearch on exact near-tie scores
  withQuery(b, p => {
    const input = { query: 'phoenix44', limit: 3 }
    const both = scopedSearchBoth(p.db, input, 'phoenix44', ['"phoenix44"*'], 3)
    const refW = scopedSearch(p.db, 'wiki', input, 'phoenix44', ['"phoenix44"*'], false).slice(0, 3).map(r => r.id)
    const refE = scopedSearch(p.db, 'evidence', input, 'phoenix44', ['"phoenix44"*'], false).slice(0, 3).map(r => r.id)
    assert.deepEqual(both.wiki.map(r => r.id), refW)
    assert.deepEqual(both.evidence.map(r => r.id), refE)
  })

  // 6. CLI read handles >32k invalid ids (INVALID_INPUT exit 2) and dropped refs table (exit 0)
  const cli = join(process.cwd(), 'dist/cli/main.js')
  const env = { ...process.env, MOONSHOT_MEMORY_BINDING: b.binding_id }
  const tooMany = spawnSync(process.execPath, [cli, 'read'], {
    cwd: root, encoding: 'utf8', env,
    input: JSON.stringify({ ids: Array.from({ length: 40000 }, (_, i) => 'b' + i) })
  })
  assert.equal(tooMany.status, 2)
  assert.equal(JSON.parse(tooMany.stdout).code, 'INVALID_INPUT')

  const db = new DatabaseSync(join(store, 'index.sqlite'))
  db.exec('DROP TABLE refs')
  db.close()
  const dropRefsRead = spawnSync(process.execPath, [cli, 'read'], {
    cwd: root, encoding: 'utf8', env,
    input: JSON.stringify({ ids: [ev4] })
  })
  assert.equal(dropRefsRead.status, 0)
  assert.equal(JSON.parse(dropRefsRead.stdout).records[0].id, ev4)
})
