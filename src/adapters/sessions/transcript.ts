import { isAbsolute, relative } from 'node:path'
import { realpathSync } from 'node:fs'
import { Fault, hash, inputDigest, requireThat } from '../../domain/records.js'
import type { SessionBatch } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'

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
export function checkRoot(binding:Binding,cwd:unknown) {
  const path=text(cwd)
  requireThat(path && isAbsolute(path),'PROJECT_UNKNOWN')
  let canonical:string
  try {canonical=realpathSync.native(path)} catch {throw new Fault('PROJECT_UNKNOWN')}
  requireThat(!relative(binding.root,canonical),'PROJECT_MISMATCH')
}

export class Transcript {
  readonly events:Event[]=[]
  readonly calls=new Map<string,string>()
  private readonly seen=new Map<string,string>()
  private session?:string
  duplicates=0
  ignored=0
  finished=false
  constructor(readonly binding:Binding) {}

  identify(id:string) {
    requireThat(!this.session || this.session===id,'MIXED_SESSION')
    this.session=id
  }

  result() {
    requireThat(this.session && this.events.length,'NO_PUBLIC_EVENTS')
    return {session_id:this.session,events:this.events,duplicates:this.duplicates,
      ignored:this.ignored,terminal_turn:this.finished}
  }

  add(at:unknown,role:Event['role'],data:Partial<Event>) {
    const observed_at=text(at)
    requireThat(observed_at && Number.isFinite(Date.parse(observed_at)),'MISSING_TIME')
    const event:Event={...data,role,observed_at,project_id:this.binding.project_id}
    if (event.event_id) {
      const digest=inputDigest('source event',event)
      const old=this.seen.get(event.event_id)
      requireThat(!old || old===digest,'EVENT_CONFLICT')
      if (old) {this.duplicates++;return}
      this.seen.set(event.event_id,digest)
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
    const tool_name=text(name)??(id?this.calls.get(id):undefined)
    if (id && tool_name && status==='started') this.calls.set(id,tool_name)
    this.add(at,'tool',{...links,tool_name,status})
  }
}

export function childKey(parent:string,agent:string) {
  return hash(JSON.stringify(['subagent',parent,agent]))
}
