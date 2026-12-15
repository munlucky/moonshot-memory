import { isAbsolute, relative } from 'node:path'
import { realpathSync } from 'node:fs'
import { Fault, hash, inputDigest, requireThat } from '../../domain/records.js'
import { localKey, safeMetadata, tool, type ParserContext, type SessionBatch } from '../../domain/session.js'
import { classifyPathAttribution, type Binding } from '../../store/bindings.js'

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
export function matchesBindingRoot(binding:Binding,cwd:unknown) {
  const path=text(cwd)
  if (!path || !isAbsolute(path)) return false
  try {return !relative(binding.root,realpathSync.native(path))} catch {return false}
}
const faultPaths=new WeakMap<Fault,string>()
export function faultPath(error:unknown):string|undefined {
  return error instanceof Fault ? faultPaths.get(error) : undefined
}
export function checkRoot(binding:Binding,cwd:unknown) {
  const reason=classifyPathAttribution(binding,cwd)
  if (reason!=='MATCHED') {
    const err=new Fault(reason)
    if (typeof cwd==='string' && cwd.length) faultPaths.set(err,cwd)
    throw err
  }
}

export class Transcript {
  readonly events:Event[]=[]
  readonly calls=new Map<string,string>()
  private readonly seen=new Map<string,string>()
  private session?:string
  sessionKey?:string
  private seenComplete=true
  duplicates=0
  ignored=0
  finished=false
  constructor(readonly binding:Binding,readonly host:SessionBatch['host'],seed?:ParserContext) {
    if (seed) {
      requireThat(seed.host===host,'SOURCE_CHANGED')
      this.sessionKey=seed.session_key
      this.finished=seed.finished
      this.seenComplete=seed.seen_complete
      for (const [k,v] of Object.entries(seed.calls)) this.calls.set(k,v)
      for (const [k,v] of Object.entries(seed.seen??{})) this.seen.set(k,v)
    }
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
      ignored:this.ignored,terminal_turn:this.finished}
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
    // Injected host context is neither a public answer nor a user decision.
    if (/(?:^\s*# AGENTS\.md instructions|<environment_context>|<system-reminder>|<permissions instructions>|<local-command-caveat>|<command-name>|<developer_instructions>|<INSTRUCTIONS>)/i.test(body)) {
      this.ignored++
      return
    }
    this.add(at,role,{...links,body,visibility:'public'})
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
