import { createHash, hash as digestOf, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from './z.js'
import { snapshotFields, relayFields } from './relay.js'
import { compile } from './json-schema.js'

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
export const hash = (bytes: string | Buffer) => digestOf('sha256', bytes, 'hex')
// For IDs, digests and fixed-format times. localeCompare gives the same order, but its first call loads the collation tables.
export const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
export const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
function codePointLength(s: string): number {
  let n = s.length
  for (let i = n - 1; i > 0; i--) {
    if ((s.charCodeAt(i) & 0xfc00) === 0xdc00 && (s.charCodeAt(i - 1) & 0xfc00) === 0xd800) {
      n--
      i--
    }
  }
  return n
}
const text = (max = 1600) => z.string().min(1).refine(s => s.length <= max || codePointLength(s) <= max)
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
const closure = z.strictObject({ ...common, kind: z.literal('closure') })
function refineRecord(r: any, ctx: { addIssue(issue: { code: 'custom', message: string }): void }) {
  const count = (key: string) => {
    let n = 0
    for (let i = 0; i < r.refs.length; i++) if (r.refs[i].relation === key) n++
    return n
  }
  if (r.kind === 'relay_snapshot') {
    if (count('evidence') !== r.refs.length) ctx.addIssue({code:'custom',message:'invalid snapshot'})
    return
  }
  if (r.kind === 'wiki' || r.kind === 'note') {
    const correction = (r.kind === 'wiki' ? r.type : r.category) === 'correction'
    const valid = r.kind === 'wiki'
      ? count('proposal') === 1 && count('supersedes') === Number(correction) &&
        r.refs.every((x: { expected_digest?: string }) => x.expected_digest) && r.review_digest === reviewDigest(r.refs,r.body,r) &&
        r.title === r.summary && r.summary === r.body
      : !count('proposal') && !count('supersedes') && (!correction || r.target_id) &&
        r.id === requestId(r.project_id,'memory_propose',r.request_id) &&
        r.summary === r.claim && r.input_digest === inputDigest('memory_propose',{
          ...metadata(r),request_id:r.request_id,task_id:r.task_id,kind:r.category,basis:r.basis,
          claim:r.claim,target_id:r.target_id,evidence_ids:r.refs.map((ref: { dst: string })=>ref.dst)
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
}
export const schema = z.union([
  check, relay, snapshot, handoff, note, wiki, closure
]).superRefine(refineRecord)
const byFolderSchema = {
  wiki: wiki.superRefine(refineRecord),
  notes: note.superRefine(refineRecord),
  handoffs: handoff.superRefine(refineRecord),
  closures: closure.superRefine(refineRecord),
  relay: snapshot.superRefine(refineRecord),
  check: check.superRefine(refineRecord),
  relayCheck: relay.superRefine(refineRecord)
}
export function parseRecordByFolder(folder: string, raw: unknown): RecordV1 {
  switch (folder) {
    case 'wiki': return byFolderSchema.wiki.parse(raw)
    case 'notes': return byFolderSchema.notes.parse(raw)
    case 'handoffs': return byFolderSchema.handoffs.parse(raw)
    case 'closures': return byFolderSchema.closures.parse(raw)
    case 'relay': return byFolderSchema.relay.parse(raw)
    case 'evidence':
      return raw && typeof raw === 'object' && (raw as { source?: unknown }).source === 'relay'
        ? byFolderSchema.relayCheck.parse(raw)
        : byFolderSchema.check.parse(raw)
    default: return schema.parse(raw)
  }
}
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
function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) {
    let out = '['
    for (let i = 0; i < v.length; i++) {
      if (i) out += ','
      let el = v[i]
      if (el !== null && typeof el === 'object' && typeof (el as { toJSON?: unknown }).toJSON === 'function') {
        el = (el as { toJSON(): unknown }).toJSON()
      }
      out += el === undefined || typeof el === 'function' || typeof el === 'symbol' ? 'null' : canonicalJson(el)
    }
    return out + ']'
  }
  if (typeof (v as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((v as { toJSON(): unknown }).toJSON())
  }
  const obj = v as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  let out = '{'
  let first = true
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!
    let val = obj[k]
    if (val !== null && typeof val === 'object' && typeof (val as { toJSON?: unknown }).toJSON === 'function') {
      val = (val as { toJSON(): unknown }).toJSON()
    }
    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue
    if (!first) out += ','
    first = false
    out += JSON.stringify(k) + ':' + canonicalJson(val)
  }
  return out + '}'
}
export function inputDigest(tool: string, input: unknown) {
  return hash(canonicalJson([tool, input]))
}

type Listed = {name:string, inputSchema:Record<string,unknown>, [key:string]:any}
let listed: Listed[]|undefined
const tools = (): Listed[] => listed ??= JSON.parse(readFileSync(
  new URL('../../docs/sot/mcp-tools.v1.json', import.meta.url), 'utf8')).tools
// Most commands check no request against the catalog. The build drops this line where nothing uses it.
export const catalog: any = /* @__PURE__ */ tools()
export function validator<T>(name: string) {
  let valid: ReturnType<typeof compile>|undefined
  return (value: unknown) => {
    valid ??= compile(tools().find(t => t.name === name)!.inputSchema)
    requireThat(valid(value))
    return value as T
  }
}
