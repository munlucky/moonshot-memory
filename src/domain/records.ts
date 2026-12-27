import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { snapshotFields, relayFields } from './relay.js'
import { Ajv2020 } from 'ajv/dist/2020.js'

export class Fault extends Error {
  constructor(public code: string, public exit = 2, public record_id?: string, public detail?: string) {
    super(code)
  }
}
// What failed underneath, without the message: that can hold a path or what the user said.
export function errorKind(error: unknown) {
  const {name, code, syscall, errcode} = error as {name?: unknown, code?: unknown, syscall?: unknown, errcode?: unknown}
  return [name, code, syscall, errcode].filter(v => typeof v === 'number' || typeof v === 'string' && /^\w{1,40}$/.test(v)).join('/')
}
export function requireThat(value: unknown, code = 'INVALID_INPUT', exit = 2): asserts value {
  if (!value) throw new Fault(code, exit)
}
export const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const text = (max = 1600) => z.string().min(1).refine(s => [...s].length <= max)
const time = z.iso.datetime({ precision: 3 })
const ref = z.strictObject({
  relation: z.enum(['previous','evidence','closes','proposal','supersedes']), dst: uuid, expected_digest: digest.optional()
})
const common = {
  schema_version: z.literal(1), project_id: uuid, id: uuid, task_id: text(128),
  recorded_at: time, producer: text(), summary: text(), refs: z.array(ref),
  session_id: text(128).optional()
}
const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/)
export const context = z.strictObject({
  event:z.strictObject({host:z.enum(['codex','claude','agy','qwen']),
    session_id:identifier,event_id:identifier}).optional(),
  topics:z.array(text(64).regex(/\S/)).min(1).max(8).refine(v=>new Set(v).size===v.length).optional()
})
export type Context = z.infer<typeof context>
export function metadata(value:Context) {
  return {event:value.event,topics:value.topics}
}
export function sessionKey(r:RecordV1) {
  return 'event' in r && r.event ? JSON.stringify([r.event.host,r.event.session_id]) : r.session_id
}
const check = z.strictObject({
  ...context.shape, command_digest:digest.optional(),
  ...common, kind: z.literal('evidence'), source: z.literal('check'), label: text(),
  observed_at: time, observed: z.enum(['passed','failed']), exit_code: z.number().int(),
  watched: z.array(z.strictObject({ path: text(), sha256: digest })),
  environment_digest: digest.optional()
})
const relay = z.strictObject({...common,kind:z.literal('evidence'),...relayFields})
const snapshot = z.strictObject({...common,kind:z.literal('relay_snapshot'),...snapshotFields})
export type Snapshot = z.infer<typeof snapshot>
export type RelayCheck = z.infer<typeof relay>
const handoff = z.strictObject({
  ...context.shape,
  ...common, kind: z.literal('handoff'), request_id: text(128), input_digest: digest,
  progress: text(), next_action: text(), failed_attempts: z.array(text()).max(12),
  goal: text().optional(), plan: z.array(text(400)).min(1).max(12).optional()
})
export function handoffDigest(r: z.infer<typeof handoff>) {
  const {request_id,task_id,progress,next_action,failed_attempts,goal,plan,refs} = r
  return inputDigest('memory_handoff',{...metadata(r),request_id,task_id,progress,next_action,failed_attempts,
    ...(goal!==undefined && {goal}),...(plan!==undefined && {plan}),
    evidence_ids:refs.filter(x=>x.relation==='evidence').map(x=>x.dst),
    previous_id:refs.find(x=>x.relation==='previous')?.dst})
}
const category = z.enum(['lesson','decision','preference','correction'])
const note = z.strictObject({
  ...context.shape,
  ...common, kind:z.literal('note'), request_id:text(128), input_digest:digest,
  category, basis:z.enum(['observed','user_statement','hypothesis']), claim:text(), target_id:uuid.optional()
})
const wiki = z.strictObject({
  basis:note.shape.basis.optional(),
  ...context.shape,
  ...common, kind:z.literal('wiki'), type:category, title:text(), body:z.string().min(1),
  verified:z.array(z.strictObject({by:text(), at:time})).min(1), review_digest:digest
})
export type Note = z.infer<typeof note>
export type Wiki = z.infer<typeof wiki>
export function reviewDigest(refs: Wiki['refs'], body: string, origin:Context & {basis?:Note['basis']} = {}) {
  const extra = origin.event || origin.topics ? [{...metadata(origin),basis:origin.basis}] : []
  return inputDigest('approve', [refs.map(r => [r.relation,r.dst,r.expected_digest]), body,...extra])
}
export const schema = z.union([
  check, relay, snapshot, handoff, note, wiki, z.strictObject({ ...common, kind: z.literal('closure') })
]).superRefine((r, ctx) => {
  const count = (key: string) => r.refs.filter(x => x.relation === key).length
  if (r.kind === 'relay_snapshot') {
    if (count('evidence') !== r.refs.length) ctx.addIssue({code:'custom',message:'invalid snapshot'})
    return
  }
  if (r.kind === 'wiki' || r.kind === 'note') {
    const correction = (r.kind === 'wiki' ? r.type : r.category) === 'correction'
    const valid = r.kind === 'wiki'
      ? count('proposal') === 1 && count('supersedes') === Number(correction) &&
        r.refs.every(x => x.expected_digest) && r.review_digest === reviewDigest(r.refs,r.body,r) &&
        r.title === r.summary && r.summary === r.body
      : !count('proposal') && !count('supersedes') && (!correction || r.target_id) &&
        r.id === requestId(r.project_id,'memory_propose',r.request_id) &&
        r.summary === r.claim && r.input_digest === inputDigest('memory_propose',{
          ...metadata(r),request_id:r.request_id,task_id:r.task_id,kind:r.category,basis:r.basis,
          claim:r.claim,target_id:r.target_id,evidence_ids:r.refs.map(ref=>ref.dst)
        })
    if (!valid || count('evidence') > 12 || count('previous') || count('closes'))
      ctx.addIssue({code:'custom',message:'invalid knowledge record'})
    return
  }
  if (r.kind === 'closure' ? r.refs.length !== 1 || count('closes') !== 1
    : r.kind === 'evidence' ? r.refs.length || (r.source === 'check' &&
      (r.exit_code === 0) !== (r.observed === 'passed'))
    : count('previous') > 1 || count('closes') || count('proposal') || count('supersedes') || count('evidence') > 12 ||
      r.id !== requestId(r.project_id, 'memory_handoff', r.request_id) ||
      r.summary !== r.progress || r.input_digest !== handoffDigest(r)) {
    ctx.addIssue({code: 'custom', message: 'invalid record'})
  }
})
export type RecordV1 = z.infer<typeof schema>
export type Check = z.infer<typeof check>
export type Handoff = z.infer<typeof handoff>
export function base(project_id: string, task_id: string, summary: string, id: string = randomUUID()) {
  return {schema_version: 1 as const, project_id, task_id, id, producer: 'moonmem',
    summary, recorded_at: new Date().toISOString()}
}

export function requestId(project: string, tool: string, key: string) {
  const bytes = createHash('sha1').update(Buffer.from(project.replaceAll('-', ''), 'hex'))
    .update(JSON.stringify([tool, key])).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 15) | 80
  bytes[8] = (bytes[8]! & 63) | 128
  const s = bytes.toString('hex')
  return [s.slice(0,8), s.slice(8,12), s.slice(12,16), s.slice(16,20), s.slice(20)].join('-')
}
export function inputDigest(tool: string, input: unknown) {
  return hash(JSON.stringify([tool, input], (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v))
}

export const catalog = JSON.parse(readFileSync(
  new URL('../../docs/sot/mcp-tools.v1.json', import.meta.url), 'utf8')).tools
const ajv = new Ajv2020({strict: false, ownProperties: true})
export function validator<T>(name: string) {
  const valid = ajv.compile<T>(catalog.find((t: {name: string}) => t.name === name).inputSchema)
  return (value: unknown) => {
    requireThat(valid(value))
    return value
  }
}
