import { episodeId, noteRequest, readLinks } from '../store/session-links.js'
import { load, state } from '../store/session-index.js'
import { metadata, type Context, base, inputDigest, requestId, requireThat, reviewDigest, validator,
  type Note, type Wiki } from './records.js'
import type { Project } from '../store/project.js'

const tool = 'memory_propose'
const validate = validator<Context & {
  request_id:string, task_id:string, kind:Note['category'], claim:string,
  basis:Note['basis'], evidence_ids:string[], target_id?:string
}>(tool)

function origins(p:Project,note:Note) {
  if (note.producer!=='moonmem-session') return
  const links=readLinks(p,episodeId(p,note.task_id))?.links.filter(r=>r.notes.includes(note.id))??[]
  return links.map(({notes,evidence,...part})=>part)
}

function missing(p: Project, note: Note) {
  const gaps: string[] = []
  const sources=origins(p,note)
  if (sources) {
    try {
      const expected=noteRequest(episodeId(p,note.task_id),sources,note.claim,note.category,note.target_id,
        note.refs.map(ref=>ref.dst))
      if (!sources.length || expected!==note.request_id || sources.some(r=>{
        const s=state(p,r.session_key)
        return !s || s.excluded || s.dirty ||
          !load(p,r.session_key,r.segment_id,r.expected_digest).rows.some(row=>row.event.seq===r.last_seq)
      })) gaps.push('세션 출처')
    } catch {gaps.push('세션 출처')}
  }
  if (note.basis === 'hypothesis') gaps.push('가설 검증')
  const observed = new Set<string>()
  for (const ref of note.refs) {
    const e = p.entries.get(ref.dst)
    if (e?.record.kind !== 'evidence' || e.digest !== ref.expected_digest) gaps.push(ref.dst)
    else observed.add(e.record.observed)
  }
  if (note.category === 'lesson') {
    if (!observed.has('failed')) gaps.push('실패 근거')
    if (!observed.has('passed')) gaps.push('재검사 성공 근거')
  } else if (!note.refs.length && (note.basis !== 'user_statement' || note.category === 'correction')) {
    gaps.push('정정 또는 결정 근거')
  }
  return gaps
}

export function propose(p: Project, data: unknown, producer:'moonmem'|'moonmem-session'='moonmem') {
  const input = validate(data)
  const id = requestId(p.binding.project_id, tool, input.request_id)
  const digest = inputDigest(tool,input)
  let note = p.entries.get(id)?.record
  if (note) {
    requireThat(note.kind === 'note' && note.input_digest === digest, 'CONFLICT', 3)
  } else {
    const {request_id, task_id, basis, claim, target_id, kind:category} = input
    if (target_id) {
      requireThat(p.entries.get(target_id)?.record.kind === 'wiki','INVALID_REFERENCE')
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

function material(p: Project, id: string) {
  const entry = p.entries.get(id)
  requireThat(entry?.record.kind === 'note','INVALID_REFERENCE')
  const note = entry.record
  const refs: Wiki['refs'] = [{relation:'proposal',dst:id,expected_digest:entry.digest}]
  const evidence = note.refs.map(ref => {
    const e = p.entries.get(ref.dst)
    refs.push({...ref,expected_digest:e?.digest})
    return e?.record.kind === 'evidence' ?
      {id:ref.dst,summary:e.record.summary,observed:e.record.observed,at:e.record.observed_at} :
      {id:ref.dst,unavailable:true}
  })
  const target = note.target_id && p.entries.get(note.target_id)
  if (note.target_id) {
    requireThat(target && target.record.kind === 'wiki' && !p.superseded.has(note.target_id),'CONFLICT',3)
    if (note.category === 'correction')
      refs.push({relation:'supersedes',dst:note.target_id,expected_digest:target.digest})
  }
  const before = target && target.record.kind === 'wiki' ? target.record.body : ''
  const body = note.claim.replace(/\r\n?/g,'\n')
  const digest = reviewDigest(refs,body,note)
  return {note,refs,digest,before,body,evidence,missing:missing(p,note)}
}

export function review(p: Project, id: string) {
  const {note,refs,digest,before,body,evidence,missing} = material(p,id)
  const terms = new Set([body,...(note.topics ?? [])].join(' ').normalize().split(/\s+/).filter(Boolean))
  const related = []
  for (const {record:r} of p.entries.values()) {
    if (r.id === id || (r.kind !== 'wiki' && r.kind !== 'note' && r.kind !== 'evidence')) continue
    if (r.task_id === note.task_id || [r.summary,...('topics' in r ? r.topics ?? [] : [])].join(' ').normalize().split(/\s+/).some(t => terms.has(t))) {
      related.push({id:r.id,kind:r.kind,review:p.review(r),summary:r.summary})
    }
  }
  return {proposal_id:id,task_id:note.task_id,...metadata(note),category:note.category,basis:note.basis,target_id:note.target_id,
    sources:origins(p,note),diff:{before,after:body},refs,evidence,related,missing,digest}
}

export function reviewTask(p: Project, task_id:string) {
  requireThat(task_id && [...task_id].length<=128)
  const records = [...p.entries.values()].map(e=>e.record).filter(r=>r.task_id===task_id)
    .sort((a,b)=>a.recorded_at.localeCompare(b.recorded_at) || a.id.localeCompare(b.id))
  const approved = new Set(records.flatMap(r=>r.kind==='wiki'
    ? r.refs.filter(ref=>ref.relation==='proposal').map(ref=>ref.dst) : []))
  const events = records.map(r=>({
    id:r.id,kind:r.kind,at:r.recorded_at,summary:r.summary,refs:r.refs,review:p.review(r),
    session_id:r.session_id,...('event' in r && metadata(r)),
    ...('run_id' in r && {run_id:r.run_id}),
    ...(r.kind==='evidence' && {source:r.source,observed:r.observed}),
    ...(r.kind==='handoff' && {failed_attempts:r.failed_attempts,next_action:r.next_action}),
    ...(r.kind==='note' && {basis:r.basis,category:r.category,target_id:r.target_id}),
    ...(r.kind==='wiki' && {category:r.type})
  }))
  const pending = records.filter(r=>r.kind==='note' && !approved.has(r.id)).map(r=>r.id)
  return {project_id:p.binding.project_id,task_id,events,pending}
}

export function approve(p: Project, id: string, digest: string) {
  // A published correction has already superseded its target, including on INDEX_PENDING.
  for (const {record} of p.entries.values()) {
    if (record.kind === 'wiki' && record.refs.some(r => r.relation === 'proposal' && r.dst === id)) {
      requireThat(record.review_digest === digest,'CONFLICT',3)
      return {wiki_id:record.id,status:'approved'}
    }
  }
  const {note,refs,digest:actual,body,missing} = material(p,id)
  requireThat(actual === digest && !missing.length,'CONFLICT',3)
  const record = base(p.binding.project_id,note.task_id,body)
  p.save({...record,...(note.producer==='moonmem-session' && {producer:note.producer}),kind:'wiki',...metadata(note),
    ...(note.event || note.topics ? {basis:note.basis} : {}),type:note.category,title:body,body,refs,
    review_digest:digest,verified:[{by:'user',at:record.recorded_at}]})
  return {wiki_id:record.id,status:'approved'}
}
