import { isAbsolute } from 'node:path'
import { Fault, hash, inputDigest, requireThat } from '../../domain/records.js'
import { localKey, safeMetadata, tool, type ParserContext, type SessionBatch } from '../../domain/session.js'
import { canCollectSibling, classifyPathAttribution, inside, loadBindingHistory, normalizeAttributionPath, uniqueCommits, type Binding } from '../../store/bindings.js'
import { excludedFolder } from '../../store/auto-loop.js'
import { fullObjectId } from '../git/checkout.js'

export type Row=Record<string,unknown>
export type Event=SessionBatch['events'][number]
export function object(value:unknown):Row {
  return value && typeof value==='object' && !Array.isArray(value) ? value as Row : {}
}
export function text(value:unknown) {
  return typeof value==='string' && value.length ? value : undefined
}
export function fields(value:unknown) {
  return Array.isArray(value)?value.map(object):[]
}
export function identifier(value:unknown) {
  const id=text(value)
  requireThat(id && id.length<=512,'MISSING_ID')
  return id
}
export function matchesBindingRoot(cwd:string,root:unknown) {
  return typeof root==='string' && isAbsolute(root) &&
    (root===cwd || normalizeAttributionPath(root)===normalizeAttributionPath(cwd))
}
const faults=new WeakMap<Fault,{cwd:string,commit?:string}>()
export function faultAttribution(error?:Fault) {
  return error && faults.get(error)
}
export function checkRoot(binding:Binding,cwd:unknown,commit?:unknown,accepted?:ReadonlySet<string>) {
  const reason=classifyPathAttribution(binding,cwd)
  // A different checkout can otherwise collect an excluded sibling or deleted folder.
  if (reason!=='MATCHED' && typeof cwd==='string' && isAbsolute(cwd) && excludedFolder(normalizeAttributionPath(cwd)))
    throw new Fault('PROJECT_MISMATCH')
  if (typeof cwd==='string' && (reason==='MATCHED' || canCollectSibling(binding,cwd,reason))) return cwd
  const err=new Fault(reason)
  if (typeof cwd==='string' && cwd.length) {
    let id:string|undefined
    if (reason==='CWD_DELETED_UNKNOWN' && fullObjectId(commit)) {
      const key=normalizeAttributionPath(cwd)
      const history=loadBindingHistory(binding)
      const foreign=[...history.other_roots,...history.other_relay_paths]
      if (!foreign.some(root=>root===key || inside(root,key))) {
        id=commit.toLowerCase()
        if ((accepted??uniqueCommits(binding,[id])).has(id)) return cwd
      }
    }
    faults.set(err,{cwd,commit:id})
  }
  throw err
}

// Hosts put their own text into a message. Only that part is not what the person or the agent said.
const HOST_BLOCK=/<(environment_context|system-reminder|permissions instructions|local-command-caveat|local-command-stdout|command-name|command-message|command-args|developer_instructions|user_instructions|INSTRUCTIONS|codex_internal_context|task-notification|side-sessions-event|ci-monitor-event)(?:\s[^>]*)?>[^]*?(?:<\/\1>|$)/gi
export const withoutHostText=(body:string)=>/^\s*# AGENTS\.md instructions/i.test(body) ? '' : body.replace(HOST_BLOCK,'')
// Earlier releases stored these as messages. An empty record keeps the numbers that knowledge points at.
const PLACE=/^\s*<(?:codex_internal_context|task-notification|side-sessions-event|ci-monitor-event)[\s>]/i
const PART=60_000

export class Transcript {
  readonly events:Event[]=[]
  readonly calls=new Map<string,string>()
  private readonly seen=new Map<string,string>()
  private readonly peers=new Map<string,()=>void>()
  private session?:string
  sessionKey?:string
  private seenComplete=true
  duplicates=0
  ignored=0
  finished=false
  constructor(readonly binding:Binding,readonly host:SessionBatch['host'],seed?:ParserContext,private readonly rooted?:()=>boolean) {
    if (seed) {
      requireThat(seed.host===host,'SOURCE_CHANGED')
      this.sessionKey=seed.session_key
      this.finished=seed.finished
      this.seenComplete=seed.seen_complete
      for (const [k,v] of Object.entries(seed.calls)) this.calls.set(k,v)
      for (const [k,v] of Object.entries(seed.seen??{})) this.seen.set(k,v)
    }
  }

  // Check each distinct cwd once per file and again under the write guard.
  // Never resume past non-local metadata when a file grows.
  root(value:unknown,commit?:unknown,accepted?:ReadonlySet<string>) {
    if (typeof value==='string' && this.peers.has(value)) return value
    // The approval check resolves this same folder, and the run checks again before it uses anything it read.
    if (value===this.binding.root && this.rooted?.()) return this.binding.root
    const cwd=checkRoot(this.binding,value,commit,accepted)
    if (!matchesBindingRoot(this.binding.root,cwd))
      this.peers.set(cwd,()=>checkRoot(this.binding,cwd,commit,accepted))
    return cwd
  }

  identify(id:string) {
    const derived=localKey(this.binding.project_id,this.host,id)
    requireThat(!this.sessionKey || this.sessionKey===derived,'MIXED_SESSION')
    this.session=id
    this.sessionKey=derived
  }

  result(allowEmpty=false) {
    requireThat(this.sessionKey && (allowEmpty || this.session && this.events.length),'NO_PUBLIC_EVENTS')
    return {session_id:this.session,session_key:this.sessionKey,events:this.events,duplicates:this.duplicates,
      ignored:this.ignored,terminal_turn:this.finished,
      recheckRoot:this.peers.size ? ()=>{for (const verify of this.peers.values()) verify()} : undefined}
  }

  snapshot():Pick<ParserContext,'calls'|'seen'|'seen_complete'>|undefined {
    const calls:Record<string,string>={}
    let count=0
    for (const [k,v] of this.calls) {
      if (!tool.safeParse(v).success || !safeMetadata(v)) continue
      if (++count>2048) return undefined
      calls[k]=v
    }
    const seen_complete=this.seenComplete && this.seen.size<=512
    return {calls,seen:seen_complete?Object.fromEntries(this.seen):undefined,seen_complete}
  }

  add(at:unknown,role:Event['role'],data:Partial<Event>) {
    const observed_at=text(at)
    requireThat(observed_at && Number.isFinite(Date.parse(observed_at)),'MISSING_TIME')
    const event:Event={...data,role,observed_at,project_id:this.binding.project_id}
    if (event.event_id) {
      const {parent_session_id,...rest}=event
      const parent_session_key=parent_session_id ? localKey(this.binding.project_id,this.host,parent_session_id) : event.parent_session_key
      const digest=inputDigest('source event',{...rest,parent_session_key})
      const key=inputDigest('source-event-id',[this.sessionKey!,event.event_id])
      const old=this.seen.get(key)
      requireThat(!old || old===digest,'EVENT_CONFLICT')
      if (old) {this.duplicates++;return}
      this.seen.set(key,digest)
    }
    this.events.push(event)
  }

  message(at:unknown,role:Event['role'],body:string,links:Partial<Event>) {
    if (!body) return
    const said=withoutHostText(body)
    if (!said.trim()) {
      if (PLACE.test(body)) this.add(at,'system',{...links,visibility:'private'})
      else this.ignored++
      return
    }
    // One stored event has a size limit. A longer message continues in the next ones.
    for (let from=0, part=0; from<said.length; part++) {
      let end=Math.min(said.length,from+PART)
      if (end<said.length) end=Math.max(said.lastIndexOf('\n',end)+1,from+PART/2)
      if (end<said.length && /[\uD800-\uDBFF]/.test(said[end-1]!)) end++
      this.add(at,role,{...links,...(part && {continuation:true}),...(part && links.event_id && {event_id:links.event_id+'#'+part}),body:said.slice(from,end),visibility:'public'})
      from=end
    }
  }

  tool(at:unknown,links:Partial<Event>,name:unknown,call:unknown,status:Event['status']) {
    const id=text(call)
    const callKey=id && this.sessionKey ? inputDigest('tool-call',[this.sessionKey,id]) : undefined
    const tool_name=text(name)??(callKey?this.calls.get(callKey):undefined)
    if (callKey && tool_name && status==='started') this.calls.set(callKey,tool_name)
    this.add(at,'tool',{...links,tool_name,status})
  }
}

export function childKey(parent:string,agent:string) {
  return hash(JSON.stringify(['subagent',parent,agent]))
}
