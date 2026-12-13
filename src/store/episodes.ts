import { z } from 'zod'
import { propose } from '../domain/knowledge.js'
import { hash, inputDigest, requestId, requireThat, uuid } from '../domain/records.js'
import { clearText, task, type SessionEvent } from '../domain/session.js'
import type { Binding } from './bindings.js'
import { verifySource, withProject, type Project } from './project.js'
import { load, state, transaction, valid } from './session-index.js'
import { episodeId, indexEpisode, indexLinks, localFile, noteRequest, readLinks, selection, type Links, type Part } from './session-links.js'

const version='1'
const candidate=z.strictObject({
  kind:z.enum(['decision','lesson','correction']),claim:z.string().min(1).max(1600).refine(clearText),
  target_id:uuid.optional()
})
const request=z.strictObject({
  ranges:z.array(selection).max(128).default([]),
  evidence_ids:z.array(uuid).max(12).default([]),candidate:candidate.optional()
})
type Input=z.infer<typeof request>
const normalize=(s:string)=>s.normalize('NFKC').trim().replace(/\s+/g,' ')
const partKey=(r:Part)=>[r.segment_id,r.first_seq,r.last_seq].join(':')
const json=(data:unknown)=>JSON.stringify(data)+'\n'

function record(p:Project,id:string) {
  const entry=p.entries.get(id)
  if (entry) return entry
  const row=p.db.prepare('SELECT relative_path,digest FROM docs WHERE id=?').get(id)
  requireThat(row,'INVALID_REFERENCE')
  const verified=verifySource(p.root,p.binding.project_id,String(row.relative_path),String(row.digest))
  valid(verified.record.id===id)
  return verified
}

export function evidence(p:Project,name:string,id:string) {
  const {record:r,digest}=record(p,id)
  requireThat(r.kind==='evidence' && r.task_id===name && r.producer==='moonmem','INVALID_REFERENCE')
  return {id,digest,observed:r.observed,at:r.observed_at}
}

function events(p:Project,r:Part,name:string) {
  const s=state(p,r.session_key)
  valid(s && !s.excluded && !s.dirty && r.last_seq<s.count)
  const rows=load(p,r.session_key,r.segment_id,r.expected_digest).rows.map(row=>row.event)
    .filter(e=>e.seq>=r.first_seq && e.seq<=r.last_seq)
  valid(rows.length===r.last_seq-r.first_seq+1 && rows.every((e,i)=>e.seq===r.first_seq+i))
  requireThat(rows.every(e=>!e.task_id || e.task_id===name),'TASK_MISMATCH',3)
  return rows
}

function parts(p:Project,r:z.infer<typeof selection>) {
  requireThat(r.first_seq<=r.last_seq)
  const rows=p.db.prepare(`SELECT e.segment_id,min(seq) first,max(seq) last,s.digest
    FROM session_events e JOIN session_segments s USING(segment_id,session_key,host)
    WHERE e.session_key=? AND seq BETWEEN ? AND ? GROUP BY e.segment_id ORDER BY first`)
    .all(r.session_key,r.first_seq,r.last_seq)
  let next=r.first_seq
  const result=rows.map(row=>{
    valid(next===row.first)
    next=Number(row.last)+1
    // Match the persisted link schema so a rebuild reproduces the original bytes.
    return {session_key:r.session_key,first_seq:Number(row.first),last_seq:Number(row.last),
      segment_id:String(row.segment_id),expected_digest:String(row.digest)}
  })
  valid(next===r.last_seq+1)
  return result
}

function summarize(rows:SessionEvent[]) {
  const clear=rows.filter(e=>e.masking==='clear' && e.body && (e.role==='user'||e.role==='assistant'))
  const tagged=(pattern:RegExp)=>clear.flatMap(e=>e.body!.split('\n'))
    .filter(line=>pattern.test(line)).map(line=>line.slice(0,320))
  return {goal:clear.find(e=>e.role==='user')?.body?.slice(0,320)??null,
    changes:tagged(/^(?:변경|Change)\s*[:：]/i),remaining:tagged(/^(?:남은 일|Next)\s*[:：]/i)}
}

function cached(p:Project,item:Links) {
  const id=item.episode_id
  const raw=localFile(p,'episodes',id)
  if (!raw || hash(raw)!==item.episode_digest) return
  const row=p.db.prepare('SELECT digest FROM episodes WHERE episode_id=?').get(id)
  if (!row || row.digest!==hash(raw)) return
  return JSON.parse(raw)
}

function build(p:Project,item:Links,selected:Map<string,SessionEvent[]>) {
  const {episode_id,project_id,task_id,links}=item
  const old=cached(p,item)
  const checks=new Map<string,ReturnType<typeof evidence>>()
  let processed=0
  const sources=links.map(({notes,evidence:refs,...part})=>{
    for (const ref of refs) {
      const check=checks.get(ref.id)??evidence(p,task_id,ref.id)
      requireThat(check.digest===ref.digest,'CONFLICT',3)
      checks.set(ref.id,check)
    }
    const source={...part,evidence:refs}
    const input_digest=inputDigest('episode range',[version,source])
    const previous=old?.sources.find((r:{input_digest:string})=>r.input_digest===input_digest)
    if (previous) {
      valid(p.db.prepare('SELECT digest FROM session_segments WHERE segment_id=? AND session_key=?')
        .get(part.segment_id,part.session_key)?.digest===part.expected_digest)
      return previous
    }
    processed++
    const rows=selected.get(partKey(part))??events(p,part,task_id)
    return {...source,input_digest,...summarize(rows)}
  })
  const attempts=[...checks.values()].sort((a,b)=>a.at.localeCompare(b.at)||a.id.localeCompare(b.id))
  const input_digest=inputDigest('episode inputs',[version,sources.map(r=>r.input_digest)])
  const data={schema_version:1,project_id,episode_id,task_id,extractor_version:version,input_digest,sources,
    evidence_ids:attempts.map(e=>e.id),attempts,failures:attempts.filter(e=>e.observed==='failed'),
    result:attempts.at(-1)?.observed??null}
  return {data,processed,changed:old?.input_digest!==input_digest}
}

function proposal(p:Project,item:Links,input:Input,selected:Map<string,SessionEvent[]>) {
  const c=input.candidate
  if (!c) return
  const {task_id,project_id}=item
  const refs=input.evidence_ids.map(id=>evidence(p,task_id,id))
  requireThat((c.kind==='correction')===(c.target_id!==undefined))
  if (c.kind==='decision') {
    const rows=[...selected.values()].flat()
    requireThat(rows.length===1 && rows[0]!.role==='user' && rows[0]!.masking==='clear' &&
      rows[0]!.body && !rows[0]!.parent_session_key,'INVALID_REFERENCE')
  } else if (c.kind==='lesson') {
    requireThat(refs.some(f=>f.observed==='failed' && refs.some(s=>s.observed==='passed' && s.at>f.at)),
      'INVALID_REFERENCE')
  } else {
    const target=record(p,c.target_id!)
    requireThat(refs.length && target.record.kind==='wiki' && target.record.task_id===task_id &&
      !p.db.prepare("SELECT 1 FROM refs WHERE relation='supersedes' AND dst=?").get(c.target_id!),'INVALID_REFERENCE')
  }
  const matches=p.db.prepare(`SELECT id FROM docs WHERE kind IN ('note','wiki')
    ORDER BY kind DESC,id`).all()
  for (const row of matches) {
    const r=record(p,String(row.id)).record
    if (normalize(r.summary)===normalize(c.claim)) return {duplicate:r.id}
  }
  const links=item.links.filter(r=>selected.has(partKey(r)))
  const request_id=noteRequest(item.episode_id,links,c.claim,c.kind,c.target_id,input.evidence_ids)
  const data={...c,task_id,request_id,evidence_ids:input.evidence_ids,
    basis:c.kind==='decision'?'user_statement':'observed'}
  const id=requestId(project_id,'memory_propose',request_id)
  for (const link of links) if (!link.notes.includes(id)) link.notes.push(id)
  return {id,data}
}

function plan(p:Project,name:string,input:Input,apply?:string) {
  const episode_id=episodeId(p,name)
  const prior=readLinks(p,episode_id)
  const before=json(prior??null)
  const item:Links=prior??{schema_version:1,episode_id,project_id:p.binding.project_id,task_id:name,links:[]}
  const selected=new Map<string,SessionEvent[]>()
  requireThat(input.ranges.length || (prior && !input.candidate && !input.evidence_ids.length))
  for (const part of input.ranges.flatMap(range=>parts(p,range))) {
    const rows=events(p,part,name)
    const other=p.db.prepare(`SELECT 1 FROM session_refs WHERE owner_kind='episode' AND owner_id<>?
      AND segment_id=? AND last_seq>=? AND first_seq<=?`).get(episode_id,part.segment_id,part.first_seq,part.last_seq)
    requireThat(!other,'TASK_MISMATCH',3)
    const key=partKey(part)
    selected.set(key,rows)
    let link=item.links.find(r=>partKey(r)===key)
    if (!link) {
      link={...part,evidence:[],notes:[]}
      item.links.push(link)
    }
    valid(link.expected_digest===part.expected_digest)
    for (const id of new Set([...input.evidence_ids,...rows.flatMap(e=>e.evidence_id?[e.evidence_id]:[])])) {
      const {digest}=evidence(p,name,id)
      if (!link.evidence.some(e=>e.id===id)) link.evidence.push({id,digest})
    }
  }
  const candidate=proposal(p,item,input,selected)
  const hasEvidence=item.links.some(r=>r.evidence.length)
  requireThat(hasEvidence || input.candidate?.kind==='decision' || !input.ranges.length,'INVALID_REFERENCE')
  const result=hasEvidence?build(p,item,selected):undefined
  if (result?.changed) item.episode_digest=hash(json(result.data))
  const target=input.candidate?.target_id
  const digest=inputDigest('derive',[p.root,p.binding.binding_id,input,before,item,candidate,result?.data,
    target && record(p,target).digest])
  const report={digest,project_id:item.project_id,task_id:name,episode_id:result?.data.episode_id,processed:result?.processed??0,
    evidence_ids:result?.data.evidence_ids,proposal_id:candidate?.id,duplicate:candidate?.duplicate}
  if (apply===undefined) return {status:'preview',...report}
  requireThat(apply===digest,'CONFLICT',3)
  if (before!==json(item)) localFile(p,'session-links',episode_id,json(item))
  indexLinks(p,item)
  if (result?.changed) {
    const raw=json(result.data)
    localFile(p,'episodes',episode_id,raw)
    indexEpisode(p,item,raw)
  }
  if (candidate?.data) propose(p,candidate.data,'moonmem-session')
  return {status:candidate?.data?'pending_review':'derived',...report}
}

export function derive(binding:Binding,name:string,data:unknown,apply?:string) {
  const parsed=request.safeParse(data)
  requireThat(task.safeParse(name).success && clearText(name) && parsed.success)
  const input=parsed.data
  input.evidence_ids=[...new Set(input.evidence_ids)].sort()
  if (apply===undefined) return transaction(binding,false,p=>plan(p,name,input))
  if (!input.candidate) return transaction(binding,true,p=>plan(p,name,input,apply))
  return withProject(binding,p=>plan(p,name,input,apply))
}

export function episode(p:Project,name:string) {
  const id=episodeId(p,name)
  const item=readLinks(p,id)
  const data=item && cached(p,item)
  requireThat(data && data.task_id===name && data.project_id===p.binding.project_id,'INVALID_REFERENCE')
  for (const source of data.sources) {
    events(p,source,name)
    for (const ref of source.evidence) valid(evidence(p,name,ref.id).digest===ref.digest)
  }
  return data
}

export function episodeSummary(p:Project,name:string) {
  const id=episodeId(p,name)
  const item=readLinks(p,id)
  const data=item && cached(p,item)
  requireThat(item && data && data.task_id===name && data.project_id===p.binding.project_id &&
    data.extractor_version===version,'INVALID_REFERENCE')
  const latest:{id:string,observed:string,digest:string}[]=data.attempts.slice(-3)
  const checks=latest.map(({id,digest,observed})=>{
    const check=evidence(p,name,id)
    valid(check.digest===digest && check.observed===observed)
    return {id,observed}
  })
  const source_ids=new Set<string>()
  for (const check of checks) {
    const link=item.links.find(r=>r.evidence.some(e=>e.id===check.id))
    valid(link)
    events(p,link,name)
    source_ids.add(link.segment_id)
  }
  valid(checks.length && checks.at(-1)?.observed===data.result)
  return {schema_version:1,episode_id:id,task_id:name,result:data.result,checks,
    source_ids:[...source_ids],truncated:data.attempts.length>3 || item.links.length>source_ids.size}
}
