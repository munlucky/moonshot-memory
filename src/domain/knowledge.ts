import { EXTRACT, missingExtraction } from '../store/extraction-source.js'
import { localKey, hostEventKey } from './session.js'
import { compare, statusComparator } from './check.js'
import { safeText } from './screen.js'
import { heads } from './handoffs.js'
import { episodeId, noteRequest, readLinks, type Part } from '../store/session-links.js'
import { load, state } from '../store/session-index.js'
import {
  addRejectedEntry, loadRejectedIds, normalizeSourceKeys, removeRejectedEntry
} from '../store/rejected.js'
import { Fault, metadata, type Context, base, inputDigest, requestId, requireThat, reviewDigest, validator,
  type Note, type Wiki } from './records.js'
import type { Entry, Project } from '../store/project.js'

const tool = 'memory_propose'
const validate = validator<Context & {
  request_id:string, task_id:string, kind:Note['category'], claim:string,
  basis:Note['basis'], evidence_ids:string[], target_id?:string
}>(tool)

export const normalizeClaim = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ')

const KOREAN_PARTICLES = /(?:으로부터|에서부터|으로서|으로써|으로는|에서는|에게는|까지는|부터는|으로|에서|에게|까지|부터|처럼|보다|하고|은|는|이|가|을|를|의|에|로|과|와|도|만)$/u
const CLAIM_STOPWORDS = new Set([
  '앞으로', '항상', '절대', '계속', '모든', '반드시', '기본적으로', '원칙적으로', '정책상', '기존', '현재',
  '결정', '결정한다', '결정합니다', '결정했다', '확정', '확정한다', '확정했다', '정책', '규칙', '원칙', '기준', '선호',
  '유지', '유지한다', '유지합니다', '유지했다', '고정', '고정한다', '사용', '사용한다', '사용합니다', '적용', '적용한다', '적용합니다',
  '허용', '허용한다', '금지', '금지한다', '차단', '차단한다', '제외', '제외한다', '폐기', '폐기한다', '중단', '중단한다',
  '변경', '변경한다', '변경합니다', '수정', '수정한다', '정정', '정정한다', '교체', '대체', '전환', '대신', '달리',
  '한다', '합니다', '했다', '했습니다', '해요', '하자', '않는다', '않습니다', '않고', '않음', '말고', '없이', '불가', '더', '이상',
  '있는', '없는', '하는', '되는', '대한', '위한', '통해', '따라', '경우', '때문', '이후', '이전', '작업', '진행',
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was', 'were', 'been', 'will', 'would', 'should', 'could',
  'must', 'always', 'never', 'not', 'only', 'just', 'now', 'going', 'forward', 'use', 'using', 'keep', 'allow', 'forbid',
  'disallow', 'disable', 'enable', 'avoid', 'stop', 'instead', 'rather', 'than', 'replace', 'switch', 'switched', 'change',
  'changed', 'update', 'updated', 'decision', 'policy', 'rule', 'standard', 'preference', 'default', 'apply', 'applied',
  // Function words carry no subject. Contractions split at the apostrophe ("I've" -> "ve").
  'an', 'of', 'to', 'in', 'on', 'at', 'by', 'as', 'or', 'if', 'so', 'but', 'into', 'onto', 'about', 'when', 'while', 'since',
  'because', 'then', 'there', 'here', 'which', 'who', 'what', 'where', 'how', 'these', 'those', 'is', 'am', 'be', 'being',
  'do', 'does', 'did', 'has', 'have', 'had', 'can', 'may', 'might', 'it', 'its', 'we', 'us', 'our', 'you', 'your', 'me', 'my',
  'he', 'she', 'his', 'her', 'they', 'them', 'their', 've', 're', 'll', 'don', 'doesn', 'didn', 'isn', 'aren', 'wasn', 'won'
])

const NEGATIVE_POLARITY_RE = /(?:금지|차단|제외|중단|폐기|제거|삭제|불가|않는다|않습니다|않고|않음|안\s*함|안함|말고|없이|더\s*이상|\b(?:never|forbid|forbidden|disallow|disallowed|disable|disabled|prohibit|prohibited|exclude|excluded|remove|removed|no\s+longer|do\s+not|don't|cannot|can't|must\s+not|without)\b)/i
const POSITIVE_POLARITY_RE = /(?:유지|허용|활성|사용|채택|포함|적용|필수|고정|계속|항상|\b(?:always|keep|allow|allowed|enable|enabled|require|required|adopt|adopted|preserve|preserved|use|must\s+use|enforce)\b)/i
const REVERSAL_CUE_RE = /(?:대신|달리|바꾼다|바꾸|변경|정정|교체|대체|전환|철회|번복|폐기|중단|\b(?:instead\s+of|rather\s+than|replace|replaced|replacing|switch\s+(?:from|to)|switched\s+(?:from|to)|override|overridden|supersede|superseded|contrary\s+to|reverse|reversed|revoke|revoked|correct|corrected)\b)/i

export function claimTokens(text: string): Set<string> {
  const normalized = normalizeClaim(text).toLowerCase()
  const raw = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? []
  const tokens = new Set<string>()
  for (const word of raw) {
    let token = word
    if (/^[\p{Script=Hangul}]{3,}$/u.test(token)) {
      const stripped = token.replace(KOREAN_PARTICLES, '')
      if (stripped.length >= 2) token = stripped
    }
    if (token.length < 2 || CLAIM_STOPWORDS.has(token) || CLAIM_STOPWORDS.has(word)) continue
    tokens.add(token)
  }
  return tokens
}

export type ClaimRelation = 'exact_duplicate' | 'conflicting' | 'similar'
export type ClaimComparison = {
  relation: ClaimRelation
  shared_terms: string[]
  score: number
}
export type ClaimConflict = {
  id: string
  kind: 'wiki' | 'note'
  review: string
  relation: ClaimRelation
  shared_terms: string[]
  diff: { before: string, after: string }
}

export function compareClaims(candidateClaim: string, existingSummary: string, sameTask = false): ClaimComparison | undefined {
  const a = normalizeClaim(candidateClaim)
  const b = normalizeClaim(existingSummary)
  if (!a || !b) return undefined
  if (a === b) return { relation: 'exact_duplicate', shared_terms: [...claimTokens(a)].sort(), score: 1 }

  const tokA = claimTokens(a)
  const tokB = claimTokens(b)
  if (!tokA.size || !tokB.size) return undefined
  const shared = [...tokA].filter(t => tokB.has(t)).sort()
  if (!shared.length) return undefined

  const union = tokA.size + tokB.size - shared.length
  const jaccard = shared.length / union
  const containment = shared.length / Math.min(tokA.size, tokB.size)
  const enoughOverlap = shared.length >= 2 || (sameTask && containment >= 0.5) || containment >= 0.67
  if (!enoughOverlap) return undefined

  const negA = NEGATIVE_POLARITY_RE.test(a)
  const negB = NEGATIVE_POLARITY_RE.test(b)
  const posA = POSITIVE_POLARITY_RE.test(a)
  const posB = POSITIVE_POLARITY_RE.test(b)
  const polarityOpposite = (negA !== negB) && ((negA && posB) || (negB && posA) || shared.length >= 2 || sameTask)
  const reversal = REVERSAL_CUE_RE.test(a) && (shared.length >= 2 || (sameTask && containment >= 0.5))

  if (polarityOpposite || reversal) {
    return { relation: 'conflicting', shared_terms: shared, score: Number(Math.max(jaccard, containment).toFixed(3)) }
  }
  if (jaccard >= 0.3 || containment >= 0.5) {
    return { relation: 'similar', shared_terms: shared, score: Number(Math.max(jaccard, containment).toFixed(3)) }
  }
  return undefined
}

const RELATION_RANK: Record<ClaimRelation, number> = {
  conflicting: 0,
  exact_duplicate: 1,
  similar: 2
}

export function findClaimConflicts(
  entries: Array<{ id: string, kind: 'wiki' | 'note', task_id: string, summary: string, review: string }>,
  claim: string,
  taskId: string,
  excludeIds: Set<string> = new Set()
): ClaimConflict[] {
  const out: Array<ClaimConflict & { _score: number }> = []
  for (const r of entries) {
    if (excludeIds.has(r.id)) continue
    if (r.kind === 'wiki' && r.review === 'superseded') continue
    const cmp = compareClaims(claim, r.summary, r.task_id === taskId)
    if (!cmp) continue
    out.push({
      id: r.id,
      kind: r.kind,
      review: r.review,
      relation: cmp.relation,
      shared_terms: cmp.shared_terms,
      diff: { before: r.summary, after: claim },
      _score: cmp.score
    })
  }
  return out
    .sort((x, y) =>
      RELATION_RANK[x.relation] - RELATION_RANK[y.relation] ||
      (x.kind === y.kind ? 0 : x.kind === 'wiki' ? -1 : 1) ||
      y._score - x._score ||
      x.id.localeCompare(y.id)
    )
    .slice(0, 12)
    .map(({ _score, ...item }) => item)
}

function origins(p:Project,note:Note,unique=false) {
  if (note.producer!=='moonmem-session') return
  try {
    const links=readLinks(p,episodeId(p,note.task_id))?.links.filter(r=>r.notes.includes(note.id))??[]
    if (unique && (links.length!==1 || links[0]!.notes.filter(id=>id===note.id).length!==1)) return []
    return links.map(({notes,evidence,...part})=>part)
  } catch { return [] }
}

function verifyRequest(p:Project,note:Note,sources:Part[]) {
  requireThat(sources.length && note.request_id===noteRequest(episodeId(p,note.task_id),sources,
    note.claim,note.category,note.target_id,note.refs.map(ref=>ref.dst)),'INVALID_REFERENCE')
}

function verifiedRange(p:Project,note:Note,r:Part) {
  const s=state(p,r.session_key)
  requireThat(s && !s.dirty && !s.excluded && r.first_seq<=r.last_seq && r.last_seq<s.count,'INVALID_REFERENCE')
  const segment=load(p,r.session_key,r.segment_id,r.expected_digest)
  const rows=segment.rows.filter(({event:e})=>e.seq>=r.first_seq && e.seq<=r.last_seq)
  requireThat(rows.length===r.last_seq-r.first_seq+1,'INVALID_REFERENCE')
  for (const {event:e} of rows) {
    requireThat(!e.task_id || e.task_id===note.task_id,'INVALID_REFERENCE')
    if (note.category==='decision' || note.basis==='user_statement')
      requireThat(e.role==='user' && e.masking==='clear' && !e.parent_session_key,'INVALID_REFERENCE')
  }
  return {s,segment,rows}
}

function provenance(p:Project,note:Note) {
  if (missingExtraction(p,note)) return
  const sources=origins(p,note)
  if (!sources) {
    if (!note.event) return note.refs.length ? [] : [note.id]
    const {host,session_id,event_id}=note.event
    return [hostEventKey(localKey(note.project_id,host,session_id),event_id)]
  }
  try {
    verifyRequest(p,note,sources)
    return sources.flatMap(r=>verifiedRange(p,note,r).rows.map(row=>row.event.event_key)).sort()
  } catch { return }
}

type Group = { notes:Note[], activeNotes:Note[], wiki?:Wiki, rejected:boolean }
function groups(p:Project,task?:string,entries:Iterable<Entry> = p.entries.values()) {
  const rejectedIds=loadRejectedIds(p.root,p.binding.project_id)
  const approved=new Map<string,Wiki>()
  const notes:Note[]=[]
  for (const {record:r} of entries) {
    if (task!==undefined && r.task_id!==task) continue
    if (r.kind==='note') notes.push(r)
    if (r.kind==='wiki') {
      const ref=r.refs.find(x=>x.relation==='proposal')
      if (ref && p.lookup(ref.dst)?.digest===ref.expected_digest) approved.set(ref.dst,r)
    }
  }
  const byKey=new Map<string,Group>()
  const byId=new Map<string,Group>()
  for (const n of notes.sort((a,b)=>a.recorded_at.localeCompare(b.recorded_at)||a.id.localeCompare(b.id))) {
    const sources=provenance(p,n)
    const refs=n.refs.map(r=>[r.dst,r.expected_digest] as const).sort(([a],[b])=>a.localeCompare(b))
    const key=sources && n.refs.every(r=>r.expected_digest && p.lookup(r.dst)?.digest===r.expected_digest)
      ? inputDigest('review',[n.project_id,n.task_id,n.category,n.basis,normalizeClaim(n.claim),n.target_id,refs,sources])
      : n.id
    let group=byKey.get(key)
    if (!group) {
      group={notes:[],activeNotes:[],rejected:false}
      byKey.set(key,group)
    }
    group.notes.push(n)
    if (!rejectedIds.has(n.id)) group.activeNotes.push(n)
    group.wiki ??= approved.get(n.id)
    byId.set(n.id,group)
  }
  for (const group of byKey.values()) {
    group.rejected=!group.wiki && group.activeNotes.length===0
  }
  return {byId,rejectedIds,pending:[...byKey.values()].filter(g=>!g.wiki && !g.rejected)}
}

// A user can change any earlier rule of the project in a later task. Observed
// corrections stay inside the task whose checks support them.
function correctable(target: Wiki, task_id: string, basis: Note['basis']) {
  return target.task_id===task_id || basis==='user_statement'
}

function missing(p: Project, note: Note) {
  return missingEvidence(p,note,provenance(p,note) ? [] : ['세션 출처'])
}

function missingEvidence(p:Project,note:Note,gaps:string[]) {
  if (note.basis === 'hypothesis') gaps.push('가설 검증')
  let failure=-Infinity, success=-Infinity
  for (const ref of note.refs) {
    const e = p.entries.get(ref.dst)
    if (e?.record.kind !== 'evidence' || e.digest !== ref.expected_digest) gaps.push(ref.dst)
    else {
      const at=Date.parse(e.record.observed_at)
      if (e.record.observed==='failed' || e.record.observed==='timed_out') failure=Math.max(failure,at)
      if (e.record.observed==='passed') success=Math.max(success,at)
    }
  }
  if (note.category === 'lesson') {
    if (failure===-Infinity) gaps.push('실패 근거')
    if (success<=failure) gaps.push('재검사 성공 근거')
  } else if (!note.refs.length && note.basis !== 'user_statement') {
    gaps.push('정정 또는 결정 근거')
  }
  return gaps
}

// Resolve only the actual approved proposal. Review groups may include other sessions.
export function approvedDecisionRange(p:Project,id:string) {
  const wiki=p.entries.get(id)?.record
  requireThat(wiki?.kind==='wiki' && wiki.project_id===p.binding.project_id && p.review(wiki)==='approved' &&
    wiki.type==='decision' && wiki.producer==='moonmem-session' && !wiki.event && !wiki.session_id &&
    wiki.basis===undefined && !wiki.topics && wiki.verified.length===1 && wiki.verified[0]!.by==='user' &&
    wiki.verified[0]!.at===wiki.recorded_at,'INVALID_REFERENCE')
  const proposal=wiki.refs[0]
  requireThat(proposal?.relation==='proposal','INVALID_REFERENCE')
  const entry=p.entries.get(proposal.dst)
  const note=entry?.record
  requireThat(entry && entry.digest===proposal.expected_digest && note?.kind==='note' &&
    note.project_id===wiki.project_id && note.task_id===wiki.task_id && note.producer===wiki.producer &&
    note.category===wiki.type && note.basis==='user_statement' && !note.target_id &&
    !note.event && !note.session_id && !note.topics && wiki.body===note.claim.replace(/\r\n?/g,'\n') &&
    !loadRejectedIds(p.root,wiki.project_id).has(note.id),'INVALID_REFERENCE')
  for (const {record:r} of p.entries.values()) {
    if (r.kind==='wiki' && r.id!==id)
      requireThat(!r.refs.some(ref=>ref.relation==='proposal' && ref.dst===note.id),'INVALID_REFERENCE')
  }
  requireThat(!missingEvidence(p,note,[]).length && note.refs.every(ref=>ref.relation==='evidence') &&
    wiki.review_digest===reviewDigest([proposal,...note.refs],wiki.body,note),'INVALID_REFERENCE')
  const sources=origins(p,note,true)
  const part=sources?.[0]
  requireThat(sources && part && part.first_seq===part.last_seq,'INVALID_REFERENCE')
  verifyRequest(p,note,sources)
  return {wiki,note,part,...verifiedRange(p,note,part)}
}

export function propose(p: Project, data: unknown, producer:'moonmem'|'moonmem-session'|typeof EXTRACT='moonmem') {
  const given = validate(data)
  const input = validate({...given,claim:safeText(given.claim)})
  const id = requestId(p.binding.project_id, tool, input.request_id)
  const digest = inputDigest(tool,input)
  let note = p.entries.get(id)?.record
  if (note) {
    requireThat(note.kind === 'note' && note.input_digest === digest, 'CONFLICT', 3)
  } else {
    const {request_id, task_id, basis, claim, target_id, kind:category} = input
    if (target_id) {
      const target=p.entries.get(target_id)?.record
      requireThat(target?.kind === 'wiki' && correctable(target,task_id,basis),'INVALID_REFERENCE')
      requireThat(!p.superseded.has(target_id),'CONFLICT',3)
    }
    const refs = input.evidence_ids.map(dst => {
      const e = p.entries.get(dst)
      requireThat(e?.record.kind === 'evidence','INVALID_REFERENCE')
      return {relation:'evidence' as const,dst,expected_digest:e.digest}
    })
    note = {...base(p.binding.project_id,task_id,claim,id), producer, kind:'note', ...metadata(input), input_digest:digest,
      request_id, category, basis, claim, target_id, refs}
    p.save(note)
  }
  return {status:'pending_review',proposal_id:id,missing:missing(p,note).slice(0,12)}
}

function material(p: Project, id: string, environment?:string) {
  const entry = p.entries.get(id)
  requireThat(entry?.record.kind === 'note','INVALID_REFERENCE')
  const note = entry.record
  const refs: Wiki['refs'] = [{relation:'proposal',dst:id,expected_digest:entry.digest}]
  const evidence = note.refs.map(ref => {
    const e = p.entries.get(ref.dst)
    refs.push({...ref,expected_digest:e?.digest})
    return e?.record.kind === 'evidence' && e.digest===ref.expected_digest ?
      {...compare(e.record,p.binding.root,environment),id:ref.dst,summary:e.record.summary,observed:e.record.observed,at:e.record.observed_at} :
      {id:ref.dst,unavailable:true,comparison:'unknown'}
  })
  const target = note.target_id && p.entries.get(note.target_id)
  if (note.target_id) {
    requireThat(target && target.record.kind === 'wiki' && correctable(target.record,note.task_id,note.basis) && !p.superseded.has(note.target_id),'CONFLICT',3)
    if (note.category === 'correction')
      refs.push({relation:'supersedes',dst:note.target_id,expected_digest:target.digest})
  }
  const before = target && target.record.kind === 'wiki' ? target.record.body : ''
  const body = note.claim.replace(/\r\n?/g,'\n')
  const digest = reviewDigest(refs,body,note)
  return {note,refs,digest,before,body,evidence,missing:missing(p,note)}
}

export function review(p: Project, id: string, environment?:string) {
  const {note,refs,digest,before,body,evidence,missing} = material(p,id,environment)
  const {byId,rejectedIds}=groups(p,note.task_id)
  const group=byId.get(id)!
  const terms = new Set([body,...(note.topics ?? [])].join(' ').normalize().split(/\s+/).filter(Boolean))
  const related = []
  const relatedIds = new Set<string>()
  const knowledgeEntries: Array<{ id: string, kind: 'wiki' | 'note', task_id: string, summary: string, review: string }> = []
  for (const {record:r} of p.entries.values()) {
    if (r.id === id || (r.kind !== 'wiki' && r.kind !== 'note' && r.kind !== 'evidence')) continue
    const rev = p.review(r)
    if (r.kind === 'wiki' || r.kind === 'note') {
      knowledgeEntries.push({id:r.id,kind:r.kind,task_id:r.task_id,summary:r.summary,review:rev})
    }
    if (r.task_id === note.task_id || [r.summary,...('topics' in r ? r.topics ?? [] : [])].join(' ').normalize().split(/\s+/).some(t => terms.has(t))) {
      related.push({id:r.id,kind:r.kind,review:rev,summary:r.summary})
      relatedIds.add(r.id)
    }
  }
  const conflicts = findClaimConflicts(knowledgeEntries, body, note.task_id, new Set([id]))
  for (const c of conflicts) {
    if (!relatedIds.has(c.id)) {
      related.push({id:c.id,kind:c.kind,review:c.review,summary:c.diff.before})
      relatedIds.add(c.id)
    }
  }
  return {proposal_id:id,proposal_ids:group.notes.map(n=>n.id),wiki_id:group.wiki?.id,
    ...(rejectedIds.has(id) ? {rejected:true} : {}),
    task_id:note.task_id,...metadata(note),category:note.category,basis:note.basis,target_id:note.target_id,
    sources:origins(p,note),diff:{before,after:body},refs,evidence,related,conflicts,missing,digest}
}

export function reviewTask(p: Project, task_id:string, environment?:string) {
  requireThat(task_id && [...task_id].length<=128)
  const {pending:pendingGroups,rejectedIds}=groups(p,task_id)
  const records = [...p.entries.values()].map(e=>e.record).filter(r=>r.task_id===task_id)
    .sort((a,b)=>a.recorded_at.localeCompare(b.recorded_at) || a.id.localeCompare(b.id))
  const events = records.map(r=>({
    id:r.id,kind:r.kind,at:r.recorded_at,summary:r.summary,refs:r.refs,review:p.review(r),
    ...(r.kind==='note' && rejectedIds.has(r.id) ? {rejected:true} : {}),
    session_id:r.session_id,...('event' in r && metadata(r)),
    ...('run_id' in r && {run_id:r.run_id}),
    ...(r.kind==='evidence' && {source:r.source,observed:r.observed,...compare(r,p.binding.root,environment)}),
    ...(r.kind==='handoff' && {failed_attempts:r.failed_attempts,next_action:r.next_action}),
    ...(r.kind==='note' && {basis:r.basis,category:r.category,target_id:r.target_id}),
    ...(r.kind==='wiki' && {category:r.type})
  }))
  const pending = pendingGroups.map(g=>g.activeNotes[0]!.id)
  return {project_id:p.binding.project_id,task_id,events,pending}
}

export function pendingIds(p:Project,task_id?:string) {
  return groups(p,task_id).pending.map(g=>g.activeNotes[0]!.id)
}

export function pendingReviews(p:Project,environment?:string) {
  const entries=p.reviewEntries()
  const {pending}=groups(p,undefined,entries)
  const copies=new Map<string,Map<string,string[]>>()
  for (const {activeNotes:[n]} of pending) {
    if (!n) continue
    const claims=copies.get(n.task_id) ?? new Map<string,string[]>()
    claims.set(normalizeClaim(n.claim),[])
    copies.set(n.task_id,claims)
  }
  if (copies.size) {
    for (const {record:r} of entries) {
      if (r.kind!=='wiki' || p.superseded.has(r.id)) continue
      const ids=copies.get(r.task_id)?.get(normalizeClaim(r.body))
      // Two IDs suffice to find one other than the correction target.
      if (ids && ids.length<2) ids.push(r.id)
    }
  }
  const firstPending=new Map<string,string>()
  const items=pending.map(({activeNotes})=>{
    const note=activeNotes[0]!
    const key=JSON.stringify([note.task_id,normalizeClaim(note.claim)])
    const earlier=firstPending.get(key)
    if (!earlier) firstPending.set(key,note.id)
    const proposal_ids=activeNotes.map(n=>n.id)
    const summary={proposal_id:note.id,proposal_ids,task_id:note.task_id,category:note.category,
      basis:note.basis,target_id:note.target_id,event:note.event,sources:origins(p,note)}
    if (note.target_id && (p.superseded.has(note.target_id) || !p.lookup(note.target_id)))
      return {...summary,blocked:'STALE_TARGET',claim:note.claim,note_digest:p.entries.get(note.id)!.digest}
    const {before,body,evidence,missing,digest}=material(p,note.id,environment)
    const duplicate=copies.get(note.task_id)?.get(normalizeClaim(body))?.find(id=>id!==note.target_id)
    return {...summary,...(duplicate && {duplicate_wiki_id:duplicate}),...(earlier && {duplicate_proposal_id:earlier}),diff:{before,after:body},evidence,missing,digest}
  })
  return {project_id:p.binding.project_id,pending:items.map(i=>i.proposal_id),items}
}

// Summary and full status check the same index tables. Only full status needs watched files.
export function statusOverview(p:Project) {
  const candidates=pendingIds(p)
  const open_handoffs=heads(p).map(({id,task_id})=>({id,task_id}))
  const sessions=p.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_events'").get()
    ? p.db.prepare('SELECT count(DISTINCT session_key) sessions,count(*) events FROM session_events').get()
    : {sessions:0,events:0}
  const episodes=p.db.prepare("SELECT 1 FROM sqlite_master WHERE name='episodes'").get()
    ? p.db.prepare('SELECT count(*) n FROM episodes').get()!.n : 0
  return {candidates,open_handoffs,sessions,episodes}
}

export function projectStatus(p:Project,environment?:string) {
  const {candidates,open_handoffs,sessions,episodes}=statusOverview(p)
  const records=[...p.entries.values()].map(e=>e.record)
  const checks=records.filter(r=>r.kind==='evidence')
  const comparisons:Record<string,number>={matched:0,changed:0,unknown:0}
  const compareCheck=statusComparator(p.binding.root,environment)
  for (const check of checks) {
    const {comparison}=compareCheck(check)
    comparisons[comparison]=(comparisons[comparison]??0)+1
  }
  return {project_id:p.binding.project_id,binding_id:p.binding.binding_id,...sessions,
    checks:checks.length,comparisons,pending:candidates.length,open_handoffs,episodes,
    approved:records.filter(r=>r.kind==='wiki' && !p.superseded.has(r.id)).length,
    superseded:p.superseded.size,diagnostics:p.diagnostics}
}

// keepTarget publishes a correction as a separate decision when both rules still
// apply. The reviewed digest keeps binding the target, so stale reviews still fail.
export function approve(p: Project, id: string, digest: string, keepTarget = false, automatic = false) {
  // A published correction has already superseded its target, including on INDEX_PENDING.
  for (const {record} of p.entries.values()) {
    if (record.kind === 'wiki' && record.refs.some(r => r.relation === 'proposal' && r.dst === id)) {
      if (keepTarget) {
        const kept = material(p,id)
        requireThat(kept.note.category === 'correction' && record.type === 'decision' && kept.digest === digest,'CONFLICT',3)
      } else requireThat(record.review_digest === digest,'CONFLICT',3)
      return {wiki_id:record.id,status:'approved'}
    }
  }
  const {note,refs,digest:actual,body,missing} = material(p,id)
  requireThat(actual === digest && !missing.length && (!keepTarget || note.category === 'correction'),'CONFLICT',3)
  const {byId,rejectedIds} = groups(p,note.task_id)
  requireThat(!rejectedIds.has(id),'CONFLICT',3)
  const prior=byId.get(id)?.wiki
  const type = keepTarget ? 'decision' : note.category
  if (prior) {
    requireThat(prior.type === type,'CONFLICT',3)
    return {wiki_id:prior.id,status:'approved'}
  }
  const published = keepTarget ? refs.filter(ref=>ref.relation !== 'supersedes') : refs
  const record = base(p.binding.project_id,note.task_id,body)
  p.save({...record,producer:note.producer,kind:'wiki',...metadata(note),
    ...(note.event || note.topics ? {basis:note.basis} : {}),type,title:body,body,refs:published,
    review_digest:reviewDigest(published,body,note),verified:[{by:automatic?'moonmem-auto':'user',at:record.recorded_at}]})
  return {wiki_id:record.id,status:'approved'}
}

function isStaleTarget(p: Project, note: Note): boolean {
  return Boolean(note.target_id && (p.superseded.has(note.target_id) || !p.lookup(note.target_id)))
}

function noteSourceKeys(p: Project, notes: Note[]): string[] {
  const keys: Array<import('../store/rejected.js').SourcePart | string> = []
  for (const n of notes) {
    const parts = origins(p, n)
    if (parts && parts.length) {
      for (const part of parts) keys.push(part)
    } else if (n.event) {
      keys.push(hostEventKey(localKey(n.project_id, n.event.host, n.event.session_id), n.event.event_id))
    }
  }
  return normalizeSourceKeys(keys)
}

export function reject(p: Project, id: string, digest: string, reason?: string) {
  const entry = p.entries.get(id)
  requireThat(entry?.record.kind === 'note', 'INVALID_REFERENCE')
  const note = entry.record
  for (const {record} of p.entries.values()) {
    if (record.kind === 'wiki' && record.refs.some(r => r.relation === 'proposal' && r.dst === id)) {
      requireThat(false, 'CONFLICT', 3)
    }
  }
  const {byId} = groups(p, note.task_id)
  const group = byId.get(id)!
  requireThat(!group.wiki, 'CONFLICT', 3)

  const stale = isStaleTarget(p, note)
  if (stale) {
    requireThat(digest === entry.digest, 'CONFLICT', 3)
  } else {
    const {digest: actual} = material(p, id)
    requireThat(actual === digest, 'CONFLICT', 3)
  }

  const targetNotes = group.activeNotes.some(n => n.id === id) ? group.activeNotes : group.notes
  const proposal_ids = targetNotes.map(n => n.id)
  // Discovery also considers checks already linked to the task, even for
  // decisions whose initial proposal has no explicit evidence references.
  const baseline = new Set(targetNotes.flatMap(n => n.refs.filter(r => r.relation === 'evidence').map(r => r.dst)))
  if (note.category === 'decision') {
    const links = readLinks(p, episodeId(p, note.task_id))
    for (const part of links?.links ?? []) {
      for (const ref of part.evidence) {
        const check = p.lookup(ref.id)
        if (check?.record.kind === 'evidence' && check.record.task_id === note.task_id && check.digest === ref.digest) {
          baseline.add(ref.id)
        }
      }
    }
  }
  const evidence_ids = [...baseline].sort()
  const source_keys = noteSourceKeys(p, targetNotes)
  const saved = addRejectedEntry(p.root, p.binding.project_id, {
    proposal_id: id,
    proposal_ids,
    project_id: p.binding.project_id,
    task_id: note.task_id,
    category: note.category,
    ...(note.target_id !== undefined ? {target_id: note.target_id} : {}),
    claim: note.claim,
    evidence_ids,
    source_keys,
    ...(reason !== undefined && reason.trim() ? {reason: reason.trim().slice(0, 500)} : {})
  })
  return {
    proposal_id: saved.proposal_id,
    proposal_ids: saved.proposal_ids,
    status: 'rejected' as const,
    decision_fingerprint: saved.decision_fingerprint,
    evidence_fingerprint: saved.evidence_fingerprint,
    evidence_ids: saved.evidence_ids,
    rejected_at: saved.rejected_at
  }
}

export function unreject(p: Project, id: string) {
  const entry = p.entries.get(id)
  requireThat(entry?.record.kind === 'note', 'INVALID_REFERENCE')
  const removed = removeRejectedEntry(p.root, p.binding.project_id, id)
  requireThat(removed.length > 0, 'CONFLICT', 3)
  const proposal_ids = [...new Set(removed.flatMap(e => e.proposal_ids))].sort()
  return {
    proposal_id: id,
    proposal_ids,
    status: 'unrejected' as const,
    restored: removed.length
  }
}

export type BatchReviewAction = {
  proposal_id: string
  action: 'approve' | 'keep_both' | 'reject' | 'skip'
  digest?: string
  reason?: string
}

export type BatchApprovedItem = {
  proposal_id: string
  wiki_id: string
}

export type BatchRejectedItem = {
  proposal_id: string
  proposal_ids: string[]
  decision_fingerprint: string
  evidence_fingerprint: string
}

export type BatchHeldReason =
  | 'STALE_TARGET'
  | 'MISSING_EVIDENCE'
  | 'DIGEST_MISMATCH'
  | 'ALREADY_APPROVED'
  | 'ALREADY_REJECTED'
  | 'INVALID_REFERENCE'
  | 'SKIPPED'
  | 'CONFLICT'

export type BatchHeldItem = {
  proposal_id: string
  action: BatchReviewAction['action']
  reason: BatchHeldReason
  code: string
  missing?: string[]
}

export type BatchReviewResult = {
  approved: BatchApprovedItem[]
  rejected: BatchRejectedItem[]
  held: BatchHeldItem[]
  counts: {
    approved: number
    rejected: number
    held: number
  }
  held_by_reason: Record<string, number>
  summary_line: string
}

const FATAL_BATCH_CODES = new Set([
  'BUSY', 'INDEX_PENDING', 'STORE_ERROR', 'INVALID_STORE', 'RECOVERY_REQUIRED', 'VERSION_CONFLICT'
])

function classifyBatchFailure(
  p: Project,
  item: BatchReviewAction,
  code: string
): { reason: BatchHeldReason, missing?: string[] } {
  if (code === 'INVALID_REFERENCE') return { reason: 'INVALID_REFERENCE' }
  const entry = p.entries.get(item.proposal_id)
  if (!entry || entry.record.kind !== 'note') return { reason: 'INVALID_REFERENCE' }
  const note = entry.record
  if (isStaleTarget(p, note)) {
    if (item.action === 'reject' && item.digest !== entry.digest) return { reason: 'DIGEST_MISMATCH' }
    return { reason: 'STALE_TARGET' }
  }
  const {byId, rejectedIds} = groups(p, note.task_id)
  const group = byId.get(note.id)
  if (group?.wiki) {
    if (item.action === 'reject') return { reason: 'ALREADY_APPROVED' }
    return { reason: 'DIGEST_MISMATCH' }
  }
  if (item.action !== 'reject' && rejectedIds.has(note.id)) {
    return { reason: 'ALREADY_REJECTED' }
  }
  try {
    const m = material(p, note.id)
    if (!item.digest || m.digest !== item.digest) return { reason: 'DIGEST_MISMATCH' }
    if (item.action !== 'reject' && m.missing.length > 0) {
      return { reason: 'MISSING_EVIDENCE', missing: m.missing }
    }
  } catch {
    return { reason: 'CONFLICT' }
  }
  return { reason: 'CONFLICT' }
}

export function applyBatchReview(p: Project, actions: BatchReviewAction[]): BatchReviewResult {
  const approved: BatchApprovedItem[] = []
  const rejected: BatchRejectedItem[] = []
  const held: BatchHeldItem[] = []

  for (const item of actions) {
    if (item.action === 'skip') {
      held.push({ proposal_id: item.proposal_id, action: 'skip', reason: 'SKIPPED', code: 'SKIPPED' })
      continue
    }
    const entry = p.entries.get(item.proposal_id)
    if (!entry || entry.record.kind !== 'note') {
      held.push({ proposal_id: item.proposal_id, action: item.action, reason: 'INVALID_REFERENCE', code: 'INVALID_REFERENCE' })
      continue
    }
    if (!item.digest) {
      const stale = item.action !== 'reject' && isStaleTarget(p, entry.record)
      held.push({
        proposal_id: item.proposal_id,
        action: item.action,
        reason: stale ? 'STALE_TARGET' : 'DIGEST_MISMATCH',
        code: stale ? 'STALE_TARGET' : 'INVALID_INPUT'
      })
      continue
    }
    try {
      if (item.action !== 'reject') {
        const res = approve(p, item.proposal_id, item.digest, item.action === 'keep_both')
        approved.push({ proposal_id: item.proposal_id, wiki_id: res.wiki_id })
      } else {
        const res = reject(p, item.proposal_id, item.digest, item.reason)
        rejected.push({
          proposal_id: res.proposal_id,
          proposal_ids: res.proposal_ids,
          decision_fingerprint: res.decision_fingerprint,
          evidence_fingerprint: res.evidence_fingerprint
        })
      }
    } catch (error) {
      if (!(error instanceof Fault) || FATAL_BATCH_CODES.has(error.code)) throw error
      const detail = classifyBatchFailure(p, item, error.code)
      held.push({
        proposal_id: item.proposal_id,
        action: item.action,
        reason: detail.reason,
        code: error.code,
        ...(detail.missing ? { missing: detail.missing } : {})
      })
    }
  }

  const held_by_reason: Record<string, number> = {}
  for (const h of held) {
    held_by_reason[h.reason] = (held_by_reason[h.reason] ?? 0) + 1
  }
  const reasonDetail = Object.entries(held_by_reason)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([r, n]) => `${r} ${n}건`)
    .join(', ')
  const summary_line = `승인 ${approved.length}건 / 거절 ${rejected.length}건 / 보류 ${held.length}건` +
    (reasonDetail ? ` (${reasonDetail})` : '')

  return {
    approved,
    rejected,
    held,
    counts: {
      approved: approved.length,
      rejected: rejected.length,
      held: held.length
    },
    held_by_reason,
    summary_line
  }
}

export type BatchChoice = 'approve' | 'keep_both' | 'reject' | 'skip' | 'approve_all' | 'reject_all' | 'quit'

export function parseBatchChoice(raw: string): BatchChoice | undefined {
  const trimmed = raw.trim()
  if (trimmed === 'A') return 'approve_all'
  if (trimmed === 'R') return 'reject_all'
  switch (trimmed.toLowerCase()) {
    case 'a':
    case 'approve':
    case 'y':
    case 'yes':
    case '승인':
      return 'approve'
    case 'k':
    case 'keep_both':
    case '둘 다 유지':
      return 'keep_both'
    case 'r':
    case 'reject':
    case 'n':
    case 'no':
    case '거절':
      return 'reject'
    case 's':
    case 'skip':
    case '':
    case '보류':
      return 'skip'
    case 'approve_all':
    case 'all':
      return 'approve_all'
    case 'reject_all':
      return 'reject_all'
    case 'q':
    case 'quit':
    case 'exit':
    case '종료':
      return 'quit'
    default:
      return undefined
  }
}
