import { missingExtraction } from '../store/extraction-source.js'
import { hash, requireThat, sessionKey, validator, type Check, type RecordV1, type Wiki } from '../domain/records.js'
import { ruleConflicts, supersededCopies } from './standing-rules.js'
import { projectCurrent } from './current.js'
import { expansion, supplement } from './korean.js'
import { scopedSearch } from './scoped-search.js'
import { compare } from '../domain/check.js'
import type { RecallView } from '../store/recall-index.js'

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

function inspector(p: RecallView, environment?:string, comparisons = new Map<string,ReturnType<typeof compare>>()) {
  function checked(record: Extract<RecordV1,{kind:'evidence'}>) {
    const prior = comparisons.get(record.id)
    if (prior) return prior
    const result = compare(record,p.binding.root,environment)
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
    missing:Set<string>, conflicts:Set<string>, scope?:CheckScope) {
  const title = input.query.normalize()
  if (!title.trim()) return []
  const terms = mode === 'literal' ? mode :
    title.split(/\s+/).filter(Boolean).map(s => '"' + s.replaceAll('"','""') + '"*')
  const limit = input.limit ?? 3
  const lexical = scopedSearch(p.db,kind,input,title,terms)
  if (kind==='evidence' && !scope && mode==='lexical' && !lexical.length) {
    // Do not turn a missing subject (e.g. "payment failure") into unrelated failures.
    const outcome = /^(failures?|success(?:es)?)(?:\s+reasons?)?[?.!]?$/i.exec(title.trim())
    if (outcome) {
      const status = /^f/i.test(outcome[1]!) ? 'failed' : 'passed'
      const matches:Check[] = []
      for (const row of scopedSearch(p.db,kind,input,status,['"'+status+'"'])) {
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

  const expanded = scopedSearch(p.db,kind,input,extra.title,extra.terms)
  const ids = (rows:typeof lexical) => rows.slice(0,6).map(row => row.id)
  const {supplemented} = supplement(ids(lexical),ids(expanded),limit)
  return supplemented.map(id => p.lookup(id)!.record)
}

// Keep lexical hits intact. A later observation is not a claim that the
// original command was repeated, or that its failure was resolved.
function laterSameLabel(p:RecallView, failed:Check) {
  const rows = p.db.prepare(`SELECT d.id,d.recorded_at FROM docs d
    WHERE d.task_id=? AND d.check_label_hash=? AND d.recorded_at>?
    ORDER BY d.recorded_at DESC LIMIT 2`)
    .all(failed.task_id,hash(failed.label.normalize()),failed.recorded_at)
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
    comparisons?:Map<string,ReturnType<typeof compare>>) {
  if (input.task_id || input.run_id || input.include_superseded || result.conflicts.length) return
  result.conflicts = ruleConflicts(p,result.wiki).slice(0,12)
  const copies = supersededCopies(p,result.wiki)
  if (!copies.size) return
  const inspect = (r:Wiki) => inspector(p,environment,comparisons)(r,new Set(),new Set())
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
  const result = runRecall(p,input,environment)
  const sourceConflict = result.conflicts.length>0
  currentRules(p,input,result,environment)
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
  const result = runRecall(p,input,environment,comparisons,mode,scope)
  // Exact strings and path-scoped checks report what matched, so only plain searches follow corrections.
  if (rules) currentRules(p,input,result,environment,comparisons)
  return {input,result,comparisons,page:projectCurrent(p,result,comparisons)}
}

// Internal research caller supplies a verified wiki scope. Share the search,
// comparisons and current projection without treating lexical hits as coverage
// of the entire scope or widening the product's result page.
export function inspectCurrentScope(p: RecallView, data: unknown, scope: Extract<RecordV1,{kind:'wiki'}>[]) {
  const {input,result,comparisons,page:lexical} = currentPage(p,data)
  requireThat(!input.run_id)
  const inspect = inspector(p,undefined,comparisons)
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

function runRecall(p: RecallView, input: Query, environment?:string, comparisons?:Map<string,ReturnType<typeof compare>>,
    mode:SearchMode='lexical', scope?:CheckScope) {
  p.checkSearch?.()
  const inspect = inspector(p,environment,comparisons)
  const missing = new Set<string>()
  const conflicts = new Set<string>()
  function layer(kind:'wiki'|'evidence') {
    try {
      return search(p,input,kind,mode,missing,conflicts,scope).map(r => inspect(r,missing,conflicts))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_SQLITE_ERROR') throw error
      return undefined
    }
  }
  const wiki = layer('wiki')
  const evidence = layer('evidence')
  const coverage = wiki ? evidence ? 'both_searched' : 'wiki_only' : evidence ? 'evidence_only' : 'unavailable'
  return {wiki:wiki ?? [],evidence:evidence ?? [],coverage,conflicts:[...conflicts].slice(0,12),
    missing_source_ids:[...missing].slice(0,12)}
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
