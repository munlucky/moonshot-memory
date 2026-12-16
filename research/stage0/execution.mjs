import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { codingInputs, codingGold, validateInputs, digest, cutoff } from './coding-cases.mjs'
import { pairedExample, scorePairs } from './paired.mjs'

const file = fileURLToPath(import.meta.url)
const base = '76b6040767b45b395fac3d6157651f53eab041bb'
const gold = codingGold()
const inputs = codingInputs()
const timeout = 15000
function metadata() {
  validateInputs(inputs)
  const head = execFileSync('git', ['--git-dir=.git', 'rev-parse', 'HEAD'], {
    cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  }).trim()
  assert.match(head, /^[a-f0-9]{40}$/)
  return { version: 1, base, head, node: process.version, platform: process.platform,
    model: 'scripted', host: 'synthetic', seed: 'fixed', repetitions: 2, timeoutMs: timeout,
    source: 'stage0-handwritten-coding', cutoff, goldVersion: 1, goldHash: digest(gold),
    inputHash: digest(inputs), evaluatorHash: digest(['execution', 'paired', 'coding-cases'].map(name =>
      readFileSync(new URL('./' + name + '.mjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n'))) }
}

function environment(dir) {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
    TEMP: dir, TMP: dir, TMPDIR: dir, APPDATA: dir, LOCALAPPDATA: dir,
    MOONSHOT_MEMORY_HOME: join(dir, 'memory'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0'
  }
}

async function familyProbe(dir) {
  const { bind, classifyPathAttribution } = await import('../../dist/store/bindings.js')
  const { withProject } = await import('../../dist/store/project.js')
  const { withQuery } = await import('../../dist/store/recall-index.js')
  const { propose, review, approve } = await import('../../dist/domain/knowledge.js')
  const { recall, read } = await import('../../dist/retrieval/query.js')
  const { enableSync, syncStatus } = await import('../../dist/adapters/sessions/sync.js')
  const root = join(dir, 'primary'), peer = join(dir, 'peer'), other = join(dir, 'other')
  const logs = join(dir, 'synthetic')
  for (const folder of [root, other, logs]) mkdirSync(folder)
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore', timeout })
  git('init', '-q', '--template=')
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture')
  git('worktree', 'add', '--detach', peer)
  const a = bind(root), b = bind(peer), foreign = bind(other)
  assert.equal(a.project_id, b.project_id)
  assert.notEqual(a.binding_id, b.binding_id)
  assert.notEqual(a.project_id, foreign.project_id)
  const manifest = join(dir, 'scope.json')
  writeFileSync(manifest, JSON.stringify([{ source: 'codex', root: logs }]))
  enableSync(a, manifest, enableSync(a, manifest).digest)
  const claim = 'familyfixture 프로젝트 공용 결정'
  const wiki = withProject(a, p => {
    const note = propose(p, { task_id: 'family', request_id: 'shared', kind: 'decision',
      claim, basis: 'user_statement', evidence_ids: [] })
    return approve(p, note.proposal_id, review(p, note.proposal_id).digest).wiki_id
  })
  function visible(binding, permitted) {
    return withQuery(binding, p => {
      const result = recall(p, { query: 'familyfixture' })
      assert.equal(result.coverage, 'both_searched')
      assert.deepEqual(result.evidence, [])
      assert.deepEqual(result.wiki.map(r => r.id), permitted ? [wiki] : [])
      const detail = read(p, { ids: [wiki] })
      assert.deepEqual(detail.records.map(r => r.excerpt), permitted ? [claim] : [])
      assert.deepEqual(detail.unavailable_ids, permitted ? [] : [wiki])
      return result.wiki.length
    })
  }
  return { primary: syncStatus(a).approval, sibling: syncStatus(b).approval,
    attribution: classifyPathAttribution(a, peer), siblingWiki: visible(b, true), foreignWiki: visible(foreign, false) }
}

// Fixed local grader. A non-assertion failure, a different assertion or a
// failure outside deepStrictEqual must never count as a successful negative control.
const grader = String.raw`const assert = require('node:assert/strict')
const solve = require('./main.cjs')
const { code, vectors } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
for (const [input, expected] of vectors) {
  const actual = solve(input)
  try {
    assert.deepStrictEqual(actual, expected, code)
  } catch (error) {
    if (error.code !== 'ERR_ASSERTION' || error.operator !== 'deepStrictEqual') throw error
    process.stdout.write(error.message.split('\n')[0])
    process.exitCode = 1
    break
  }
}`

export function verifyExit(result, expectedCode) {
  assert.ok(!result.error && result.signal === null, 'FAILED grader process')
  assert.equal(result.stderr, '', 'FAILED grader unexpected stderr')
  assert.equal(result.status, expectedCode ? 1 : 0, 'FAILED grader exit')
  assert.equal(result.stdout, expectedCode ?? '', 'FAILED grader assertion')
  return { exit: result.status, failure: result.stdout || null }
}

function control(dir, task, positive) {
  const work = mkdtempSync(join(dir, 'control-'))
  const checkout = join(work, 'checkout')
  mkdirSync(checkout)
  const { tree, id } = task
  const fixed = gold[id]
  const prefix = (tree.dependency ?? '') + '\n'
  const main = join(checkout, 'main.cjs')
  writeFileSync(main, prefix + tree.main)
  if (tree.settings) writeFileSync(join(checkout, 'settings.json'), JSON.stringify(tree.settings))
  if (positive) writeFileSync(main, prefix + fixed.positive)
  const result = spawnSync(process.execPath, ['-e', grader], {
    cwd: checkout, env: environment(work), encoding: 'utf8', timeout,
    input: JSON.stringify({ code: fixed.code, vectors: fixed.vectors })
  })
  return verifyExit(result, positive ? null : fixed.code)
}

let stage = 'setup'
async function measure(dir) {
  validateInputs(inputs)
  stage = 'family'
  const scope = await familyProbe(dir)
  const cases = inputs.map(task => {
    stage = task.id + '-positive'
    const positive = control(dir, task, true)
    stage = task.id + '-negative'
    const negative = control(dir, task, false)
    return { id: task.id, positive, negative }
  })
  return { cases, scope }
}

function isolated() {
  const dir = mkdtempSync(join(tmpdir(), 'stage0-coding-'))
  try {
    const child = spawnSync(process.execPath, [file, '--isolated'], {
      cwd: dir, env: environment(dir), encoding: 'utf8', timeout: 90000
    })
    if (child.status !== 0) {
      const reason = child.stderr?.match(/FAILED coding [\w -]+/)?.[0]
      throw new Error(reason ?? 'FAILED coding child ' + (child.error?.code ?? child.status))
    }
    return JSON.parse(child.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

function example() {
  const { plan, rows } = pairedExample()
  return scorePairs(plan, rows)
}

export function verifyPairedCoding(result) {
  const expected = {
    status: 'PASS', metadata: metadata(), unit: 'scripted_grader_control',
    cases: inputs.map(({ id }) => ({ id, positive: { exit: 0, failure: null },
      negative: { exit: 1, failure: gold[id].code } })),
    scope: { primary: 'active', sibling: 'disabled', attribution: 'CWD_SIBLING_WORKTREE_UNAPPROVED',
      siblingWiki: 1, foreignWiki: 0 },
    arithmeticExample: example(), costUSD: null, costReason: 'not_measured',
    beforeEdit: null, beforeEditReason: 'not_measured'
  }
  assert.deepEqual(result, expected)
  const { n00, n01, n10, n11, N, net, regression } = result.arithmeticExample
  assert.deepEqual([n00, n01, n10, n11, N, net.value, regression.value], [1, 2, 1, 2, 6, 1 / 6, 1 / 3])
  return result
}

export function runPairedCoding() {
  const provenance = metadata()
  const first = isolated()
  assert.deepEqual(isolated(), first, 'FAILED coding repeatability')
  return verifyPairedCoding({ status: 'PASS', metadata: provenance, unit: 'scripted_grader_control', ...first,
    arithmeticExample: example(), costUSD: null, costReason: 'not_measured',
    beforeEdit: null, beforeEditReason: 'not_measured' })
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  if (process.argv[2] === '--isolated') {
    try {
      const dir = process.cwd()
      assert.equal(dir, tmpdir())
      assert.equal(process.env.MOONSHOT_MEMORY_HOME, join(dir, 'memory'))
      console.log(JSON.stringify(await measure(dir)))
    } catch (error) {
      const line = error.stack?.match(/execution\.mjs:(\d+)/)?.[1]
      console.error('FAILED coding ' + stage + ' ' + (error.code ?? 'ERROR') + ' L' + line)
      process.exitCode = 1
    }
  } else console.log(JSON.stringify(runPairedCoding()))
}
