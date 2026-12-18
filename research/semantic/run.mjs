import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const product = resolve(import.meta.dirname, '../../dist/cli/main.js')
const research = join(import.meta.dirname, 'recall.mjs')
const modes = ['lexical', 'semantic', 'fused']
const claims = {
  password: 'Password reset links expire after fifteen minutes.',
  invite: 'Team invitation links expire after seven days.',
  refund: 'Refund requests require the original receipt.',
  shipping: 'Shipping address changes close when the parcel leaves the warehouse.',
  backup: '데이터베이스 백업은 매일 자정에 실행한다.',
  restore: '데이터베이스 복원 훈련은 매달 첫 월요일에 진행한다.',
  receipt: '영수증은 결제 완료 후 이메일로 발송한다.',
  export: 'CSV 내보내기에는 UTF-8 문자 인코딩을 사용한다.',
  identifier: 'Call resolveInvoiceOwner to find the billing contact.',
  symbol: 'In templates use ?? for missing values and || for empty strings.',
  code: 'ERR_LOCK_407 means the invoice is locked by an editor.',
  near: 'ERR_LOCK_470 means the shipment is locked by a courier.',
  draft: 'DRAFT_ORCHID proposes overnight support.',
  old: 'LEGACY_MINT sets the retry count to eight.',
  correction: 'RETRY_SAGE replaces the old retry count with three.',
  observed: 'PROBE_QUARTZ recorded a batch size of seventeen.'
}

// Labels and expected sets stay in the evaluator, outside the retrieval process.
const cases = [
  ['en-ko', '비밀번호 재설정 링크는 언제 만료되나요?', ['password']],
  ['en-ko', '팀 초대 링크의 유효 기간은?', ['invite']],
  ['en-ko', '환불 요청에 필요한 서류는 무엇인가요?', ['refund']],
  ['en-ko', '배송 주소는 언제까지 바꿀 수 있나요?', ['shipping']],
  ['ko-en', 'When do we back up the database?', ['backup']],
  ['ko-en', 'How often do we practice restoring the database?', ['restore']],
  ['ko-en', 'How do customers receive their receipt after payment?', ['receipt']],
  ['ko-en', 'Which character encoding is used for spreadsheet exports?', ['export']],
  ['same', 'When do password reset links expire?', ['password']],
  ['same', 'When do team invitation links expire?', ['invite']],
  ['same', 'What receipt is required for refund requests?', ['refund']],
  ['same', 'When do shipping address changes close?', ['shipping']],
  ['same', '데이터베이스 백업은 언제 실행하나요?', ['backup']],
  ['same', '데이터베이스 복원 훈련은 언제 하나요?', ['restore']],
  ['same', '영수증은 결제 후 어떻게 발송하나요?', ['receipt']],
  ['same', 'CSV 내보내기에는 어떤 인코딩을 쓰나요?', ['export']],
  ['identifier', 'resolveInvoiceOwner', ['identifier']],
  ['symbol', '?? ||', ['symbol']],
  ['error', 'ERR_LOCK_407', ['code']],
  ['near', 'Which lock error is for the courier instead of the invoice editor?', ['near']],
  ['multi', '비밀번호 재설정과 팀 초대 링크의 만료 기한을 비교해주세요', ['password', 'invite']],
  ['multi', 'Both database backup and restore drill schedules', ['backup', 'restore']],
  ['unknown', 'What is the cancellation fee for a hotel booking?', []],
  ['unknown', '사내 주차장 이용 요금은 얼마인가요?', []],
  ['unknown', 'ERR_LOCK_999', []],
  ['pending', 'DRAFT_ORCHID', []],
  ['superseded', 'Which old setting was named LEGACY_MINT?', []],
  ['correction', 'RETRY_SAGE', ['correction']],
  ['changed', 'PROBE_QUARTZ', []],
  ['empty', '비밀번호 재설정', []]
]
const initial = Object.keys(claims).filter(k => !['draft', 'correction'].includes(k))
const active = initial.filter(k => !['old', 'observed'].includes(k)).concat('correction')
export const digest = createHash('sha256').update(JSON.stringify({ claims, cases, initial, active })).digest('hex')
const pin = '94f6c3c146fd1184547c6209c0d3f874ac71ee3c11ebc88b13825f47fb1adeb2'

function ensure(ok, reason) {
  if (!ok) throw Error(reason)
}

export function verifyCorpus() {
  ensure(digest === pin && new Set(cases.map(row => row[1])).size === cases.length, 'fixture_drift')
  for (const [, , expected] of cases) ensure(expected.every(k => active.includes(k)), 'label_outside_scope')
  return cases.length
}

export function score(pairs, mode) {
  const out = { supported: 0, hit3: 0, all3: 0, found: 0, required: 0, mrr3: 0,
    gains: 0, losses: 0, net: 0, unsupported: 0, returned: 0, empty: 0, supportedEmpty: 0 }
  for (const { expected, rankings } of pairs) {
    const top = rankings[mode].slice(0, 3)
    if (!expected.length) {
      out.unsupported++
      if (top.length) out.returned++
      else out.empty++
      continue
    }
    out.supported++
    if (!top.length) out.supportedEmpty++
    const found = expected.filter(k => top.includes(k)).length
    const baseline = rankings.lexical.slice(0, 3).some(k => expected.includes(k))
    out.found += found
    out.required += expected.length
    if (found === expected.length) out.all3++
    if (found) {
      out.hit3++
      out.mrr3 += 1 / (1 + top.findIndex(k => expected.includes(k)))
      if (!baseline) out.gains++
    } else if (baseline) out.losses++
  }
  out.mrr3 = out.supported ? Number((out.mrr3 / out.supported).toFixed(4)) : null
  out.net = out.gains - out.losses
  return out
}

function timings(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const percentile = p => Math.round(sorted[Math.ceil(p * sorted.length) - 1])
  return { calls: sorted.length, totalMs: Math.round(sorted.reduce((a, b) => a + b, 0)),
    p50Ms: percentile(.5), p95Ms: percentile(.95) }
}

function breakdown(pairs, methods) {
  const groups = {}
  for (const group of new Set(pairs.map(row => row.group))) {
    const subset = pairs.filter(row => row.group === group)
    groups[group] = [subset.length, ...methods.map(mode => {
      const row = score(subset, mode)
      return row.supported ? row.hit3 : row.returned
    })]
  }
  return { columns: ['cases', ...methods], hitsOrUnsupportedReturns: groups }
}

function isolated(action) {
  const dir = mkdtempSync(resolve('p1-semantic-flow-'))
  try {
    const cwd = join(dir, 'repo')
    mkdirSync(cwd)
    const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: dir, USERPROFILE: dir,
      TEMP: dir, TMP: dir, MOONSHOT_MEMORY_HOME: join(dir, 'memory') }
    const resources = join(process.env.MOONSHOT_RELAY_HOME || join(homedir(), '.moonshot-relay'),
      'research', 'moonmem-stage1a2-20261216')
    function invoke(entry, args, data) {
      const start = performance.now()
      const child = spawnSync(process.execPath, [entry, ...args], { cwd, env, windowsHide: true,
        input: JSON.stringify(data), encoding: 'utf8', timeout: 145000 })
      const ms = performance.now() - start
      ensure(!child.error && !child.signal, 'process_failed')
      let body
      try { body = JSON.parse(child.stdout) } catch { throw Error('invalid_response') }
      if (child.status !== 0) {
        const reason = entry === research ? body.reason : body.code
        throw Error(/^[a-z_]{1,50}$/i.test(reason ?? '') ? reason : 'cli_failed')
      }
      return { body, ms }
    }
    const cli = (args, data) => invoke(product, args, data).body
    const ids = new Map()
    const names = new Map()
    const task_id = 'replay'
    const write = size => writeFileSync(join(cwd, 'batch.txt'), String(size))
    cli(['bind', '--root', '.'])
    write(17)
    function check(value) {
      const row = cli(['check', '--task', task_id, '--watch', 'batch.txt', '--label', 'batch fixture',
        '--', process.execPath, '-e',
        "process.exit(require('node:fs').readFileSync('batch.txt','utf8') === '" + value + "' ? 0 : 1)"])
      ensure(row.observed === 'passed' && row.comparison === 'matched', 'check_failed')
      return row.evidence_id
    }
    function publish(key, evidence, target) {
      const { proposal_id } = cli(['propose'], { request_id: key, task_id, claim: claims[key],
        kind: target ? 'correction' : 'decision', basis: key === 'observed' ? 'observed' : 'user_statement',
        evidence_ids: evidence ? [evidence] : [], ...(target && { target_id: ids.get(target) }) })
      if (key === 'draft') return
      const { digest, missing } = cli(['review', proposal_id])
      ensure(!missing.length, 'review_incomplete')
      const { wiki_id } = cli(['approve', proposal_id, '--digest', digest])
      ensure(wiki_id && !names.has(wiki_id), 'approval_failed')
      ids.set(key, wiki_id)
      names.set(wiki_id, key)
    }
    function baseline(query, empty = false) {
      const data = { query, task_id: empty ? 'unused' : task_id }
      const { body, ms } = invoke(product, ['recall', '--current'], { ...data, limit: 6 })
      ensure(body.coverage === 'both_searched' && body.selection === 'applied', 'partial_baseline')
      return { data, ms, lexical: body.wiki.slice(0, 3).map(r => names.get(r.id)), withheld: body.withheld }
    }
    function compare(page, allowed) {
      const { body, ms } = invoke(research, ['--resources', resources], page.data)
      ensure(body.answer === 'not_assessed' && body.scope.candidates === allowed.length
        && body.status === (allowed.length ? 'candidates' : 'no_candidates'), 'scope_mismatch')
      const rankings = {}
      for (const mode of modes) {
        const rows = body.rankings[mode]
        ensure(rows.length <= 3 && rows.every((r, i) => r.rank === i + 1 && allowed.includes(names.get(r.id))
          && r.comparison === (['observed', 'correction'].includes(names.get(r.id)) ? 'matched' : 'not_applicable')),
        'unauthorized_result')
        rankings[mode] = rows.map(row => names.get(row.id))
        ensure(new Set(rankings[mode]).size === rows.length, 'duplicate_result')
      }
      ensure(['semantic', 'fused'].every(m => rankings[m].length === Math.min(3, allowed.length)), 'missing_ranks')
      ensure(JSON.stringify(page.lexical) === JSON.stringify(rankings.lexical), 'lexical_mismatch')
      return { rankings, ms, texts: 1 + allowed.length }
    }
    return action({ cli, write, check, publish, ids, baseline, compare })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function verifyFlow() {
  verifyCorpus()
  return isolated(({ cli, write, check, publish, ids, baseline, compare }) => {
    publish('draft')
    publish('old')
    publish('observed', check(17))
    const first = compare(baseline('LEGACY_MINT'), ['old', 'observed'])
    ensure(first.rankings.lexical[0] === 'old', 'initial_missing')
    write(23)
    publish('correction', check(23), 'old')
    const page = baseline('PROBE_QUARTZ')
    ensure(page.withheld.some(r => r.id === ids.get('observed')), 'changed_not_withheld')
    const after = compare(page, ['correction'])
    ensure(!after.rankings.lexical.length && after.rankings.semantic[0] === 'correction', 'replacement_failed')
    const detail = cli(['read'], { ids: [ids.get('correction')] })
    ensure(detail.records[0].excerpt === claims.correction, 'detail_mismatch')
    return true
  })
}

export function verify() {
  verifyCorpus()
  return isolated(({ write, check, publish, ids, baseline, compare }) => {
    publish('draft')
    const evidence = check(17)
    for (const key of initial) publish(key, key === 'observed' ? evidence : undefined)
    const prior = baseline('LEGACY_MINT')
    ensure(prior.lexical[0] === 'old', 'initial_missing')
    write(23)
    publish('correction', check(23), 'old')
    const pages = cases.map(([group, query]) => baseline(query, group === 'empty'))
    ensure(pages[cases.findIndex(([g]) => g === 'changed')].withheld.some(r => r.id === ids.get('observed')),
      'changed_not_withheld')
    const baselineRows = pages.map((p, i) => ({ group: cases[i][0], expected: cases[i][2],
      rankings: { lexical: p.lexical } }))
    const lexicalCost = timings(pages.map(p => p.ms))
    console.log(JSON.stringify({ stage: 'baseline', digest, lexical: score(baselineRows, 'lexical'), lexicalCost,
      ...breakdown(baselineRows, ['lexical']) }))
    const results = pages.map((page, i) => compare(page, cases[i][0] === 'empty' ? [] : active))
    const pairs = results.map(({ rankings }, i) => ({ rankings, group: cases[i][0], expected: cases[i][2] }))
    const scores = Object.fromEntries(modes.map(m => [m, score(pairs, m)]))
    const costs = { lexicalCost, combinedCost: timings(results.map(r => r.ms)),
      encodedTexts: results.reduce((sum, r) => sum + r.texts, 0), modelLoads: results.length }
    console.log(JSON.stringify({ stage: 'verified', digest, scores, costs, ...breakdown(pairs, modes) }))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    ensure(process.argv.length === 3 && process.argv[2] === '--verify', 'expected_verify')
    verify()
  } catch (error) {
    console.error(JSON.stringify({ stage: 'failed', reason: /^[a-z_]{1,50}$/i.test(error.message)
      ? error.message : 'verification_failed' }))
    process.exitCode = 1
  }
}
