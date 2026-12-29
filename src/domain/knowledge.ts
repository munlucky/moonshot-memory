import { claimTokens, normalizeClaim, reviewTerms } from './claim-text.js'
export { claimTokens, normalizeClaim } from './claim-text.js'
import { cachedStmt, claimHashOf, readSealState } from '../store/index-seal.js'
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
  type Check, type Note, type Wiki } from './records.js'
import { verifyFileMarksSync, type Entry, type Project } from '../store/project.js'

const tool = 'memory_propose'
const validate = validator<Context & {
  request_id:string, task_id:string, kind:Note['category'], claim:string,
  basis:Note['basis'], evidence_ids:string[], target_id?:string
}>(tool)

const NEGATIVE_POLARITY_RE = /(?:금지|차단|제외|중단|폐기|제거|삭제|불가|않는다|않습니다|않고|않음|안\s*함|안함|말고|없이|더\s*이상|\b(?:never|forbid|forbidden|disallow|disallowed|disable|disabled|prohibit|prohibited|exclude|excluded|remove|removed|no\s+longer|do\s+not|don't|cannot|can't|must\s+not|without)\b)/i
const POSITIVE_POLARITY_RE = /(?:유지|허용|활성|사용|채택|포함|적용|필수|고정|계속|항상|\b(?:always|keep|allow|allowed|enable|enabled|require|required|adopt|adopted|preserve|preserved|use|must\s+use|enforce)\b)/i
const REVERSAL_CUE_RE = /(?:대신|달리|바꾼다|바꾸|변경|정정|교체|대체|전환|철회|번복|폐기|중단|\b(?:instead\s+of|rather\s+than|replace|replaced|replacing|switch\s+(?:from|to)|switched\s+(?:from|to)|override|overridden|supersede|superseded|contrary\s+to|reverse|reversed|revoke|revoked|correct|corrected)\b)/i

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
  const a = normalizeClaim(claim)
  if (!a) return []
  const tokA = claimTokens(a)
  const tokASorted = [...tokA].sort()
  const negA = NEGATIVE_POLARITY_RE.test(a)
  const posA = POSITIVE_POLARITY_RE.test(a)
  const revA = REVERSAL_CUE_RE.test(a)
  const out: Array<ClaimConflict & { _score: number }> = []
  for (const r of entries) {
    if (excludeIds.has(r.id)) continue
    if (r.kind === 'wiki' && r.review === 'superseded') continue
    const b = normalizeClaim(r.summary)
    if (!b) continue
    let cmp: ClaimComparison | undefined
    if (a === b) {
      cmp = { relation: 'exact_duplicate', shared_terms: tokASorted, score: 1 }
    } else if (tokA.size) {
      const tokB = claimTokens(b)
      if (tokB.size) {
        const shared: string[] = []
        for (const t of tokA) if (tokB.has(t)) shared.push(t)
        if (shared.length) {
          const sameTask = r.task_id === taskId
          const union = tokA.size + tokB.size - shared.length
          const jaccard = shared.length / union
          const containment = shared.length / Math.min(tokA.size, tokB.size)
          if (shared.length >= 2 || (sameTask && containment >= 0.5) || containment >= 0.67) {
            const negB = NEGATIVE_POLARITY_RE.test(b)
            const posB = POSITIVE_POLARITY_RE.test(b)
            const polarityOpposite = (negA !== negB) && ((negA && posB) || (negB && posA) || shared.length >= 2 || sameTask)
            const reversal = revA && (shared.length >= 2 || (sameTask && containment >= 0.5))
            if (polarityOpposite || reversal) {
              shared.sort()
              cmp = { relation: 'conflicting', shared_terms: shared, score: Number(Math.max(jaccard, containment).toFixed(3)) }
            } else if (jaccard >= 0.3 || containment >= 0.5) {
              shared.sort()
              cmp = { relation: 'similar', shared_terms: shared, score: Number(Math.max(jaccard, containment).toFixed(3)) }
            }
          }
        }
      }
    }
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
function groups(p:Project,task?:string,entries:Iterable<Entry> = p.entries.values(),provCache?:Map<string,string[]|undefined>) {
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
    let sources: string[] | undefined
    if (provCache?.has(n.id)) sources = provCache.get(n.id)
    else {
      sources = provenance(p, n)
      provCache?.set(n.id, sources)
    }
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

function missing(p: Project, note: Note, provCache?: Map<string, string[] | undefined>) {
  const sources = provCache?.has(note.id) ? provCache.get(note.id) : provenance(p, note)
  return missingEvidence(p,note,sources ? [] : ['세션 출처'])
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

function material(p: Project, id: string, environment?:string, observations?:Map<string,string>, provCache?:Map<string,string[]|undefined>) {
  const entry = p.entries.get(id)
  requireThat(entry?.record.kind === 'note','INVALID_REFERENCE')
  const note = entry.record
  const refs: Wiki['refs'] = [{relation:'proposal',dst:id,expected_digest:entry.digest}]
  const evidence = note.refs.map(ref => {
    const e = p.entries.get(ref.dst)
    refs.push({...ref,expected_digest:e?.digest})
    return e?.record.kind === 'evidence' && e.digest===ref.expected_digest ?
      {...compare(e.record,p.binding.root,environment,observations),id:ref.dst,summary:e.record.summary,observed:e.record.observed,at:e.record.observed_at} :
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
  return {note,refs,digest,before,body,evidence,missing:missing(p,note,provCache)}
}

const KIND_SCAN_ORDER: Record<'evidence' | 'note' | 'wiki', number> = { evidence: 0, note: 1, wiki: 2 }
const compareScanOrder = (a: { kind: 'evidence' | 'note' | 'wiki', id: string }, b: { kind: 'evidence' | 'note' | 'wiki', id: string }) =>
  KIND_SCAN_ORDER[a.kind] - KIND_SCAN_ORDER[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

function sealedTaskEntries(p: Project, taskId: string, kinds: 'knowledge' | 'all'): Entry[] | undefined {
  if (!p.isSealed()) return undefined
  const sql = kinds === 'knowledge'
    ? "SELECT id FROM docs WHERE task_id=? AND kind IN ('note','wiki')"
    : 'SELECT id FROM docs WHERE task_id=?'
  const rows = cachedStmt(p.db, sql).all(taskId) as Array<{ id: string }>
  const out: Entry[] = []
  for (const row of rows) {
    const entry = p.lookup(row.id)
    if (p.whole || !entry || entry.record.task_id !== taskId) return undefined
    out.push(entry)
  }
  return out
}

function sealedPendingEntries(p: Project, taskId?: string): Entry[] | undefined {
  if (!p.isSealed()) return undefined
  const rejectedIds = loadRejectedIds(p.root, p.binding.project_id)
  const unapprovedSql = taskId !== undefined
    ? `SELECT n.id, n.task_id, n.claim_hash FROM note_meta n
       JOIN docs d ON d.id=n.id
       WHERE n.task_id=? AND NOT EXISTS (SELECT 1 FROM refs r WHERE r.dst=n.id AND r.relation='proposal' AND r.expected_digest=d.digest)`
    : `SELECT n.id, n.task_id, n.claim_hash FROM note_meta n
       JOIN docs d ON d.id=n.id
       WHERE NOT EXISTS (SELECT 1 FROM refs r WHERE r.dst=n.id AND r.relation='proposal' AND r.expected_digest=d.digest)`
  const unapproved = (taskId !== undefined ? cachedStmt(p.db, unapprovedSql).all(taskId) : cachedStmt(p.db, unapprovedSql).all()) as
    Array<{ id: string, task_id: string, claim_hash: string }>
  const active = unapproved.filter(r => !rejectedIds.has(r.id))
  if (!active.length) return []
  const activePairs = new Set<string>()
  const ids = new Set<string>()
  for (const r of active) {
    ids.add(r.id)
    activePairs.add(r.task_id + '\0' + r.claim_hash)
  }
  const clusterSql = taskId !== undefined
    ? `WITH unapproved AS (
         SELECT DISTINCT n.task_id, n.claim_hash FROM note_meta n
         JOIN docs d ON d.id=n.id
         WHERE n.task_id=? AND NOT EXISTS (SELECT 1 FROM refs r WHERE r.dst=n.id AND r.relation='proposal' AND r.expected_digest=d.digest)
       ),
       cluster_notes AS (
         SELECT n.id, n.task_id, n.claim_hash FROM note_meta n
         JOIN unapproved u ON u.task_id=n.task_id AND u.claim_hash=n.claim_hash
       )
       SELECT cn.id AS id, cn.task_id AS task_id, cn.claim_hash AS claim_hash FROM cluster_notes cn
       UNION ALL
       SELECT r.src AS id, cn.task_id AS task_id, cn.claim_hash AS claim_hash
         FROM refs r JOIN cluster_notes cn ON cn.id=r.dst WHERE r.relation='proposal'
       UNION ALL
       SELECT w.id AS id, w.task_id AS task_id, w.claim_hash AS claim_hash
         FROM wiki_claims w JOIN unapproved u ON u.task_id=w.task_id AND u.claim_hash=w.claim_hash`
    : `WITH unapproved AS (
         SELECT DISTINCT n.task_id, n.claim_hash FROM note_meta n
         JOIN docs d ON d.id=n.id
         WHERE NOT EXISTS (SELECT 1 FROM refs r WHERE r.dst=n.id AND r.relation='proposal' AND r.expected_digest=d.digest)
       ),
       cluster_notes AS (
         SELECT n.id, n.task_id, n.claim_hash FROM note_meta n
         JOIN unapproved u ON u.task_id=n.task_id AND u.claim_hash=n.claim_hash
       )
       SELECT cn.id AS id, cn.task_id AS task_id, cn.claim_hash AS claim_hash FROM cluster_notes cn
       UNION ALL
       SELECT r.src AS id, cn.task_id AS task_id, cn.claim_hash AS claim_hash
         FROM refs r JOIN cluster_notes cn ON cn.id=r.dst WHERE r.relation='proposal'
       UNION ALL
       SELECT w.id AS id, w.task_id AS task_id, w.claim_hash AS claim_hash
         FROM wiki_claims w JOIN unapproved u ON u.task_id=w.task_id AND u.claim_hash=w.claim_hash`
  const clusterRows = (taskId !== undefined ? cachedStmt(p.db, clusterSql).all(taskId) : cachedStmt(p.db, clusterSql).all()) as
    Array<{ id: string, task_id: string, claim_hash: string }>
  for (const row of clusterRows) {
    if (activePairs.has(row.task_id + '\0' + row.claim_hash)) ids.add(row.id)
  }
  const out: Entry[] = []
  for (const id of ids) {
    const entry = p.lookup(id)
    if (p.whole || !entry) return undefined
    out.push(entry)
  }
  out.sort((a, b) => {
    const ka = a.record.kind === 'note' ? 0 : a.record.kind === 'wiki' ? 1 : 2
    const kb = b.record.kind === 'note' ? 0 : b.record.kind === 'wiki' ? 1 : 2
    return ka - kb || (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0)
  })
  for (const { record } of out) {
    if (record.kind === 'note') {
      for (const ref of record.refs) {
        if (!p.lookup(ref.dst) || p.whole) return undefined
      }
      if (record.target_id && (!p.lookup(record.target_id) || p.whole)) return undefined
    }
  }
  return out
}

export function review(p: Project, id: string, environment?:string) {
  const observations = new Map<string,string>()
  const {note,refs,digest,before,body,evidence,missing} = material(p,id,environment,observations)
  const sealedTask = sealedTaskEntries(p, note.task_id, 'knowledge')
  const {byId,rejectedIds}=groups(p,note.task_id, sealedTask ?? p.entries.values())
  const group=byId.get(id)!
  const terms = reviewTerms(body, note.topics)
  const related = []
  const relatedIds = new Set<string>()
  const knowledgeEntries: Array<{ id: string, kind: 'wiki' | 'note', task_id: string, summary: string, review: string }> = []
  let sealedDone = false
  if (sealedTask && p.isSealed()) {
    const seal = readSealState(p.db)
    if (seal.sealed) {
      type MetaRow = { rid: number, id: string, kind: 'wiki' | 'note' | 'evidence', task_id: string, review: string, summary: string, relative_path: string, digest: string, mark: string | null, is_rel?: number }
      const termArr = [...terms]
      const cToks = [...claimTokens(body)]
      const cHash = claimHashOf(body)
      const checkMarks = (candidates: Iterable<MetaRow>): boolean => {
        const markRows: Array<{ id: string, relative_path: string, mark: string, digest: string }> = []
        for (const r of candidates) {
          if (r.mark === null) return false
          markRows.push({ id: r.id, relative_path: r.relative_path, mark: r.mark, digest: r.digest })
        }
        return verifyFileMarksSync(p, markRows, seal.sealedAtNs)
      }
      if (termArr.length <= 450 && cToks.length <= 450) {
        const relParts = ["SELECT rid FROM docs WHERE task_id=? AND kind IN ('wiki','note','evidence')"]
        const relParams: string[] = [note.task_id]
        if (termArr.length) {
          relParts.push(`SELECT rid FROM review_tokens WHERE token IN (${termArr.map(() => '?').join(',')})`)
          relParams.push(...termArr)
        }
        const knowParts = [
          'SELECT d.rid FROM wiki_claims w JOIN docs d ON d.id=w.id WHERE w.claim_hash=?',
          'SELECT d.rid FROM note_meta n JOIN docs d ON d.id=n.id WHERE n.claim_hash=?'
        ]
        const knowParams: string[] = [cHash, cHash]
        if (cToks.length) {
          knowParts.push(`SELECT rid FROM claim_tokens WHERE token IN (${cToks.map(() => '?').join(',')})`)
          knowParams.push(...cToks)
        }
        const rows = p.db.prepare(`
          WITH rel_rids AS (${relParts.join(' UNION ')}),
          know_rids AS (${knowParts.join(' UNION ')}),
          all_rids AS (
            SELECT rid, 1 AS is_rel FROM rel_rids
            UNION ALL
            SELECT rid, 0 AS is_rel FROM know_rids
          ),
          merged AS (SELECT rid, MAX(is_rel) AS is_rel FROM all_rids GROUP BY rid)
          SELECT d.rid, d.id, d.kind, d.task_id, d.review, m.summary, d.relative_path, d.digest, f.mark, merged.is_rel
          FROM merged
          JOIN docs d ON d.rid=merged.rid
          JOIN record_meta m ON m.rid=merged.rid
          LEFT JOIN file_marks f ON f.id=d.id
          WHERE d.kind IN ('wiki','note','evidence') AND d.id<>?
          ORDER BY CASE d.kind WHEN 'evidence' THEN 0 WHEN 'note' THEN 1 ELSE 2 END, d.id
        `).all(...relParams, ...knowParams, id) as MetaRow[]
        if (checkMarks(rows)) {
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i]!
            if (r.is_rel) {
              related.push({ id: r.id, kind: r.kind, review: r.review, summary: r.summary })
              relatedIds.add(r.id)
            }
            if (r.kind === 'wiki' || r.kind === 'note') {
              knowledgeEntries.push({ id: r.id, kind: r.kind, task_id: r.task_id, summary: r.summary, review: r.review })
            }
          }
          sealedDone = true
        } else {
          p.rescan(false)
        }
      } else {
        const relatedMap = new Map<number, MetaRow>()
        const knowledgeMap = new Map<number, MetaRow>()
        const allMap = new Map<number, MetaRow>()
        const addRel = (rows: MetaRow[]) => {
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i]!
            if (r.id === id) continue
            if (!allMap.has(r.rid)) allMap.set(r.rid, r)
            if (!relatedMap.has(r.rid)) relatedMap.set(r.rid, r)
            if ((r.kind === 'wiki' || r.kind === 'note') && !knowledgeMap.has(r.rid)) knowledgeMap.set(r.rid, r)
          }
        }
        const addKnow = (rows: MetaRow[]) => {
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i]!
            if (r.id === id) continue
            if (!allMap.has(r.rid)) allMap.set(r.rid, r)
            if ((r.kind === 'wiki' || r.kind === 'note') && !knowledgeMap.has(r.rid)) knowledgeMap.set(r.rid, r)
          }
        }
        addRel(cachedStmt(p.db, `SELECT d.rid, d.id, d.kind, d.task_id, d.review, m.summary, d.relative_path, d.digest, f.mark
          FROM docs d JOIN record_meta m ON m.rid=d.rid LEFT JOIN file_marks f ON f.id=d.id
          WHERE d.task_id=? AND d.kind IN ('wiki','note','evidence')`).all(note.task_id) as MetaRow[])
        for (let i = 0; i < termArr.length; i += 500) {
          const chunk = termArr.slice(i, i + 500)
          const ph = chunk.map(() => '?').join(',')
          addRel(p.db.prepare(`SELECT d.rid, d.id, d.kind, d.task_id, d.review, m.summary, d.relative_path, d.digest, f.mark
            FROM (SELECT DISTINCT rid FROM review_tokens WHERE token IN (${ph})) k
            JOIN docs d ON d.rid=k.rid JOIN record_meta m ON m.rid=k.rid LEFT JOIN file_marks f ON f.id=d.id
            WHERE d.kind IN ('wiki','note','evidence')`).all(...chunk) as MetaRow[])
        }
        for (let i = 0; i < cToks.length; i += 500) {
          const chunk = cToks.slice(i, i + 500)
          const ph = chunk.map(() => '?').join(',')
          addKnow(p.db.prepare(`SELECT d.rid, d.id, d.kind, d.task_id, d.review, m.summary, d.relative_path, d.digest, f.mark
            FROM (SELECT DISTINCT rid FROM claim_tokens WHERE token IN (${ph})) k
            JOIN docs d ON d.rid=k.rid JOIN record_meta m ON m.rid=k.rid LEFT JOIN file_marks f ON f.id=d.id
            WHERE d.kind IN ('wiki','note')`).all(...chunk) as MetaRow[])
        }
        addKnow(cachedStmt(p.db, `SELECT d.rid, d.id, d.kind, d.task_id, d.review, m.summary, d.relative_path, d.digest, f.mark
          FROM (
            SELECT d.rid FROM wiki_claims w JOIN docs d ON d.id=w.id WHERE w.claim_hash=?
            UNION
            SELECT d.rid FROM note_meta n JOIN docs d ON d.id=n.id WHERE n.claim_hash=?
          ) k
          JOIN docs d ON d.rid=k.rid JOIN record_meta m ON m.rid=k.rid LEFT JOIN file_marks f ON f.id=d.id`).all(cHash, cHash) as MetaRow[])
        if (checkMarks(allMap.values())) {
          for (const r of [...relatedMap.values()].sort(compareScanOrder)) {
            related.push({ id: r.id, kind: r.kind, review: r.review, summary: r.summary })
            relatedIds.add(r.id)
          }
          for (const r of [...knowledgeMap.values()].sort(compareScanOrder)) {
            knowledgeEntries.push({ id: r.id, kind: r.kind as 'wiki' | 'note', task_id: r.task_id, summary: r.summary, review: r.review })
          }
          sealedDone = true
        } else {
          p.rescan(false)
        }
      }
    }
  }
  if (!sealedDone) {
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
  const taskEntries = sealedTaskEntries(p, task_id, 'all')
  const sourceEntries = taskEntries ?? p.entries.values()
  const {pending:pendingGroups,rejectedIds}=groups(p,task_id,sourceEntries)
  const records = (taskEntries ? taskEntries.map(e=>e.record) : [...p.entries.values()].map(e=>e.record).filter(r=>r.task_id===task_id))
    .sort((a,b)=>a.recorded_at.localeCompare(b.recorded_at) || a.id.localeCompare(b.id))
  const compareCheck = statusComparator(p.binding.root, environment)
  const events = records.map(r=>({
    id:r.id,kind:r.kind,at:r.recorded_at,summary:r.summary,refs:r.refs,review:p.review(r),
    ...(r.kind==='note' && rejectedIds.has(r.id) ? {rejected:true} : {}),
    session_id:r.session_id,...('event' in r && metadata(r)),
    ...('run_id' in r && {run_id:r.run_id}),
    ...(r.kind==='evidence' && {source:r.source,observed:r.observed,...compareCheck(r)}),
    ...(r.kind==='handoff' && {failed_attempts:r.failed_attempts,next_action:r.next_action}),
    ...(r.kind==='note' && {basis:r.basis,category:r.category,target_id:r.target_id}),
    ...(r.kind==='wiki' && {category:r.type})
  }))
  const pending = pendingGroups.map(g=>g.activeNotes[0]!.id)
  return {project_id:p.binding.project_id,task_id,events,pending}
}

export function pendingIds(p:Project,task_id?:string) {
  const entries = sealedPendingEntries(p, task_id) ?? p.reviewEntries()
  return groups(p,task_id,entries).pending.map(g=>g.activeNotes[0]!.id)
}

export function pendingReviews(p:Project,environment?:string) {
  const entries = sealedPendingEntries(p) ?? p.reviewEntries()
  const provCache = new Map<string, string[] | undefined>()
  const {pending}=groups(p,undefined,entries,provCache)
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
  const observations = new Map<string,string>()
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
    const {before,body,evidence,missing,digest}=material(p,note.id,environment,observations,provCache)
    const duplicate=copies.get(note.task_id)?.get(normalizeClaim(body))?.find(id=>id!==note.target_id)
    return {...summary,...(duplicate && {duplicate_wiki_id:duplicate}),...(earlier && {duplicate_proposal_id:earlier}),diff:{before,after:body},evidence,missing,digest}
  })
  return {project_id:p.binding.project_id,pending:items.map(i=>i.proposal_id),items}
}

// Summary and full status check the same index tables. Only full status needs watched files.
export function statusOverview(p:Project) {
  const candidates=pendingIds(p)
  const open_handoffs=p.sealedSnapshot
    ? (cachedStmt(p.db, `SELECT h.id, h.task_id FROM docs h
        WHERE h.kind='handoff'
        AND NOT EXISTS (SELECT 1 FROM refs r JOIN docs d ON d.id=r.src
          WHERE r.dst=h.id AND d.task_id=h.task_id AND r.expected_digest=h.digest AND r.relation IN ('previous','closes'))
        ORDER BY h.recorded_at DESC, h.id`).all() as Array<{ id: string, task_id: string }>)
        .map(({id,task_id})=>({id,task_id}))
    : heads(p).map(({id,task_id})=>({id,task_id}))
  const sessions=p.db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_events'").get()
    ? p.db.prepare('SELECT count(DISTINCT session_key) sessions,count(*) events FROM session_events').get()
    : {sessions:0,events:0}
  const episodes=p.db.prepare("SELECT 1 FROM sqlite_master WHERE name='episodes'").get()
    ? p.db.prepare('SELECT count(*) n FROM episodes').get()!.n : 0
  return {candidates,open_handoffs,sessions,episodes}
}

export function projectStatus(p:Project,environment?:string) {
  const {candidates,open_handoffs,sessions,episodes}=statusOverview(p)
  if (p.sealedSnapshot) {
    const counts = cachedStmt(p.db, `SELECT
      SUM(CASE WHEN kind='evidence' THEN 1 ELSE 0 END) AS checks,
      SUM(CASE WHEN kind='wiki' AND review='approved' THEN 1 ELSE 0 END) AS approved
      FROM docs`).get() as { checks: number | null, approved: number | null }
    const superseded = Number((cachedStmt(p.db, "SELECT count(DISTINCT dst) AS n FROM refs WHERE relation='supersedes'").get() as { n: number }).n)
    const comparisons: Record<string, number> = { matched: 0, changed: 0, unknown: 0 }
    const fast = cachedStmt(p.db, `SELECT
      SUM(CASE WHEN source='relay' THEN 1 ELSE 0 END) AS relay_n,
      SUM(CASE WHEN source='check' AND watched_json='[]' AND (? IS NOT NULL AND env_digest IS NOT NULL AND env_digest<>?) THEN 1 ELSE 0 END) AS empty_changed,
      SUM(CASE WHEN source='check' AND watched_json='[]' AND (? IS NULL OR env_digest IS NULL OR env_digest=?) THEN 1 ELSE 0 END) AS empty_unknown
      FROM evidence_meta`).get(environment ?? null, environment ?? null, environment ?? null, environment ?? null) as
      { relay_n: number | null, empty_changed: number | null, empty_unknown: number | null }
    comparisons.unknown = (comparisons.unknown ?? 0) + Number(fast.relay_n ?? 0) + Number(fast.empty_unknown ?? 0)
    comparisons.changed = (comparisons.changed ?? 0) + Number(fast.empty_changed ?? 0)
    const watchedRows = cachedStmt(p.db, `SELECT env_digest, watched_json FROM evidence_meta
      WHERE source='check' AND watched_json<>'[]'`).all() as Array<{ env_digest: string | null, watched_json: string }>
    if (watchedRows.length) {
      const compareCheck = statusComparator(p.binding.root, environment)
      for (const row of watchedRows) {
        const { comparison } = compareCheck({
          source: 'check',
          environment_digest: row.env_digest ?? undefined,
          watched: JSON.parse(row.watched_json)
        } as Check)
        comparisons[comparison] = (comparisons[comparison] ?? 0) + 1
      }
    }
    return {
      project_id: p.binding.project_id,
      binding_id: p.binding.binding_id,
      ...sessions,
      checks: Number(counts.checks ?? 0),
      comparisons,
      pending: candidates.length,
      open_handoffs,
      episodes,
      approved: Number(counts.approved ?? 0),
      superseded,
      diagnostics: p.diagnostics
    }
  }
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
  if (p.isSealed()) {
    const propWikis = cachedStmt(p.db, "SELECT src FROM refs WHERE dst=? AND relation='proposal'").all(id) as Array<{ src: string }>
    for (const row of propWikis) {
      const entry = p.lookup(row.src)
      if (p.whole) break
      const record = entry?.record
      if (record?.kind === 'wiki' && record.refs.some(r => r.relation === 'proposal' && r.dst === id)) {
        if (keepTarget) {
          const kept = material(p, id)
          requireThat(kept.note.category === 'correction' && record.type === 'decision' && kept.digest === digest, 'CONFLICT', 3)
        } else requireThat(record.review_digest === digest, 'CONFLICT', 3)
        return { wiki_id: record.id, status: 'approved' }
      }
    }
    if (!p.whole) {
      const {note,refs,digest:actual,body,missing} = material(p,id)
      const taskEntries = sealedTaskEntries(p, note.task_id, 'knowledge')
      if (taskEntries && !p.whole) {
        requireThat(actual === digest && !missing.length && (!keepTarget || note.category === 'correction'),'CONFLICT',3)
        const {byId,rejectedIds} = groups(p,note.task_id,taskEntries)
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
    }
  }
  const entries = p.reviewEntries()
  // A published correction has already superseded its target, including on INDEX_PENDING.
  for (const {record} of entries) {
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
  const {byId,rejectedIds} = groups(p,note.task_id,entries)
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
  let entries: Entry[]
  const sealedTask = sealedTaskEntries(p, note.task_id, 'knowledge')
  if (sealedTask && !p.whole) {
    const propWikis = cachedStmt(p.db, "SELECT src FROM refs WHERE dst=? AND relation='proposal'").all(id) as Array<{ src: string }>
    for (const row of propWikis) {
      const w = p.lookup(row.src)?.record
      if (w?.kind === 'wiki' && w.refs.some(r => r.relation === 'proposal' && r.dst === id)) {
        requireThat(false, 'CONFLICT', 3)
      }
    }
    entries = p.whole ? p.reviewEntries() : sealedTask
  } else {
    entries = p.reviewEntries()
    for (const {record} of entries) {
      if (record.kind === 'wiki' && record.refs.some(r => r.relation === 'proposal' && r.dst === id)) {
        requireThat(false, 'CONFLICT', 3)
      }
    }
  }
  const {byId} = groups(p, note.task_id, entries)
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
  const {byId, rejectedIds} = groups(p, note.task_id, sealedTaskEntries(p, note.task_id, 'knowledge') ?? p.entries.values())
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
