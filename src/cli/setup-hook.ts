import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { home } from '../store/bindings.js'
import { sessionStartHook, type HookHost } from '../store/session-extract-bridge.js'

type Json = Record<string,unknown>
const object = (value:unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)
const TOKENS = /"(?:\\.|[^"\\])*"|[{}[\]]/g

// Offset of a direct member's value. `open` is just after the owning brace. A repeated key has no single owner.
export function memberSpan(text:string, open:number, key:string) {
  let depth = 1
  let found:{start:number,value:number}|undefined
  TOKENS.lastIndex = open
  for (let token = TOKENS.exec(text); token && depth; token = TOKENS.exec(text)) {
    const value = token[0]
    if (value === '{' || value === '[') depth++
    else if (value === '}' || value === ']') depth--
    else if (depth === 1) {
      const end = token.index+value.length
      const colon = /^\s*:\s*/.exec(text.slice(end))
      if (!colon || JSON.parse(value) !== key) continue
      if (found !== undefined) return
      found = {start:token.index,value:end+colon[0].length}
    }
  }
  return found
}

export function closing(text:string, open:number) {
  let depth = 1
  TOKENS.lastIndex = open
  for (let token = TOKENS.exec(text); token; token = TOKENS.exec(text)) {
    if (token[0] === '{' || token[0] === '[') depth++
    else if ((token[0] === '}' || token[0] === ']') && --depth === 0) return token.index
  }
}

// Every handler that already delivers Moonshot Memory, under any event, including the older direct form.
function delivering(hooks:Json) {
  const launcher = join(home(),'hook.mjs').replaceAll('\\','/')
  return Object.entries(hooks).flatMap(([event,groups]) => (Array.isArray(groups) ? groups : []).flatMap(group =>
    (object(group) && Array.isArray(group.hooks) ? group.hooks : []).filter(object).filter(handler => {
      const command = String(handler.command ?? '').replaceAll('\\','/')
      return command.includes(launcher) || /\bhook-context\b.*--host (?:claude|codex|qwen|agy)\b/.test(command)
    }).map(handler => ({event,group:group as Json,handler}))))
}

function registered({event,group,handler}:ReturnType<typeof delivering>[number], command:string) {
  const only = (value:Json, keys:string[]) => Object.keys(value).every(key => keys.includes(key))
  return event === 'SessionStart' && handler.type === 'command' && handler.command === command &&
    only(handler,['type','command','timeout','statusMessage']) && only(group,['matcher','hooks']) &&
    [undefined,'','*'].includes(group.matcher as string|undefined)
}

// The group setup would call matched, also when it was added by hand or got a timeout.
export const ownGroup = (host:HookHost, group:unknown) => object(group) && Array.isArray(group.hooks) && group.hooks.length === 1 &&
  object(group.hooks[0]) && registered({event:'SessionStart',group,handler:group.hooks[0]},sessionStartHook(host).hooks[0]!.command)

export function ownAgy(value:unknown) {
  if (!object(value) || !Array.isArray(value.SessionStart) || value.SessionStart.length!==1) return false
  const handler=value.SessionStart[0]
  return (value.enabled===undefined || value.enabled===true) && Object.keys(value).every(k=>k==='SessionStart'||k==='enabled') &&
    object(handler) && Object.keys(handler).every(k=>['type','command','timeout'].includes(k)) &&
    handler.type==='command' && handler.command===sessionStartHook('agy').hooks[0]!.command
}

// Text with the hook registered, the same text when it already is, or undefined when the user has to decide.
export function registerHook(host:HookHost, before:string|null): string|undefined {
  const text = before ?? ''
  const group = sessionStartHook(host)
  if (host==='agy') {
    const moonmem = {SessionStart:group.hooks}
    if (!text.trim()) return text+JSON.stringify({moonmem},null,2)+'\n'
    let data
    try { data = JSON.parse(text.replace(/^\uFEFF/,'')) } catch { return }
    if (!object(data)) return
    const root = text.indexOf('{')+1
    if (Object.hasOwn(data,'moonmem')) {
      if (memberSpan(text,root,'moonmem') && ownAgy(data.moonmem)) return text
      return
    }
    const end = closing(text,root)!
    const at = text.slice(0,end).trimEnd().length
    return text.slice(0,at)+(Object.keys(data).length ? ',' : '')+'"moonmem":'+JSON.stringify(moonmem)+text.slice(at)
  }
  if (!text.trim()) return text+JSON.stringify({hooks:{SessionStart:[group]}},null,2)+'\n'
  const parse = (value:string):unknown => { try { return JSON.parse(value.replace(/^\uFEFF/,'')) } catch { return } }
  const data = parse(text)
  if (!object(data)) return
  const hooks = data.hooks ?? {}
  if (!object(hooks)) return
  const starts = hooks.SessionStart ?? []
  if (!Array.isArray(starts)) return
  const found = delivering(hooks)
  if (found.length) return found.length === 1 && registered(found[0]!,group.hooks[0]!.command) ? text : undefined

  // Insert only at the owning object. Re-serializing unrelated settings can lose precision.
  const insert = (at:number, value:string) => text.slice(0,at)+value+text.slice(at)
  const root = text.indexOf('{')+1
  const item = JSON.stringify(group)
  let result:string|undefined
  if (!Object.hasOwn(data,'hooks')) {
    result = insert(root,`"hooks":{"SessionStart":[${item}]}`+(Object.keys(data).length ? ',' : ''))
  } else {
    const owner = memberSpan(text,root,'hooks')?.value
    if (owner === undefined || text[owner] !== '{') return
    if (!Object.hasOwn(hooks,'SessionStart')) {
      result = insert(owner+1,`"SessionStart":[${item}]`+(Object.keys(hooks).length ? ',' : ''))
    } else {
      const list = memberSpan(text,owner+1,'SessionStart')?.value
      const end = list !== undefined && text[list] === '[' ? closing(text,list+1) : undefined
      if (end === undefined) return
      // Codex approves a hook by its position, so existing hooks must keep theirs.
      result = insert(text.slice(0,end).trimEnd().length,(starts.length ? ',' : '')+item)
    }
  }
  const expected = {...data,hooks:{...hooks,SessionStart:[...starts,group]}}
  if (isDeepStrictEqual(parse(result),expected)) return result
}

// A registered hook does nothing without the files it starts from.
export const launcherReady = () => ['hook.mjs','release.json','bin/moonmem.mjs'].every(name => existsSync(join(home(),name)))
