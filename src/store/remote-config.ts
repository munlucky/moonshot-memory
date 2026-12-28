import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { git } from '../adapters/git/checkout.js'
import { endpoint } from '../adapters/git/endpoint.js'
import { inputDigest } from '../domain/records.js'
import { home, type Binding } from './bindings.js'
import { replaceFile, stage, withFileLock } from './files.js'

// One private Git repository that carries the memory to the user's other computers. Nothing here runs without connect.
export type RemoteConfig = {schema_version:1, on:boolean, url:string, device:string,
  // Which project a Git origin belongs to, on every computer.
  projects:Record<string,string>, others:boolean, last_ok?:string, error?:{code:string,since:string,told?:string}}

const file = () => join(home(),'remote.json')
export function remoteConfig(): RemoteConfig|undefined {
  let value
  try { value = JSON.parse(readFileSync(file(),'utf8')) } catch { return }
  return value?.schema_version===1 && typeof value.url==='string' && typeof value.device==='string' && value.projects && typeof value.projects==='object' ? value : undefined
}
export function changeRemote(change:(current:RemoteConfig|undefined)=>RemoteConfig) {
  mkdirSync(home(),{recursive:true,mode:0o700})
  return withFileLock(file(),()=>{
    const next = change(remoteConfig())
    replaceFile(stage(file(),JSON.stringify(next)+'\n'),file())
    return next
  })
}

// A folder path means nothing on another computer, and neither does an origin that is one. A hash is enough to compare.
export function originKey(root:string) {
  if (!existsSync(join(root,'.git'))) return
  const url = git(root,['remote','get-url','origin'],true).split(/\r?\n/)[0]
  const place = url && endpoint(root,url)
  return place && place.startsWith('git|') ? inputDigest('origin',place.toLowerCase()) : undefined
}
export function sharedProject(root:string) {
  const config = remoteConfig()
  if (!config?.on || !Object.keys(config.projects).length) return
  const key = originKey(root)
  return key && Object.hasOwn(config.projects,key) ? config.projects[key] : undefined
}

// A deleted record would come back from the remote, so its ID stays behind. It holds no text.
export function keepDeletion(project:string, id:string) {
  if (!remoteConfig()) return
  const dir = join(home(),'projects',project,'deleted')
  mkdirSync(dir,{recursive:true,mode:0o700})
  writeFileSync(join(dir,id),new Date().toISOString()+'\n',{mode:0o600})
}

// Several sessions share one attempt. The network is never waited for here.
export function startRemote(b:Binding, cli:string, gapMs=30_000, hook?:string) {
  try {
    if (process.env.NODE_TEST_CONTEXT || process.env.MOONSHOT_MEMORY_AUTO_CHILD || !remoteConfig()?.on) return false
    const attempt = join(home(),'remote-attempt')
    if (Date.now()-(statSync(attempt,{throwIfNoEntry:false})?.mtimeMs ?? 0)<gapMs) return false
    writeFileSync(attempt,new Date().toISOString()+'\n',{mode:0o600})
    spawn(process.execPath,[cli,'remote','sync','--quiet','--json'],{cwd:b.root,detached:true,stdio:'ignore',windowsHide:true,
      env:{...process.env,MOONSHOT_MEMORY_AUTO_CHILD:'1',MOONSHOT_MEMORY_HOOK:hook}}).unref()
    return true
  } catch { return false }
}

const DAY = 86400_000
// The start of a session does not wait for the network, so say that newer work may arrive a moment later.
export function nextWarning(error:NonNullable<RemoteConfig['error']>) {
  const since=Date.parse(error.since)+DAY+1, told=Date.parse(error.told ?? '')
  return Number.isFinite(told) ? Math.max(since,told+DAY) : since
}

export function remoteNote(person:boolean, now=Date.now()):string {
  try {
    const config = remoteConfig()
    if (!config?.on) return ''
    const {error} = config
    if (person && error && now>=nextWarning(error)) {
      return withFileLock(file(),()=>{
        const latest=remoteConfig()
        if (!latest?.on || !latest.error || !(now>=nextWarning(latest.error))) return remoteNote(false,now)
        const error={...latest.error,told:new Date(now).toISOString()}
        replaceFile(stage(file(),JSON.stringify({...latest,error})+'\n'),file())
        return "The memory has not reached the user's private repository since "+error.since.slice(0,10)+' ('+error.code+'). Tell the user once. Details: moonmem remote status'
      })
    }
    return config.others ? 'This memory is shared with the user\'s other computers and is being updated now. When the request continues earlier work, call memory_resume first: it may know a newer state than these notes.' : ''
  } catch { return '' }
}
