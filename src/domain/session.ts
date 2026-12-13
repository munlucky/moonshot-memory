import { z } from 'zod'
import { hash, inputDigest, requireThat, uuid } from './records.js'

export const key = z.string().regex(/^[a-f0-9]{64}$/)
export const host = z.enum(['codex','claude','agy','qwen'])
const role = z.enum(['user','assistant','tool','subagent','summary','quote','resume','system','reasoning'])
const opaque = z.string().min(1).max(512)
const time = z.iso.datetime({offset:true})
const position = z.number().int().nonnegative()
const status = z.enum(['started','passed','failed','cancelled','unknown'])
const mask = z.strictObject({type:z.enum(['credential','personal','protected','unclassified','private','oversize']),
  start:position,end:position})
const tool = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.:-]{0,79}$/)
export const task = z.string().regex(/^[\p{L}\p{N}_.:-]{1,128}$/u)

// Adapters supply verified attribution and only complete events. Raw fields are
// deliberately stripped here, including tool input, output and attachments.
const source = z.object({
  project_id:uuid, role, observed_at:time, event_id:opaque.optional(),
  parent_event_id:opaque.optional(), parent_ordinal:position.optional(),
  parent_session_id:opaque.optional(), task_id:z.string().optional(),
  visibility:z.enum(['public','private','protected']).optional(),
  body:z.string().optional(), tool_name:z.string().optional(), status:status.optional(),
  evidence_id:uuid.optional()
})
export const cursor = z.strictObject({
  format:z.enum(['jsonl','zstd','db']), position, fingerprint:key
})

// Only seekable JSONL has byte positions. The caller advances the checkpoint
// only after all complete lines in this window have been accounted for.
export function completeJsonl(bytes:Buffer,prior?:z.infer<typeof cursor>) {
  const start=prior?.position??0
  const fingerprint=(end:number)=>hash(bytes.subarray(Math.max(0,end-4096),end))
  if (prior) requireThat(prior.format==='jsonl' && start<=bytes.length &&
    (!start || bytes[start-1]===10) && prior.fingerprint===fingerprint(start),'SOURCE_CHANGED',3)
  const end=bytes.lastIndexOf(10)+1
  return {complete:bytes.subarray(start,end),pending:bytes.length-end,
    cursor:{format:'jsonl' as const,position:end,fingerprint:fingerprint(end)}}
}
export const batch = z.object({
  project_id:uuid, host, session_id:opaque, start:position, previous:key.optional(),
  cursor, events:z.array(source).min(1)
})
export type SessionBatch = z.input<typeof batch>
export const stored = z.strictObject({
  kind:z.literal('session_segment'),schema_version:z.literal(1),project_id:uuid,
  host,session_key:key,segment_id:key,event_key:key,seq:position,ordinal:position,
  role,observed_at:time,collected_at:time,task_id:task.optional(),
  parent_session_key:key.optional(),parent_event_key:key.optional(),
  masking:z.enum(['clear','masked','held','metadata']),masks:z.array(mask),
  body:z.string().optional(),tool_name:tool.optional(),status:status.optional(),
  evidence_id:uuid.optional()
})
export type SessionEvent = z.infer<typeof stored>

export function localKey(project:string, origin:string, id:string) {
  return inputDigest('session',[project,origin,id])
}
const eventKey = (session:string,id:string|undefined,ordinal:number) =>
  inputDigest('session-event',[session,id===undefined ? ['local',ordinal] : ['host',id]])

const personal = /[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}|(?:\+82[- .]?)?0?1[016789][- .]?\d{3,4}[- .]?\d{4}|\d{6}[- ]?[1-8]\d{6}|(?:\d[ -]?){13,19}|(?:[A-Z]:[\\/]|\/)(?:users|home)[\\/][^\s]+/gi
const credential = /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{4,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|\bBearer\s+[^\s"']+|\b[a-z]+:\/\/[^\s/]+:[^\s/]+@/gi
const hold = /(?:private[ _-]?key|password|passwd|secret|token|api[ _-]?key|authorization|cookie|credential|비밀|인증값|인증키|토큰|주민등록|개인정보|상담\s*원문|비공개\s*원고|시험\s*문항|hidden instructions|chain.of.thought|system prompt|<think>|[\w+/=-]{40,}|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\u2060-\u206f])/i
function safeMetadata(value:string) {
  return !hold.test(value) && !value.match(credential) && !value.match(personal)
}
function select(e:z.infer<typeof source>) {
  const masks:z.infer<typeof mask>[]=[]
  const held=(type:z.infer<typeof mask>['type'])=>({
    masking:'held' as const,masks:[{type,start:0,end:e.body?.length ?? 0}]
  })
  if (e.role==='reasoning'||e.role==='system'||e.visibility==='private') return held('private')
  if (e.visibility==='protected') return held('protected')
  if (e.role==='tool') {
    if (!tool.safeParse(e.tool_name).success || !safeMetadata(e.tool_name!)) return held('unclassified')
    return {masking:'metadata' as const,masks,tool_name:e.tool_name,status:e.status,evidence_id:e.evidence_id}
  }
  if (e.visibility!=='public'||!e.body) return held('unclassified')
  if (Buffer.byteLength(e.body)>96*1024) return held('oversize')
  if (hold.test(e.body.normalize('NFKC'))) return held('protected')
  for (const [type,pattern] of [['credential',credential],['personal',personal]] as const) {
    for (const m of e.body.matchAll(pattern)) masks.push({type,start:m.index,end:m.index+m[0].length})
  }
  let body='', end=0
  for (const m of masks.sort((a,b)=>a.start-b.start)) {
    if (m.start<end) return held('protected')
    body+=e.body.slice(end,m.start)+'[redacted]'
    end=m.end
  }
  body+=e.body.slice(end)
  if (masks.length>256 || !safeMetadata(body.normalize('NFKC'))) return held('protected')
  return {masking:masks.length?'masked' as const:'clear' as const,masks,body}
}

export function selectEvents(project:string, input:SessionBatch) {
  const parsed=batch.safeParse(input)
  requireThat(parsed.success)
  const b=parsed.data
  requireThat(b.project_id===project && b.events.every(e=>e.project_id===project),'UNBOUND',3)
  const session_key=localKey(project,b.host,b.session_id)
  const events=b.events.map((e,i)=>{
    const ordinal=b.start+i
    const parent_session_key=e.parent_session_id ? localKey(project,b.host,e.parent_session_id) : undefined
    const parent_event_key=e.parent_event_id!==undefined || e.parent_ordinal!==undefined ?
      eventKey(parent_session_key??session_key,e.parent_event_id,e.parent_ordinal??0) : undefined
    const task_id=task.safeParse(e.task_id).success && safeMetadata(e.task_id!) ? e.task_id : undefined
    return {kind:'session_segment' as const,schema_version:1 as const,project_id:project,
      host:b.host,session_key,event_key:eventKey(session_key,e.event_id,ordinal),ordinal,
      role:e.role,observed_at:e.observed_at,parent_session_key,parent_event_key,task_id,...select(e)}
  })
  return {session_key,host:b.host,events,start:b.start,previous:b.previous,cursor:b.cursor}
}

// The segment identity covers every field except the self-reference.
export function segmentKey(events:Omit<SessionEvent,'segment_id'>[]) {
  return inputDigest('segment',events.map(e=>({...e,segment_id:undefined})))
}

export function clearText(body:string) {
  return !!body.trim() && safeMetadata(body) && safeMetadata(body.normalize('NFKC'))
}
