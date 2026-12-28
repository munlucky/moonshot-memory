import { localExtraction } from '../../store/extraction-source.js'
import { z } from '../../domain/z.js'
import { handoffDigest, hash, inputDigest, requestId, requireThat, reviewDigest, schema, uuid,
  type Check, type Handoff, type RecordV1, type Wiki } from '../../domain/records.js'
import { hasValue, safeAll } from '../../domain/screen.js'
import { encode, type Project } from '../../store/project.js'

export type Shared = Check | Handoff | Wiki
const sha = z.string().regex(/^[a-f0-9]{64}$/)
export const manifestSchema = z.strictObject({
  schema_version:z.literal(1), project_id:uuid, packet_id:uuid,
  records:z.array(z.strictObject({id:uuid,path:z.string(),sha256:sha})).min(1),
  missing_source_ids:z.array(uuid)
})
export type Manifest = z.infer<typeof manifestSchema>
export const relativeFile = (r: Shared) => 'records/' + r.id + (r.kind === 'wiki' ? '.md' : '.json')

// Free text remains visible in the preview. Values were replaced before this point, so a packet
// that still holds one was not made here. Absolute paths mean nothing on another computer.
function checkText(text: string) {
  requireThat(!hasValue(text) && !/(?:^|[\s"'=(])(?:[a-z]:[\\/]|\/|\\\\|~[\\/])/i.test(text),'UNSAFE_CONTENT')
}

export function shared(r: RecordV1): asserts r is Shared {
  requireThat(r.producer === 'moonmem-share' && !r.session_id,'INVALID_PACKET')
  requireThat(!('event' in r) && !('topics' in r) && !('command_digest' in r) && !('basis' in r),'INVALID_PACKET')
  checkText(r.task_id)
  checkText(r.summary)
  if (r.kind === 'evidence') {
    requireThat(r.source === 'check' && !r.watched.length && !r.environment_digest,'INVALID_PACKET')
    checkText(r.label)
  } else if (r.kind === 'handoff') {
    requireThat(!('goal' in r) && !('plan' in r),'INVALID_PACKET')
    requireThat(/^share-[a-f0-9]{64}$/.test(r.request_id),'INVALID_PACKET')
    for (const text of [r.progress,r.next_action,...r.failed_attempts]) checkText(text)
  } else {
    requireThat(r.kind === 'wiki' && r.verified.length === 1 && r.verified[0]!.by === 'user','INVALID_PACKET')
    checkText(r.body)
  }
}

export function manifest(project_id:string, records:Shared[]): Manifest {
  const ids = new Set(records.map(r=>r.id))
  requireThat(ids.size === records.length,'CONFLICT',3)
  const missing = new Set<string>()
  const items = records.map(r=>{
    for (const ref of r.refs) if (ref.relation === 'evidence' && !ids.has(ref.dst)) missing.add(ref.dst)
    return {id:r.id,path:relativeFile(r),sha256:hash(encode(r))}
  }).sort((a,b)=>a.id < b.id ? -1 : 1)
  const missing_source_ids = [...missing].sort()
  const packet_id = requestId(project_id,'packet',inputDigest('manifest',[items,missing_source_ids]))
  return {schema_version:1,project_id,packet_id,records:items,missing_source_ids}
}

export function prepare(p: Project, ids: string[]) {
  requireThat(ids.length && ids.every(id=>uuid.safeParse(id).success))
  const project = p.binding.project_id
  const selected = new Set(ids)
  const mapped = new Map<string,Shared>()
  const visiting = new Set<string>()
  function projectRecord(id: string): Shared {
    const existing = mapped.get(id)
    if (existing) return existing
    const saved = p.entries.get(id)?.record
    requireThat(saved && (saved.kind === 'wiki' || saved.kind === 'handoff' ||
      (saved.kind === 'evidence' && saved.source === 'check')),'INVALID_REFERENCE')
    requireThat(saved.kind!=='wiki' || !localExtraction(p,saved),'UNSAFE_CONTENT')
    const r = safeAll(saved)
    requireThat(r.producer!=='moonmem-session','UNSAFE_CONTENT')
    requireThat(!visiting.has(id),'INVALID_REFERENCE')
    visiting.add(id)
    const refs = r.refs.map(ref=>{
      if (!selected.has(ref.dst)) return ref
      const target = projectRecord(ref.dst)
      requireThat(ref.expected_digest === p.entries.get(ref.dst)?.digest,'CONFLICT',3)
      return {...ref,dst:target.id,expected_digest:hash(encode(target))}
    })
    const common = {schema_version:1,project_id:project,task_id:r.task_id,producer:'moonmem-share',
      summary:r.summary,recorded_at:r.recorded_at,refs}
    const key = inputDigest('share',[id,refs])
    const derived = requestId(project,'share',key)
    const request_id = 'share-' + key
    let value
    if (r.kind === 'handoff') {
      value = {...common,id:requestId(project,'memory_handoff',request_id),kind:r.kind,request_id,
        input_digest:handoffDigest({...r,event:undefined,topics:undefined,goal:undefined,plan:undefined,request_id,refs}),progress:r.progress,next_action:r.next_action,
        failed_attempts:r.failed_attempts}
    } else if (r.kind === 'wiki') {
      value = {...common,id:derived,kind:r.kind,title:r.title,body:r.body,type:r.type,
        verified:[{by:'user',at:r.verified[0]!.at}],review_digest:reviewDigest(refs,r.body)}
    } else {
      value = {...common,id:derived,kind:r.kind,source:'check',observed:r.observed,exit_code:r.exit_code,
        observed_at:r.observed_at,label:r.label,watched:[]}
    }
    const result = schema.parse(value)
    shared(result)
    mapped.set(id,result)
    visiting.delete(id)
    return result
  }
  const records = [...selected].sort().map(projectRecord)
  const info = manifest(project,records)
  return {info,records,digest:inputDigest('export',info)}
}
