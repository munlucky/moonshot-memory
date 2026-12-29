import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { approve, pendingIds, pendingReviews, propose, reject, review, reviewTask } from '../dist/domain/knowledge.js'

function publication(t) {
  const dir = mkdtempSync(join(tmpdir(), 'moonmem-correction-'))
  const old = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(dir, 'home')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = join(dir, 'repo')
  mkdirSync(root)
  const binding = bind(root)
  const run = fn => withProject(binding, fn)
  const draft = (task_id, claim, target_id) => run(p => propose(p, {
    request_id: task_id, task_id, claim, basis: 'user_statement', evidence_ids: [],
    ...(target_id ? { kind: 'correction', target_id } : { kind: 'decision' })
  })).proposal_id
  const publish = id => run(p => approve(p, id, review(p, id).digest)).wiki_id
  const damage = id => {
    writeFileSync(join(home, 'projects', binding.project_id, 'wiki', id + '.md'), 'damaged\n', { flag: 'r+' })
    assert.equal(run(p => p.isSealed()), true)
  }
  return { run, draft, publish, damage }
}

for (const mode of ['list', 'ids']) {
  test('pending ' + mode + ' restores a proposal when its ordinary publication is damaged', t => {
    const { run, draft, publish, damage } = publication(t)
    const id = draft('single', 'Use TOML')
    const wiki = publish(id)
    const pending = () => mode === 'list' ? run(pendingReviews).pending : run(p => pendingIds(p, 'single'))
    assert.deepEqual(pending(), [])
    damage(wiki)
    assert.deepEqual(pending(), [id])
  })
}

function damagedCorrection(t) {
  const { run, draft, publish, damage } = publication(t)
  const target = publish(draft('A', 'Use TOML'))
  const winning = draft('B', 'Use YAML', target)
  const rival = draft('C', 'Use JSON', target)
  const digest = run(p => review(p, rival).digest)
  const replacement = publish(winning)
  const state = () => run(p => reviewTask(p, 'A')).events.find(e => e.id === target).review
  assert.equal(state(), 'superseded')
  const stale = run(pendingReviews).items.find(i => i.proposal_id === rival)
  assert.equal(stale.blocked, 'STALE_TARGET')
  damage(replacement)
  return { run, state, winning, rival, digest, noteDigest: stale.note_digest }
}

test('task review restores an original superseded by a damaged correction in another task', t => {
  const { run, state, rival, digest } = damagedCorrection(t)
  assert.equal(state(), 'approved')
  assert.equal(state(), 'approved')
  assert.equal(run(p => review(p, rival)).digest, digest)
})

test('detail checks its target before grouping, then an unrelated task review reconciles all corrections', t => {
  const { run, rival, digest } = damagedCorrection(t)
  assert.throws(() => run(p => review(p, rival)), { code: 'CONFLICT', exit: 3 })
  run(p => reviewTask(p, 'unrelated'))
  assert.equal(run(p => review(p, rival)).digest, digest)
})

test('pending review restores the unpublished proposal and unblocks the competing correction', t => {
  const { run, winning, rival, digest } = damagedCorrection(t)
  const { pending, items } = run(pendingReviews)
  assert.deepEqual(new Set(pending), new Set([winning, rival]))
  assert.equal(items.find(i => i.proposal_id === rival).digest, digest)
})

test('task-scoped pending IDs include a correction whose only publication is damaged', t => {
  const { run, winning } = damagedCorrection(t)
  assert.deepEqual(run(p => pendingIds(p, 'B')), [winning])
})

test('direct approval can use the reviewed digest after the rival publication is damaged', t => {
  const { run, state, rival, digest } = damagedCorrection(t)
  assert.equal(run(p => approve(p, rival, digest)).status, 'approved')
  assert.equal(state(), 'superseded')
})

test('direct rejection requires the reviewed digest again after the rival publication is damaged', t => {
  const { run, rival, digest, noteDigest } = damagedCorrection(t)
  assert.throws(() => run(p => reject(p, rival, noteDigest)), { code: 'CONFLICT', exit: 3 })
  assert.equal(run(p => reject(p, rival, digest)).status, 'rejected')
})
