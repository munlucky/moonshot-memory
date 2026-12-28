import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z as real } from 'zod'
import { bind, forServer } from '../dist/store/bindings.js'
import { cardBlock, saveCards } from '../dist/store/work-card.js'
import { closeConnections, encode, keepConnections, withProject } from '../dist/store/project.js'
import { base, catalog } from '../dist/domain/records.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { compile } from '../dist/domain/json-schema.js'
import { pendingReviews, projectStatus, propose, review, reviewTask } from '../dist/domain/knowledge.js'
import { release, transaction } from '../dist/store/session-index.js'
import { discoverEntries } from '../dist/adapters/sessions/discover.js'
import { check } from '../dist/domain/check.js'
import { close, handoff, resume } from '../dist/domain/handoffs.js'
import { recall } from '../dist/retrieval/query.js'
import { gitLayout } from '../dist/adapters/git/layout.js'
import { withQuery } from '../dist/store/recall-index.js'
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
