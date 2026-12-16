import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

const file = fileURLToPath(import.meta.url)
const sha = text => createHash('sha256').update(text).digest('hex')
const source = "module.exports = amount => amount * require('./rate.json').rate\n"
const feeTest = `const test = require('node:test')
const assert = require('node:assert/strict')
test('fee on 100', () => {
  const actual = require('./fee.cjs')(100)
  require('node:fs').writeFileSync('amount.txt', String(actual))
  assert.equal(actual, 10, 'fee mismatch')
})
`
const decision = '캐시 무효화는 배포 직후 실행한다'
const correction = '캐시 무효화의 배포 직후 실행을 철회한다. 수동 승인 후에만 실행한다'
const queries = [
  ['literal', '캐시 무효화', true],
  ['inflected', '캐시를 무효화하는', true],
  ['english', 'cache invalidation', true],
  ['compression', '캐시 압축', false]
]
// Independent task relevance is separate from the observed v1 lexical match.
const gold = {
  version: 1, amount: 10, queries, decision, correction,
  changes: [
    ['original', 'matched', 'matched', 10],
    ['rate', 'matched', 'changed', 20],
    ['comment', 'changed', 'changed', 10],
    ['description', 'matched', 'changed', 10]
  ],
  rank: ['oldest', 'second', 'third', 'newest'],
  visible: [
    ['pending', []], ['other-project', ['foreign']], ['foreign-only', []],
    ['pending-only', []], ['raw-only', []], ['unrelated-only', ['unrelated']],
    ['homonym', ['original', 'title']], ['no-answer', []],
    ['before-approval', ['original', 'title']], ['after-approval', ['replacement', 'title']],
    ['history', ['original', 'replacement', 'title']], ['reverse-project', ['foreign']]
  ]
}
const v1Hits = [1, 0, 0, 1]
const rankLabel = 'samecheck'
const feeLabel = 'feecheck'

function metadata() {
  const head = execFileSync('git', ['--git-dir=.git', 'rev-parse', 'HEAD'], {
    cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  }).trim()
  assert.match(head, /^[a-f0-9]{40}$/)
  return {
    version: 1, base: '76b6040767b45b395fac3d6157651f53eab041bb', head,
    node: process.version, platform: process.platform, model: 'synthetic', arm: 'C',
    seed: 'fixed', repetitions: 2, source: 'stage0-handwritten-applicability',
    goldVersion: gold.version, goldHash: sha(JSON.stringify(gold)),
    evaluatorHash: sha(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'))
  }
}

function search(api, binding, query, options = {}) {
  const result = api.withQuery(binding, p => api.recall(p, { query, ...options }))
  assert.equal(result.coverage, 'both_searched')
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.missing_source_ids, [])
  return result
}

let stage = 'setup'
function measureFee(api, binding) {
  const path = name => join(binding.root, name)
  const save = (name, body) => writeFileSync(path(name), body)
  const settings = (rate, description = 'standard') => save('rate.json', JSON.stringify({ rate, description }))
  save('fee.cjs', source)
  save('fee.test.cjs', feeTest)
  settings(0.1)
  const command = [process.execPath, '--test', path('fee.test.cjs')]
  const scopes = [['fee.cjs'], ['fee.cjs', 'rate.json'], []]
  const records = scopes.map(paths => api.check(binding, 'fee', paths.map(path), command, undefined, feeLabel))
  const past = records.map(r => {
    assert.equal(r.exit_code, 0)
    return r.observed
  })
  const cases = []
  for (const [id] of gold.changes) {
    stage = 'fee-' + id
    if (id === 'rate') settings(0.2)
    if (id === 'comment') {
      settings(0.1)
      save('fee.cjs', source + '// explanatory text only\n')
    }
    if (id === 'description') {
      save('fee.cjs', source)
      settings(0.1, 'same numeric rate')
    }
    const { evidence, wiki } = search(api, binding, feeLabel)
    assert.deepEqual(wiki, [])
    assert.equal(evidence.length, 3)
    const comparisons = records.map(record => {
      const found = evidence.find(e => e.id === record.evidence_id)
      assert.equal(found.observed, 'passed')
      return found.comparison
    })
    save('amount.txt', '')
    const run = spawnSync(command[0], command.slice(1), {
      cwd: binding.root, encoding: 'utf8', timeout: 15000
    })
    assert.ok(!run.error && run.signal === null)
    const amount = readFileSync(path('amount.txt'), 'utf8')
    assert.match(amount, /^\d+$/)
    if (run.status !== 0) {
      assert.match(run.stdout, /fee mismatch/)
      assert.match(run.stdout, /ERR_ASSERTION/)
    }
    cases.push({ id, source: comparisons[0], both: comparisons[1], unwatched: comparisons[2],
      current: { amount: Number(amount), exit: run.status } })
  }
  return { unit: 'mutation_state', past, cases }
}

async function measureRanking(api, binding) {
  stage = 'ranking'
  const checks = []
  for (const name of gold.rank) {
    const path = join(binding.root, name + '.cjs')
    writeFileSync(path, "require('node:assert/strict').equal(2 + 2, 4)\n")
    const record = api.check(binding, 'ranking', [path], [process.execPath, path], undefined, rankLabel)
    assert.equal(record.observed, 'passed')
    const saved = api.withProject(binding, p => p.lookup(record.evidence_id).record)
    assert.deepEqual(saved.watched.map(w => w.path), [name + '.cjs'])
    if (checks.length) assert.ok(checks.at(-1).time < saved.recorded_at)
    checks.push({ name, id: record.evidence_id, path, watched: saved.watched[0].path, time: saved.recorded_at })
    await wait(10)
  }
  for (const item of checks.slice(1)) writeFileSync(item.path, "throw Error('changed')\n")
  function ranked(options) {
    const { evidence, wiki } = search(api, binding, rankLabel, options)
    assert.deepEqual(wiki, [])
    return evidence.map(e => {
      const item = checks.find(c => c.id === e.id)
      assert.equal(e.observed, 'passed')
      assert.equal(e.recorded_at, item.time)
      return [item.name, e.comparison]
    })
  }
  const defaults = ranked({})
  const expanded = ranked({ limit: 4 })
  // These diagnostics get access to the expanded set only after both product calls.
  const matchedFirst = expanded.toSorted((a, b) => Number(b[1] === 'matched') - Number(a[1] === 'matched'))
  const target = expanded.filter(([name]) => checks.find(c => c.name === name).watched === 'oldest.cjs')
  return { unit: 'check', defaults, expanded, diagnostics: { matchedFirst, target } }
}

function measureWiki(api, binding, foreign) {
  stage = 'wiki'
  const ids = new Map()
  const visibility = []
  const query = queries[0][1]
  const task_id = 'invalidation'
  function proposal(project, request_id, claim, extra = {}) {
    const note = api.withProject(project, p => api.propose(p, {
      request_id, task_id, claim, kind: 'decision', basis: 'user_statement', evidence_ids: [], ...extra
    }))
    assert.equal(note.status, 'pending_review')
    assert.deepEqual(note.missing, [])
    return note.proposal_id
  }
  function publish(project, name, id, claim) {
    const draft = api.withProject(project, p => api.review(p, id))
    assert.equal(draft.diff.after, claim)
    assert.equal(draft.diff.before, name === 'replacement' ? decision : '')
    assert.equal(draft.basis, name === 'replacement' ? 'observed' : 'user_statement')
    const { wiki_id } = api.withProject(project, p => api.approve(p, id, draft.digest))
    assert.ok(wiki_id && !ids.has(wiki_id))
    ids.set(wiki_id, name)
    return wiki_id
  }
  function inspect(project, text, history = false) {
    const result = search(api, project, text, history ? { include_superseded: true } : {})
    assert.deepEqual(result.evidence, [])
    assert.ok(!JSON.stringify(result).includes('rawonlymarker'))
    return result.wiki.map(w => {
      const name = ids.get(w.id)
      assert.ok(name && (project === foreign) === (name === 'foreign'), 'scope violation')
      assert.equal(w.review, history && name === 'original' ? 'superseded' : 'approved')
      assert.equal(w.comparison, name === 'replacement' ? 'matched' : 'not_applicable')
      return name
    }).sort()
  }
  function probe(id, text = query, project = binding) {
    stage = 'visibility-' + id
    const visible = inspect(project, text, id === 'history')
    assert.deepEqual(visible, gold.visible.find(([key]) => key === id)[1])
    visibility.push([id, visible])
  }
  function denied(project, requested) {
    const result = api.withQuery(project, p => api.read(p, { ids: requested }))
    assert.deepEqual(result.records, [])
    assert.deepEqual(result.unavailable_ids, requested)
    return result.unavailable_ids.length
  }
  const first = proposal(binding, 'first', decision)
  probe('pending')
  const original = publish(binding, 'original', first, decision)
  stage = 'single-document'
  const single = queries.map(([id, text, relevant]) => {
    const hits = inspect(binding, text)
    assert.ok(hits.every(name => name === 'original'))
    return { id, relevant, hits: hits.length }
  })

  stage = 'scope'
  const foreignClaim = '캐시 무효화는 foreignonlymarker 조건에서 실행한다'
  const other = publish(foreign, 'foreign', proposal(foreign, 'other', foreignClaim), foreignClaim)
  const pending = proposal(binding, 'pending', '캐시 무효화는 pendingonlymarker 단계에서 실행한다')
  const { project_id } = binding
  const body = '캐시 무효화 rawonlymarker'
  const session_id = 'synthetic-applicability'
  const event = { project_id, role: 'user', visibility: 'public', body, observed_at: '2026-12-01T00:00:00Z' }
  const bytes = JSON.stringify(event) + '\n'
  api.storeSession(binding, { project_id, session_id, host: 'codex', start: 0, events: [event],
    cursor: { format: 'jsonl', position: Buffer.byteLength(bytes), fingerprint: sha(bytes) } })
  const key = api.localKey(project_id, 'codex', session_id)
  assert.equal(api.showSession(binding, key).events[0].body, body)
  probe('other-project', query, foreign)
  probe('foreign-only', 'foreignonlymarker')
  probe('pending-only', 'pendingonlymarker')
  probe('raw-only', 'rawonlymarker')
  const title = '도서 제목 캐시 무효화는 서가에 등록한다'
  const unrelated = '우편번호는 다섯 자리로 표시한다'
  publish(binding, 'title', proposal(binding, 'book', title), title)
  publish(binding, 'unrelated', proposal(binding, 'postal', unrelated), unrelated)
  probe('unrelated-only', '우편번호')
  probe('homonym')
  probe('no-answer', '바다거북')

  stage = 'correction'
  const policy = join(binding.root, 'policy.json')
  writeFileSync(policy, JSON.stringify({ automatic: false }))
  const proof = api.check(binding, task_id, [policy], [process.execPath, '-e',
    "require('node:assert/strict').equal(require(process.argv[1]).automatic,false)", policy], undefined, 'policycheck')
  assert.equal(proof.observed, 'passed')
  const amend = proposal(binding, 'amend', correction, { kind: 'correction', target_id: original,
    basis: 'observed', evidence_ids: [proof.evidence_id] })
  probe('before-approval')
  const unavailable = denied(binding, [pending, amend, other])
  const replacement = publish(binding, 'replacement', amend, correction)
  probe('after-approval')
  probe('history')
  probe('reverse-project', query, foreign)
  const reverseUnavailable = denied(foreign, [original, replacement, proof.evidence_id])
  const details = api.withQuery(binding, p => api.read(p, { ids: [replacement, proof.evidence_id] }))
  assert.deepEqual(details.records.map(r => r.id), [replacement, proof.evidence_id])
  assert.equal(details.records[0].excerpt, correction)
  assert.deepEqual(details.records[0].source_ids, [proof.evidence_id])
  assert.equal(details.records[1].observed, 'passed')
  return { unit: 'query', single, visibility, unavailable, reverseUnavailable,
    correctionProof: details.records[1].observed }
}

async function measure(dir) {
  const api = Object.assign({},
    await import('../../dist/store/bindings.js'), await import('../../dist/store/project.js'),
    await import('../../dist/store/recall-index.js'), await import('../../dist/retrieval/query.js'),
    await import('../../dist/domain/check.js'), await import('../../dist/domain/knowledge.js'),
    await import('../../dist/store/sessions.js'), await import('../../dist/domain/session.js'))
  function project(name) {
    const path = join(dir, name)
    mkdirSync(path)
    return api.bind(path)
  }
  const fee = measureFee(api, project('fee'))
  const ranking = await measureRanking(api, project('ranking'))
  const wiki = measureWiki(api, project('wiki'), project('foreign'))
  return { fee, ranking, wiki }
}

export function verifyApplicability(report) {
  const defaults = [['newest', 'changed'], ['third', 'changed'], ['second', 'changed']]
  const target = [['oldest', 'matched']]
  const expected = {
    status: 'PASS', metadata: metadata(),
    fee: { unit: 'mutation_state', past: ['passed', 'passed', 'passed'],
      cases: gold.changes.map(([id, source, both, amount]) => ({
        id, source, both, unwatched: 'unknown', current: { amount, exit: amount === gold.amount ? 0 : 1 }
      })) },
    ranking: { unit: 'check', defaults, expanded: [...defaults, ...target],
      diagnostics: { matchedFirst: [...target, ...defaults], target } },
    wiki: { unit: 'query', single: queries.map(([id, , relevant], i) => ({ id, relevant, hits: v1Hits[i] })),
      visibility: gold.visible, unavailable: 3, reverseUnavailable: 3, correctionProof: 'passed' }
  }
  assert.deepEqual(report, expected)
  return report
}

function isolated() {
  const dir = mkdtempSync(join(tmpdir(), 'stage0-scope-'))
  try {
    const child = spawnSync(process.execPath, [file, '--isolated'], {
      cwd: dir, timeout: 90000, encoding: 'utf8',
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
        TEMP: dir, TMP: dir, TMPDIR: dir, APPDATA: dir, LOCALAPPDATA: dir,
        MOONSHOT_MEMORY_HOME: join(dir, 'memory') }
    })
    if (child.status !== 0) {
      const reason = child.stderr?.match(/FAILED applicability [\w -]+/)?.[0]
      throw new Error(reason ?? 'FAILED applicability child ' + (child.error?.code ?? child.status))
    }
    return JSON.parse(child.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function runApplicability() {
  const provenance = metadata()
  const first = isolated()
  assert.deepEqual(isolated(), first, 'FAILED applicability repeatability')
  return verifyApplicability({ status: 'PASS', metadata: provenance, ...first })
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv[2] === '--isolated') {
    try {
      const dir = process.cwd()
      assert.equal(dir, tmpdir())
      assert.equal(process.env.MOONSHOT_MEMORY_HOME, join(dir, 'memory'))
      console.log(JSON.stringify(await measure(dir)))
    } catch (error) {
      const line = error.stack?.match(/applicability\.mjs:(\d+)/)?.[1]
      console.error('FAILED applicability ' + stage + ' ' + (error.code ?? 'ERROR') + ' L' + line)
      process.exitCode = 1
    }
  } else console.log(JSON.stringify(runApplicability()))
}
