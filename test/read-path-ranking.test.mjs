import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, statSync, unlinkSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bind } from '../dist/store/bindings.js'
import { withProject, withSnapshot } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { scopedSearch, scopedSearchBoth } from '../dist/retrieval/scoped-search.js'
import { recall } from '../dist/retrieval/query.js'
import { projectStatus } from '../dist/domain/knowledge.js'
import { observeFiles } from '../dist/store/observe-files.js'
import { compare } from '../dist/domain/check.js'
import { base, reviewDigest } from '../dist/domain/records.js'

const sha = data => createHash('sha256').update(data).digest('hex')
function lab(t) {
  const dir = mkdtempSync(join(tmpdir(), 'moonmem-readpath-'))
  const previous = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  t.after(() => {
    if (previous === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = previous
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const root = join(dir, 'work')
  mkdirSync(root)
  writeFileSync(join(root, 'a.txt'), 'alpha')
  writeFileSync(join(root, 'b.txt'), 'beta')
  const binding = bind(root)
  const watch = (path, data) => ({ path, sha256: sha(data) })
  const sets = [[watch('a.txt', 'alpha')], [watch('a.txt', 'alpha'), watch('b.txt', 'beta')], [watch('gone.txt', 'x')], [watch('../out.txt', 'x')], []]
  withProject(binding, p => {
    for (let i = 0; i < 60; i++) {
      const summary = 'engine ' + 'engine '.repeat(i % 4) + 'filler '.repeat(i % 7) + 'x' + i % 9
      const record = base(binding.project_id, 'T' + i % 3, summary)
      if (i % 3 === 2) {
        const refs = [{ relation: 'proposal', dst: randomUUID(), expected_digest: sha('p' + i) }]
        p.save({ ...record, producer: 'moonmem', kind: 'wiki', type: 'decision', title: summary, body: summary, refs, review_digest: reviewDigest(refs, summary),
          verified: [{ by: 'user', at: record.recorded_at }] })
      } else {
        p.save({ ...record, kind: 'evidence', source: 'check', label: 'engine case ' + i % 9, observed: i % 2 ? 'passed' : 'failed',
          exit_code: i % 2 ? 0 : 1, observed_at: record.recorded_at, refs: [], watched: sets[i % sets.length] })
      }
    }
  })
  return { root, binding, file: id => join(dir, 'home', 'projects', binding.project_id, 'evidence', id + '.json') }
}

test('the single pass ranks both layers like the separate searches', t => {
  const { binding } = lab(t)
  withQuery(binding, p => {
    assert.ok(p.sealed)
    for (const word of ['engine', 'filler', 'case', 'x1', 'none']) for (const limit of [1, 3, 12]) {
      const terms = ['"' + word + '"*'], both = scopedSearchBoth(p.db, {}, word, terms, limit)
      for (const kind of ['wiki', 'evidence'])
        assert.deepEqual(both[kind].map(h => h.id), scopedSearch(p.db, kind, {}, word, terms, true).slice(0, limit).map(h => h.id), word + kind + limit)
    }
  })
})

test('a recall from the sealed index equals one from the files and still sees every change', async t => {
  const { root, binding, file } = lab(t)
  const ask = () => withQuery(binding, p => recall(p, { query: 'engine', limit: 5 }))
  const strict = () => withProject(binding, p => recall(p, { query: 'engine', limit: 5 }), 'verify')
  const first = ask()
  assert.deepEqual(first, strict())
  assert.equal(first.evidence.length, 5)
  writeFileSync(join(root, 'a.txt'), 'other')
  assert.deepEqual(ask(), strict())
  // Same size, restored times: only the change time tells.
  const target = file(first.evidence[0].id), { atime, mtime } = statSync(target), text = readFileSync(target, 'utf8')
  writeFileSync(target, text.replace('engine', 'enginf'))
  utimesSync(target, atime, mtime)
  const tampered = ask()
  assert.ok(!tampered.evidence.some(hit => hit.id === first.evidence[0].id))
  for (const watched of [false, true])
    assert.equal((await withSnapshot(binding, projectStatus, undefined, watched)).index_state, 'stale')
  writeFileSync(target, text)
  assert.deepEqual(ask(), strict())
  unlinkSync(target)
  assert.ok(!ask().evidence.some(hit => hit.id === first.evidence[0].id))
})

test('files observed in the pool give the verdicts of the synchronous comparison', async t => {
  const { root, binding } = lab(t)
  mkdirSync(join(root, 'folder'))
  const paths = ['a.txt', 'gone.txt', 'folder', '../out.txt', 'a.txt/x', '.'], seen = new Map()
  await observeFiles(root, paths, seen)
  for (const path of paths) for (const sha256 of [sha('alpha'), sha('zz'), 'missing', 'unknown']) {
    const check = { source: 'check', watched: [{ path, sha256 }] }
    assert.deepEqual(compare(check, root, undefined, seen), compare(check, root), path)
  }
  const { result } = await withSnapshot(binding, projectStatus)
  assert.deepEqual(result, withProject(binding, p => { p.rescan(); return projectStatus(p) }))
  assert.deepEqual((await withSnapshot(binding, projectStatus, undefined, true)).result, result)
  assert.deepEqual(result.comparisons, { matched: 16, changed: 8, unknown: 16 })
})
