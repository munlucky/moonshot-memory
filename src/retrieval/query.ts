import { DatabaseSync } from 'node:sqlite'
import { missingExtraction } from '../store/extraction-source.js'
import { hash, requireThat, sessionKey, validator, type Check, type RecordV1, type Wiki } from '../domain/records.js'
import { ruleConflicts, supersededCopies } from './standing-rules.js'
import { projectCurrent } from './current.js'
import { expansion, supplement } from './korean.js'
import { scopedSearch, scopedSearchBoth } from './scoped-search.js'
import { compare } from '../domain/check.js'
import { cachedStmt, isIndexSealed } from '../store/index-seal.js'
import { WARM_FILES } from '../store/verify-files.js'
import type { BatchView, MarkRow, RecallView } from '../store/recall-index.js'

type SealedWikiHit = {
  id: string, task_id: string, recorded_at: string, review: string, summary: string,
  refs: Array<{ dst: string, expected_digest: string | null }>
}
type SealedEvidenceInfo = {
  id: string, task_id: string, recorded_at: string, digest: string,
  summary?: string, observed: 'passed' | 'failed', env_digest: string | null, watched_json: string,
  later?: { id: string, recorded_at: string, observed: 'passed' | 'failed' }
}
type PreparedSealedRecall = {
  key: string
  wikis: SealedWikiHit[]
  evidences: SealedEvidenceInfo[]
  evById: Map<string, SealedEvidenceInfo>
}

const precomputedPairs = new WeakMap<RecallView, { key: string, wiki: Array<{id:string}>, evidence: Array<{id:string}> }>()
const preparedSealedRecall = new WeakMap<RecallView, PreparedSealedRecall>()
function isViewSealed(p: RecallView): boolean {
  if (!(p.db instanceof DatabaseSync)) return false
  if (p.sealed !== undefined) return p.sealed && p.sealedDb === p.db
  return isIndexSealed(p.db)
}

type Query = {query:string, task_id?:string, run_id?:string, limit?:number, include_superseded?:boolean}
const query = validator<Query>('memory_recall')
const selection = validator<{ids:string[], window?:number}>('memory_read')

type CheckScope = (check:Check)=>boolean
type SearchMode = 'lexical'|'korean'|'literal'

function evidence(p:RecallView, ref:RecordV1['refs'][number], missing:Set<string>, conflicts:Set<string>) {
  const source = p.lookup(ref.dst)
  if (source?.record.kind !== 'evidence') {
    missing.add(ref.dst)
    return
  }
  if (ref.expected_digest && ref.expected_digest !== source.digest) {
    conflicts.add('근거 해시 불일치 ' + ref.dst)
    return
  }
  return source.record
}

function inspector(p: RecallView, environment?:string, comparisons = new Map<string,ReturnType<typeof compare>>(), observations = p.observed ?? new Map<string,string>()) {
  function checked(record: Extract<RecordV1,{kind:'evidence'}>) {
    const prior = comparisons.get(record.id)
    if (prior) return prior
    const result = compare(record,p.binding.root,environment,observations)
    comparisons.set(record.id,result)
    return result
  }
  return function inspect(r: RecordV1, missing: Set<string>, conflicts: Set<string>) {
    if (r.kind==='wiki' || r.kind==='note') {
      const id=missingExtraction(p,r)
      if (id) missing.add(id)
    }
    const refs = r.refs.filter(ref => ref.relation === 'evidence')
    const base = {id:r.id,kind:r.kind,summary:r.summary,review:p.review(r),
      recorded_at:r.recorded_at,source_ids:refs.map(ref => ref.dst)}
    if (r.kind === 'evidence') {
      return {...base,observed:r.observed,...checked(r)}
    }
    const states = refs.map(ref => {
      const source = evidence(p,ref,missing,conflicts)
      return source ? checked(source).comparison : 'unknown'
    })
    if (r.kind !== 'wiki' || !refs.length)
      return {...base,comparison:'not_applicable',reason:'파일 비교 대상 아님'}
    if (states.includes('changed')) return {...base,comparison:'changed',reason:'근거의 감시 범위 변경'}
    if (states.includes('unknown')) return {...base,comparison:'unknown',reason:'근거 또는 비교 범위 확인 불가'}
    return {...base,comparison:'matched',reason:'근거의 감시 범위 일치'}
  }
}

function search(p: RecallView, input: Query, kind: 'wiki'|'evidence', mode:SearchMode,
    missing:Set<string>, conflicts:Set<string>, scope?:CheckScope, precomputed?: Array<{id:string}>) {
  const title = input.query.normalize()
  if (!title.trim()) return []
  const terms = mode === 'literal' ? mode :
    title.split(/\s+/).filter(Boolean).map(s => '"' + s.replaceAll('"','""') + '"*')
  const limit = input.limit ?? 3
  const lexical = precomputed ?? scopedSearch(p.db,kind,input,title,terms,isViewSealed(p))
  if (kind==='evidence' && !scope && mode==='lexical' && !lexical.length) {
    // Do not turn a missing subject (e.g. "payment failure") into unrelated failures.
    const outcome = /^(failures?|success(?:es)?)(?:\s+reasons?)?[?.!]?$/i.exec(title.trim())
    if (outcome) {
      const status = /^f/i.test(outcome[1]!) ? 'failed' : 'passed'
      const matches:Check[] = []
      for (const row of scopedSearch(p.db,kind,input,status,['"'+status+'"'],isViewSealed(p))) {
        // A matching title or topic alone does not establish an outcome.
        const r = p.lookup(row.id)?.record
        if (r?.kind!=='evidence' || r.source!=='check' || r.observed!==status) continue
        matches.push(r)
        if (matches.length===limit) break
      }
      return matches
    }
  }
  if (scope) {
    // Inspect the original page even when irrelevant. Beyond it, validate
    // every direct link but reserve file comparisons for qualifying hits.
    const records:RecordV1[] = []
    let matches = 0
    for (const [index,hit] of lexical.entries()) {
      const r = p.lookup(hit.id)?.record
      if (!r || r.id!==hit.id || r.kind!==kind || r.project_id!==p.binding.project_id ||
          (input.task_id && r.task_id!==input.task_id)) {
        missing.add(hit.id)
        continue
      }
      let eligible = r.kind==='evidence' && r.source==='check' && scope(r)
      if (r.kind==='wiki') {
        for (const ref of r.refs) {
          if (ref.relation!=='evidence') continue
          const source = evidence(p,ref,missing,conflicts)
          if (!source) continue
          if (source.id!==ref.dst || source.project_id!==r.project_id || !ref.expected_digest)
            missing.add(ref.dst)
          else if (source.source==='check' && scope(source)) eligible = true
        }
      }
      if (index<limit || eligible) records.push(r)
      if (eligible && ++matches===limit) break
    }
    return records
  }
  const extra = mode === 'korean' && kind === 'wiki' && (limit > 3 || lexical.length < limit) && expansion(title)
  if (!extra) return lexical.slice(0,limit).map(row => p.lookup(row.id)!.record)

  const expanded = scopedSearch(p.db,kind,input,extra.title,extra.terms,isViewSealed(p))
  const ids = (rows:typeof lexical) => rows.slice(0,6).map(row => row.id)
  const {supplemented} = supplement(ids(lexical),ids(expanded),limit)
  return supplemented.map(id => p.lookup(id)!.record)
}

// Keep lexical hits intact. A later observation is not a claim that the
// original command was repeated, or that its failure was resolved.
function laterSameLabel(p:RecallView, failed:Check) {
  const sql = `SELECT d.id,d.recorded_at FROM docs d
    WHERE d.task_id=? AND d.check_label_hash=? AND d.recorded_at>?
    ORDER BY d.recorded_at DESC LIMIT 2`
  const stmt = p.db instanceof DatabaseSync ? cachedStmt(p.db, sql) : (p.db as DatabaseSync).prepare(sql)
  const rows = stmt.all(failed.task_id,hash(failed.label.normalize()),failed.recorded_at)
  const [latest,other] = rows
  if (!latest || latest.recorded_at===other?.recorded_at) return
  const next = p.lookup(String(latest.id))?.record
  if (next?.kind!=='evidence' || next.source!=='check' || next.id!==latest.id ||
      next.project_id!==p.binding.project_id || next.task_id!==failed.task_id ||
      next.recorded_at!==latest.recorded_at || next.label.normalize()!==failed.label.normalize()) return
  return {id:next.id,recorded_at:next.recorded_at,observed:next.observed}
}

const HANGUL = /[ㄱ-ㆎ가-힣]/
const LATIN = /[A-Za-z]/
const RETRY = {
  ko: 'No hits. Most records here are in Korean; search once more with the same meaning in Korean before reporting none.',
  en: '결과가 없습니다. 이 프로젝트 기록은 대부분 영어입니다. 같은 뜻의 영어로 한 번 더 검색한 뒤 없다고 답하세요.'
} as const

// Lexical search cannot cross scripts. When nothing matched and the query is written
// only in the other script from most recent visible records, say so once. Only the
// language share of the same scope is used; no record content or ranking changes.
function languageHint(p: RecallView, input: Query) {
  const ko = HANGUL.test(input.query), latin = LATIN.test(input.query)
  if (ko === latin) return
  const sealed = isViewSealed(p)
  if (sealed) {
    const sql = input.task_id
      ? `SELECT count(*) AS total, COALESCE(SUM(m.has_ko), 0) AS ko
         FROM (SELECT rid FROM docs WHERE (kind='evidence' OR (kind='wiki' AND review='approved')) AND task_id=?
               ORDER BY recorded_at DESC, id DESC LIMIT 200) v
         JOIN record_meta m ON m.rid=v.rid`
      : `SELECT count(*) AS total, COALESCE(SUM(m.has_ko), 0) AS ko
         FROM (SELECT rid FROM docs WHERE kind='evidence' OR (kind='wiki' AND review='approved')
               ORDER BY recorded_at DESC, id DESC LIMIT 200) v
         JOIN record_meta m ON m.rid=v.rid`
    const row = (input.task_id ? cachedStmt(p.db, sql).get(input.task_id) : cachedStmt(p.db, sql).get()) as { total?: number, ko?: number } | undefined
    const total = Number(row?.total ?? 0)
    if (!total) return
    const korean = Number(row?.ko ?? 0)
    if (korean * 2 === total) return
    const records = korean * 2 > total ? 'ko' : 'en'
    if ((records === 'ko') === ko) return
    return {reason:'query_language' as const, records_language:records, message:RETRY[records]}
  }
  // Check bodies carry Korean status words in every project, so checks count by label only.
  const rows = p.db.prepare(`SELECT CASE d.kind WHEN 'wiki' THEN s.title||' '||s.body ELSE s.title END AS text FROM docs d JOIN search s ON s.rowid=d.rid
    WHERE (d.kind='evidence' OR (d.kind='wiki' AND d.review='approved'))${input.task_id ? ' AND d.task_id=?' : ''}
    ORDER BY d.recorded_at DESC, d.id DESC LIMIT 200`).all(...(input.task_id ? [input.task_id] : []))
  if (!rows.length) return
  const korean = rows.filter(r => HANGUL.test(String(r.text))).length
  if (korean * 2 === rows.length) return
  const records = korean * 2 > rows.length ? 'ko' : 'en'
  if ((records === 'ko') === ko) return
  return {reason:'query_language' as const, records_language:records, message:RETRY[records]}
}

// A default page shows the current rule in place of a corrected copy and names every
// replacement. Explicit task, run and history scopes keep what was recorded there.
function currentRules(p: RecallView, input: Query, result: ReturnType<typeof runRecall>, environment?:string,
    comparisons?:Map<string,ReturnType<typeof compare>>, observations?:Map<string,string>) {
  if (input.task_id || input.run_id || input.include_superseded || result.conflicts.length) return
  result.conflicts = ruleConflicts(p,result.wiki).slice(0,12)
  const copies = supersededCopies(p,result.wiki)
  if (!copies.size) return
  const inspect = (r:Wiki) => inspector(p,environment,comparisons,observations)(r,new Set(),new Set())
  const original = new Set(result.wiki.map(hit=>hit.id))
  const inserted = new Set<string>()
  result.wiki = result.wiki.flatMap(hit => {
    const now = copies.get(hit.id)
    // When the current rule is on the page too, ruleConflicts already names both.
    if (!now || original.has(now.id)) return [hit]
    result.conflicts.push(hit.id+' 문안은 정정되어 현재 규칙 '+now.id+'(으)로 바꿔 보여 줍니다.')
    if (inserted.has(now.id)) return []
    inserted.add(now.id)
    return [inspect(now)]
  })
  result.conflicts = result.conflicts.slice(0,12)
}

export function recall(p: RecallView, data: unknown, environment?:string, history=true) {
  const input = query(data)
  const prepared = preparedSealedRecall.get(p)
  if (prepared) {
    const title = input.query.normalize()
    const limit = input.limit ?? 3
    const key = JSON.stringify([title, 'lexical', input.task_id ?? '', input.run_id ?? '', !!input.include_superseded, limit])
    if (prepared.key === key) {
      preparedSealedRecall.delete(p)
      precomputedPairs.delete(p)
      const comparisons = new Map<string, ReturnType<typeof compare>>()
      const observations = p.observed ?? new Map<string, string>()
      const checkedEv = (ev: SealedEvidenceInfo) => {
        const prior = comparisons.get(ev.id)
        if (prior) return prior
        const res = ev.watched_json === '[]' && !ev.env_digest
          ? { comparison: 'unknown' as const, reason: '비교 범위 또는 읽기 결과 불충분' }
          : compare({
              source: 'check',
              environment_digest: ev.env_digest ?? undefined,
              watched: ev.watched_json === '[]' ? [] : JSON.parse(ev.watched_json)
            } as Check, p.binding.root, environment, observations)
        comparisons.set(ev.id, res)
        return res
      }
      const wiki = prepared.wikis.map(w => {
        const source_ids = w.refs.map(r => r.dst)
        let comparison: 'not_applicable' | 'changed' | 'unknown' | 'matched' = 'not_applicable'
        let reason = '파일 비교 대상 아님'
        if (source_ids.length) {
          let hasChanged = false
          let hasUnknown = false
          for (const ref of w.refs) {
            const ev = prepared.evById.get(ref.dst)!
            const state = checkedEv(ev).comparison
            if (state === 'changed') hasChanged = true
            else if (state === 'unknown') hasUnknown = true
          }
          if (hasChanged) { comparison = 'changed'; reason = '근거의 감시 범위 변경' }
          else if (hasUnknown) { comparison = 'unknown'; reason = '근거 또는 비교 범위 확인 불가' }
          else { comparison = 'matched'; reason = '근거의 감시 범위 일치' }
        }
        let linked_checks: Array<{ id: string, recorded_at: string, observed: 'passed' | 'failed' }> | undefined
        if (history && !input.run_id && !prepared.evidences.length && w.review === 'approved' && w.refs.length) {
          const lc: Array<{ id: string, recorded_at: string, observed: 'passed' | 'failed' }> = []
          for (const ref of w.refs) {
            if (!ref.expected_digest) continue
            const ev = prepared.evById.get(ref.dst)
            if (!ev || ev.digest !== ref.expected_digest || ev.task_id !== w.task_id) continue
            lc.push({ id: ev.id, recorded_at: ev.recorded_at, observed: ev.observed })
            if (lc.length === 4) break
          }
          if (lc.length) linked_checks = lc
        }
        return {
          id: w.id, kind: 'wiki' as const, summary: w.summary, review: w.review,
          recorded_at: w.recorded_at, source_ids, comparison, reason,
          ...(linked_checks ? { linked_checks } : {})
        }
      })
      const evidence = prepared.evidences.map(ev => ({
        id: ev.id, kind: 'evidence' as const, summary: ev.summary!, review: 'not_applicable',
        recorded_at: ev.recorded_at, source_ids: [] as string[], observed: ev.observed,
        ...checkedEv(ev),
        ...(history && !input.run_id && ev.later ? { later_same_label: ev.later } : {})
      }))
      const baseRes = { wiki, evidence, coverage: 'both_searched' as const, conflicts: [] as string[], missing_source_ids: [] as string[] }
      if (!history || input.run_id) return baseRes
      const retry_hint = !wiki.length && !evidence.length ? languageHint(p, input) : undefined
      return retry_hint ? { ...baseRes, retry_hint } : baseRes
    }
  }
  const comparisons = new Map<string,ReturnType<typeof compare>>()
  const observations = new Map<string,string>()
  const result = runRecall(p,input,environment,comparisons,'lexical',undefined,observations)
  const sourceConflict = result.conflicts.length>0
  currentRules(p,input,result,environment,comparisons,observations)
  if (!history || input.run_id) return result
  if (result.coverage==='both_searched' && !result.evidence.length && result.wiki.length &&
      !sourceConflict && !result.missing_source_ids.length) {
    const wiki = result.wiki.map(hit => {
      if (hit.review!=='approved' || !hit.source_ids.length) return hit
      const w = p.lookup(hit.id)?.record
      if (w?.kind!=='wiki' || w.id!==hit.id || w.project_id!==p.binding.project_id ||
          (input.task_id && w.task_id!==input.task_id)) return hit
      const linked_checks = []
      for (const ref of w.refs) {
        if (ref.relation!=='evidence' || !ref.expected_digest) continue
        const source = p.lookup(ref.dst)
        const r = source?.record
        if (r?.kind!=='evidence' || r.source!=='check' || r.id!==ref.dst || source?.digest!==ref.expected_digest ||
            r.project_id!==w.project_id || r.task_id!==w.task_id) continue
        linked_checks.push({id:r.id, recorded_at:r.recorded_at, observed:r.observed})
        if (linked_checks.length===4) break
      }
      return linked_checks.length ? {...hit,linked_checks} : hit
    })
    return {...result,wiki}
  }
  const evidence = result.evidence.map(hit=>{
    if (!('observed' in hit) || hit.observed!=='failed') return hit
    const record = p.lookup(hit.id)?.record
    if (record?.kind!=='evidence' || record.source!=='check') return hit
    const later_same_label = laterSameLabel(p,record)
    return later_same_label ? {...hit,later_same_label} : hit
  })
  const retry_hint = !result.wiki.length && !evidence.length && result.coverage==='both_searched'
    ? languageHint(p,input) : undefined
  return retry_hint ? {...result,evidence,retry_hint} : {...result,evidence}
}

export function recallCurrent(p: RecallView, data: unknown, environment?:string, mode:SearchMode|boolean='lexical') {
  const selected = typeof mode === 'boolean' ? (mode ? 'korean' : 'lexical') : mode
  return currentPage(p,data,environment,selected,undefined,selected!=='literal').page
}

export function recallScopedChecks(p:RecallView, data:unknown, scope:CheckScope, environment?:string) {
  return currentPage(p,data,environment,'lexical',scope).page
}

function currentPage(p: RecallView, data: unknown, environment?:string, mode:SearchMode='lexical', scope?:CheckScope, rules=false) {
  const input = query(data)
  requireThat(!input.include_superseded)
  const comparisons = new Map<string,ReturnType<typeof compare>>()
  const observations = new Map<string,string>()
  const result = runRecall(p,input,environment,comparisons,mode,scope,observations)
  // Exact strings and path-scoped checks report what matched, so only plain searches follow corrections.
  if (rules) currentRules(p,input,result,environment,comparisons,observations)
  return {input,result,comparisons,observations,page:projectCurrent(p,result,comparisons)}
}

// Internal research caller supplies a verified wiki scope. Share the search,
// comparisons and current projection without treating lexical hits as coverage
// of the entire scope or widening the product's result page.
export function inspectCurrentScope(p: RecallView, data: unknown, scope: Extract<RecordV1,{kind:'wiki'}>[]) {
  const {input,result,comparisons,observations,page:lexical} = currentPage(p,data)
  requireThat(!input.run_id)
  const inspect = inspector(p,undefined,comparisons,observations)
  const missing = new Set(result.missing_source_ids)
  const conflicts = new Set(result.conflicts)
  const wiki = scope.map(record=>{
    requireThat(record.project_id===p.binding.project_id && p.review(record)==='approved' &&
      (!input.task_id || record.task_id===input.task_id))
    return inspect(record,missing,conflicts)
  })
  const current = projectCurrent(p,{...result,wiki,missing_source_ids:[...missing],conflicts:[...conflicts]},comparisons)
  return {lexical,current,comparisons}
}

function planRecall(p: RecallView, input: Query, mode: SearchMode, allowSealed: boolean) {
  p.checkSearch?.()
  const sealed = isViewSealed(p)
  if (!sealed || mode === 'literal') return
  const title = input.query.normalize()
  if (!title.trim()) return
  const terms = title.split(/\s+/).filter(Boolean).map(s => '"' + s.replaceAll('"','""') + '"*')
  const limit = input.limit ?? 3
  const topK = mode === 'lexical' ? limit : Math.max(limit, 6)
  let pair: { wiki: Array<{id:string}>, evidence: Array<{id:string}> }
  try {
    pair = scopedSearchBoth(p.db, input, title, terms, topK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR') return
    throw error
  }
  const key = JSON.stringify([title, mode, input.task_id ?? '', input.run_id ?? '', !!input.include_superseded, limit])
  precomputedPairs.set(p, { key, ...pair })
  const wikiIds = pair.wiki.slice(0, limit).map(r => r.id)
  const evIds = pair.evidence.slice(0, limit).map(r => r.id)

  const bundle = allowSealed && mode === 'lexical' &&
      (evIds.length > 0 || !/^(failures?|success(?:es)?)(?:\s+reasons?)?[?.!]?$/i.test(title.trim()))
    ? tryBuildSealedRecall(p, input, key, wikiIds, evIds) : undefined
  return {wikiIds, evIds, bundle}
}

export async function prepareRecall(p: BatchView, data: unknown, mode: SearchMode = 'lexical', allowSealed = true) {
  let input: Query
  try { input = query(data) } catch { return }
  const plan = planRecall(p, input, mode, allowSealed && !!p.verifyMarkRows)
  if (!plan) return
  const {wikiIds, evIds, bundle} = plan
  if (bundle) {
    // Records and watched files are independent, so check both kinds at once.
    const watched = [...bundle.prepared.evById.values()].flatMap(ev => ev.watched_json === '[]' ? []
      : (JSON.parse(ev.watched_json) as Check['watched']).map(w => w.path))
    const [verified] = await Promise.all([p.verifyMarkRows!(bundle.markRows), p.observe?.(watched)])
    if (verified) {
      preparedSealedRecall.set(p, bundle.prepared)
      return
    }
  }

  const toPrefetch = new Set<string>([...wikiIds, ...evIds])
  if (wikiIds.length) {
    const ph = wikiIds.map(() => '?').join(',')
    for (const row of p.db.prepare(`SELECT dst FROM refs WHERE src IN (${ph}) AND relation='evidence'`).all(...wikiIds) as Array<{ dst: string }>) {
      toPrefetch.add(row.dst)
    }
  }
  if (evIds.length) {
    const ph = evIds.map(() => '?').join(',')
    const failedRows = p.db.prepare(`SELECT d.task_id, d.check_label_hash, d.recorded_at
      FROM docs d JOIN evidence_meta e ON e.id=d.id
      WHERE d.id IN (${ph}) AND e.source='check' AND e.observed='failed' AND d.check_label_hash IS NOT NULL`).all(...evIds) as
      Array<{ task_id: string, check_label_hash: string, recorded_at: string }>
    const laterStmt = cachedStmt(p.db, `SELECT d.id, d.recorded_at FROM docs d
      WHERE d.task_id=? AND d.check_label_hash=? AND d.recorded_at>?
      ORDER BY d.recorded_at DESC LIMIT 2`)
    for (const f of failedRows) {
      const [latest, other] = laterStmt.all(f.task_id, f.check_label_hash, f.recorded_at)
      if (latest && latest.recorded_at !== other?.recorded_at) toPrefetch.add(String(latest.id))
    }
  }
  // A single command has no thread pool yet, and starting it for a few files takes longer than reading them.
  if (toPrefetch.size < (allowSealed ? 1 : WARM_FILES)) return
  await p.prefetch([...toPrefetch])
  // The answer compares the files of these checks. Look at them together too.
  const watched = [...toPrefetch].flatMap(id => {
    const record = p.lookup(id)?.record
    return record?.kind === 'evidence' && record.source === 'check' ? record.watched.map(w => w.path) : []
  })
  if (watched.length) await p.observe?.(watched)
}

function tryBuildSealedRecall(
  p: RecallView,
  input: Query,
  key: string,
  wikiIds: string[],
  evIds: string[]
): { prepared: PreparedSealedRecall, markRows: MarkRow[] } | undefined {
  const markMap = new Map<string, MarkRow>()
  const evById = new Map<string, SealedEvidenceInfo>()
  const wikis: SealedWikiHit[] = []
  const evidences: SealedEvidenceInfo[] = []
  const checkRules = !input.task_id && !input.run_id && !input.include_superseded

  if (wikiIds.length) {
    const ph = wikiIds.map(() => '?').join(',')
    const wRows = p.db.prepare(`SELECT d.id, d.task_id, d.session_id, d.recorded_at, d.review, d.relative_path, d.digest,
        m.summary, w.type, w.claim_hash, f.mark
      FROM docs d
      JOIN record_meta m ON m.rid=d.rid
      JOIN wiki_claims w ON w.id=d.id
      LEFT JOIN file_marks f ON f.id=d.id
      WHERE d.id IN (${ph})`).all(...wikiIds) as Array<{
        id: string, task_id: string, session_id: string | null, recorded_at: string, review: string,
        relative_path: string, digest: string, summary: string, type: string, claim_hash: string, mark: string | null
      }>
    if (wRows.length !== wikiIds.length) return undefined
    const byId = new Map(wRows.map(r => [r.id, r]))
    const ruleHashes: string[] = []
    for (const id of wikiIds) {
      const r = byId.get(id)
      if (!r || r.mark === null || r.session_id !== null) return undefined
      if (checkRules && r.type === 'correction') return undefined
      if (checkRules && r.type !== 'lesson' && r.review === 'approved') ruleHashes.push(r.claim_hash)
      markMap.set(r.id, { id: r.id, relative_path: r.relative_path, mark: r.mark, digest: r.digest })
    }
    if (ruleHashes.length) {
      const uniq = [...new Set(ruleHashes)]
      const hph = uniq.map(() => '?').join(',')
      const supMatch = p.db.prepare(`SELECT 1 FROM wiki_claims w JOIN docs d ON d.id=w.id
        WHERE w.claim_hash IN (${hph}) AND d.review='superseded' LIMIT 1`).get(...uniq)
      if (supMatch) return undefined
    }
    const refRows = p.db.prepare(`SELECT r.src, r.dst, r.expected_digest,
        d.id AS dst_id, d.kind AS dst_kind, d.task_id AS dst_task_id, d.recorded_at AS dst_recorded_at,
        d.digest AS dst_digest, d.relative_path AS dst_path,
        e.source, e.observed, e.env_digest, e.watched_json, f.mark
      FROM refs r
      LEFT JOIN docs d ON d.id=r.dst
      LEFT JOIN evidence_meta e ON e.id=r.dst
      LEFT JOIN file_marks f ON f.id=r.dst
      WHERE r.src IN (${ph}) AND r.relation='evidence'
      ORDER BY r.rowid`).all(...wikiIds) as Array<{
        src: string, dst: string, expected_digest: string | null,
        dst_id: string | null, dst_kind: string | null, dst_task_id: string | null, dst_recorded_at: string | null,
        dst_digest: string | null, dst_path: string | null,
        source: string | null, observed: string | null, env_digest: string | null, watched_json: string | null, mark: string | null
      }>
    const refsBySrc = new Map<string, Array<{ dst: string, expected_digest: string | null }>>()
    for (const r of refRows) {
      if (!r.dst_id || r.dst_kind !== 'evidence' || r.source !== 'check' || r.mark === null ||
          (r.expected_digest && r.expected_digest !== r.dst_digest)) return undefined
      let list = refsBySrc.get(r.src)
      if (!list) { list = []; refsBySrc.set(r.src, list) }
      list.push({ dst: r.dst, expected_digest: r.expected_digest })
      if (!markMap.has(r.dst_id)) {
        markMap.set(r.dst_id, { id: r.dst_id, relative_path: r.dst_path!, mark: r.mark, digest: r.dst_digest! })
      }
      if (!evById.has(r.dst_id)) {
        evById.set(r.dst_id, {
          id: r.dst_id, task_id: r.dst_task_id!, recorded_at: r.dst_recorded_at!, digest: r.dst_digest!,
          observed: r.observed as 'passed' | 'failed', env_digest: r.env_digest, watched_json: r.watched_json!
        })
      }
    }
    for (const id of wikiIds) {
      const r = byId.get(id)!
      wikis.push({
        id: r.id, task_id: r.task_id, recorded_at: r.recorded_at, review: r.review,
        summary: r.summary, refs: refsBySrc.get(id) ?? []
      })
    }
  }

  if (evIds.length) {
    const ph = evIds.map(() => '?').join(',')
    const eRows = p.db.prepare(`SELECT d.id, d.task_id, d.recorded_at, d.digest, d.relative_path, d.check_label_hash,
        m.summary, e.source, e.observed, e.env_digest, e.watched_json, f.mark
      FROM docs d
      JOIN record_meta m ON m.rid=d.rid
      JOIN evidence_meta e ON e.id=d.id
      LEFT JOIN file_marks f ON f.id=d.id
      WHERE d.id IN (${ph})`).all(...evIds) as Array<{
        id: string, task_id: string, recorded_at: string, digest: string, relative_path: string,
        check_label_hash: string | null, summary: string, source: string, observed: string,
        env_digest: string | null, watched_json: string, mark: string | null
      }>
    if (eRows.length !== evIds.length) return undefined
    const byId = new Map(eRows.map(r => [r.id, r]))
    const laterStmt = cachedStmt(p.db, `SELECT d.id, d.recorded_at, d.relative_path, d.digest, e.source, e.observed, f.mark
      FROM docs d JOIN evidence_meta e ON e.id=d.id LEFT JOIN file_marks f ON f.id=d.id
      WHERE d.task_id=? AND d.check_label_hash=? AND d.recorded_at>?
      ORDER BY d.recorded_at DESC LIMIT 2`)
    for (const id of evIds) {
      const r = byId.get(id)
      if (!r || r.source !== 'check' || r.mark === null) return undefined
      if (!markMap.has(r.id)) {
        markMap.set(r.id, { id: r.id, relative_path: r.relative_path, mark: r.mark, digest: r.digest })
      }
      let later: SealedEvidenceInfo['later']
      if (!input.run_id && r.observed === 'failed' && r.check_label_hash !== null) {
        const rows = laterStmt.all(r.task_id, r.check_label_hash, r.recorded_at) as Array<{
          id: string, recorded_at: string, relative_path: string, digest: string,
          source: string, observed: string, mark: string | null
        }>
        const [latest, other] = rows
        if (latest && latest.recorded_at !== other?.recorded_at) {
          if (latest.source !== 'check' || latest.mark === null) return undefined
          if (!markMap.has(latest.id)) {
            markMap.set(latest.id, { id: latest.id, relative_path: latest.relative_path, mark: latest.mark, digest: latest.digest })
          }
          later = { id: latest.id, recorded_at: latest.recorded_at, observed: latest.observed as 'passed' | 'failed' }
        }
      }
      const info: SealedEvidenceInfo = {
        id: r.id, task_id: r.task_id, recorded_at: r.recorded_at, digest: r.digest,
        summary: r.summary, observed: r.observed as 'passed' | 'failed',
        env_digest: r.env_digest, watched_json: r.watched_json, later
      }
      evById.set(r.id, info)
      evidences.push(info)
    }
  }

  return { prepared: { key, wikis, evidences, evById }, markRows: [...markMap.values()] }
}

function runRecall(p: RecallView, input: Query, environment?:string, comparisons?:Map<string,ReturnType<typeof compare>>,
    mode:SearchMode='lexical', scope?:CheckScope, observations?:Map<string,string>) {
  p.checkSearch?.()
  const inspect = inspector(p,environment,comparisons,observations)
  const missing = new Set<string>()
  const conflicts = new Set<string>()
  const sealed = isViewSealed(p)
  let pair: { wiki: Array<{id:string}>, evidence: Array<{id:string}> } | undefined
  if (sealed && mode !== 'literal') {
    const title = input.query.normalize()
    const limit = input.limit ?? 3
    if (title.trim()) {
      const key = JSON.stringify([title, mode, input.task_id ?? '', input.run_id ?? '', !!input.include_superseded, limit])
      const cached = !scope ? precomputedPairs.get(p) : undefined
      if (cached && cached.key === key) {
        pair = cached
        precomputedPairs.delete(p)
      } else {
        const terms = title.split(/\s+/).filter(Boolean).map(s => '"' + s.replaceAll('"','""') + '"*')
        const topK = !scope && mode === 'lexical' ? limit : !scope && mode === 'korean' ? Math.max(limit, 6) : undefined
        try {
          pair = scopedSearchBoth(p.db, input, title, terms, topK)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ERR_SQLITE_ERROR') throw error
          pair = undefined
        }
      }
    }
  }
  function layer(kind:'wiki'|'evidence', precomputed?: Array<{id:string}>) {
    try {
      return search(p,input,kind,mode,missing,conflicts,scope,precomputed).map(r => inspect(r,missing,conflicts))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_SQLITE_ERROR') throw error
      return undefined
    }
  }
  const wiki = layer('wiki', pair?.wiki)
  const evidence = layer('evidence', pair?.evidence)
  const coverage = wiki ? evidence ? 'both_searched' : 'wiki_only' : evidence ? 'evidence_only' : 'unavailable'
  return {wiki:wiki ?? [],evidence:evidence ?? [],coverage,conflicts:[...conflicts].slice(0,12),
    missing_source_ids:[...missing].slice(0,12)}
}

// Fetch the records of one read, their evidence, and then the files those checks watched.
export async function prepareRead(p: BatchView, ids: string[]) {
  if (!ids.length) return
  const all = new Set(ids)
  try {
    const ph = ids.map(() => '?').join(',')
    for (const row of p.db.prepare(`SELECT dst FROM refs WHERE src IN (${ph}) AND relation='evidence'`).all(...ids) as Array<{ dst: string }>)
      all.add(row.dst)
  } catch { /* refs optional for prefetch; read() validates sources */ }
  await p.prefetch([...all])
  const watched: string[] = []
  for (const id of all) {
    const r = p.lookup(id)?.record
    if (r?.kind === 'evidence' && r.source === 'check') for (const w of r.watched) watched.push(w.path)
  }
  await p.observe?.(watched)
}

export function read(p: RecallView, data: unknown, environment?:string) {
  const {ids,window=0} = selection(data)
  const requested: RecordV1[] = []
  const unavailable_ids: string[] = []
  for (const id of ids) {
    const r = p.lookup(id)?.record
    if (!r || r.kind === 'note' || r.kind === 'closure' || r.kind === 'relay_snapshot') unavailable_ids.push(id)
    else requested.push(r)
  }
  const selected = new Set(requested)
  for (const r of requested) {
    const session = sessionKey(r)
    if (!window || !session) continue
    if (r.kind==='wiki') continue
    const adjacent = (before:boolean) => p.db.prepare(`SELECT id FROM docs
      WHERE session_id=? AND task_id=? AND kind IN ('evidence','handoff')
      AND (recorded_at,id) ${before?'<':'>'} (?,?)
      ORDER BY ${before?'recorded_at DESC,id DESC':'recorded_at,id'} LIMIT ?`)
      .all(session,r.task_id,r.recorded_at,r.id,window)
    for (const row of [...adjacent(true).reverse(),...adjacent(false)]) {
      const event = p.lookup(String(row.id))
      if (event) selected.add(event.record)
    }
  }
  const inspect = inspector(p,environment)
  const records = [...selected].slice(0,12).map(r => {
    const body = r.kind === 'wiki' ? r.body : r.kind === 'handoff'
      ? [r.progress,...r.failed_attempts,r.next_action,...(r.goal!==undefined ? ['Goal: '+r.goal] : []),...(r.plan ?? []).map((step,i)=>`${i+1}. ${step}`)].join('\n') : r.summary
    const chars = [...body]
    const origin = 'event' in r && r.event
      ? {...r.event,task_id:r.task_id,...(r.kind==='wiki' && {basis:r.basis})} : undefined
    return {...inspect(r,new Set(),new Set()),...(origin && {origin}),excerpt:chars.slice(0,1600).join(''),truncated:chars.length>1600}
  })
  return {records,unavailable_ids,truncated:selected.size > records.length || records.some(r => r.truncated)}
}
