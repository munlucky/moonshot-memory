import { hash } from '../domain/records.js'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { gitLayout } from '../adapters/git/layout.js'
import { home, PERSONAL_ID, type Binding } from '../store/bindings.js'
import { fingerprint, folders } from '../store/recall-catalog.js'
import { replaceFile, stage } from '../store/files.js'
import { remoteConfig } from '../store/remote-config.js'
import { commandHint } from './help.js'
import type { Reader } from '../store/auto-loop.js'

const digest = (data:unknown) => hash(JSON.stringify(data))
// Only digests leave this process. Never persist paths, Git settings or host input.
function mark(path:string) {
  const s=lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (!s) return null
  if (!s.isFile() && !s.isDirectory()) throw Error('unsupported layout')
  return fingerprint(s)
}

function content(path:string) {
  try { return readFileSync(path,'utf8') }
  catch (e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e }
}

function json(path:string) {
  const raw=content(path)
  return raw===undefined ? undefined : JSON.parse(raw)
}

// Compare resolved IDs, not how Git happens to store them today.
function checkout(root:string) {
  const dot=join(root,'.git')
  if (!mark(dot)) return []
  const layout=gitLayout(root)
  if (!layout) throw Error('unknown checkout')
  const {common}=layout
  const admin=lstatSync(dot).isDirectory() ? dot : readFileSync(dot,'utf8').trim().slice('gitdir: '.length)
  const head=readFileSync(join(admin,'HEAD'),'utf8').trim()
  const ref=head.startsWith('ref: ') ? head.slice(5) : undefined
  if (ref && (!/^refs\/heads\/[^\s\\:]+$/.test(ref) || ref.includes('..'))) throw Error('unknown ref')
  const packed=content(join(common,'packed-refs')) ?? ''
  let commit=ref ? content(join(common,ref))?.trim() : head
  const replacements=new Map<string,string>()
  for (const line of packed.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || line.startsWith('^')) continue
    const [id,name]=line.split(' ')
    if (!name || !id) throw Error('bad ref')
    if (name===ref) commit ??= id
    if (name.startsWith('refs/replace/')) replacements.set(name.slice(13),id)
  }
  if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw Error('unresolved HEAD')
  const replace=join(common,'refs/replace')
  if (mark(replace)) for (const name of readdirSync(replace))
    replacements.set(name,readFileSync(join(replace,name),'utf8').trim())
  return [commit,content(join(common,'shallow')),content(join(common,'info/grafts')),[...replacements].sort()]
}

export type Target={host:string,who:Reader,hint:boolean,strict:boolean}
export function target(host:string,who:Reader,cli:string):Target {
  return {host,who,hint:who!=='nobody' && !!commandHint(cli),strict:process.env.MOONSHOT_MEMORY_STRICT_RECALL==='1'}
}
const directory=()=>join(home(),'prepared-hooks')
function scope(b:Binding) {
  const user=userInfo()
  return [hostname(),user.uid,user.username,user.homedir,process.env.USERDOMAIN,realpathSync.native(home()),
    b.root,b.binding_id,b.project_id]
}
const nameOf=(owner:unknown,t:Target)=>digest([owner,t.host,t.who,t.hint,t.strict])+'.json'

// Only rebuild variants previously requested for this user and verified checkout.
export function knownTargets(b:Binding) {
  const owner=scope(b), names=new Set(readdirSync(directory())), result:Target[]=[]
  for (const host of ['claude','codex','agy','qwen'])
    for (const who of ['person','maybe','nobody'] as const)
      for (const hint of [false,true]) for (const strict of [false,true]) {
        const t={host,who,hint,strict}
        if (names.has(nameOf(owner,t))) result.push(t)
      }
  return result
}

function ticket(b:Binding, t:Target, cli:string) {
  cli=realpathSync.native(cli)
  const owner=scope(b), name=nameOf(owner,t)
  const file=join(directory(),name)
  const signature=()=>{
    const marks=[],data:unknown[]=['bindings.json','auto.json','release.json'].map(f=>json(join(home(),f)))
    const remote=remoteConfig()
    data.push(remote?.on,remote?.others,remote?.error)
    for (const id of [b.project_id,PERSONAL_ID]) {
      const dir=join(home(),'projects',id)
      for (const f of Object.values(folders)) marks.push(mark(join(dir,f)))
      data.push(json(join(dir,'collection/rejected-proposals.json')))
    }
    if (t.who!=='nobody') {
      const dir=join(home(),'projects',b.project_id)
      const local=json(join(dir,'work-cards.json'))?.cards, other=json(join(dir,'work-cards-remote.json'))
      data.push(json(join(dir,'auto-state.json')),local,other)
      if (local?.length || other?.length) data.push(checkout(b.root))
    }
    const dot=lstatSync(join(b.root,'.git'),{bigint:true,throwIfNoEntry:false})
    const identity=dot && [dot.dev,dot.ino,dot.birthtimeNs].join(':')
    return digest([name,identity,cli,mark(cli),mark(join(dirname(cli),'start.js')),marks,data,t.hint && commandHint(cli,'')])
  }
  return {file,signature}
}

type Result = {version:1, signature:string, at:number, until:number, text:string}

export function prepared(b:Binding, host:string, who:Reader, cli:string, variant=target(host,who,cli)) {
  try {
    const {file,signature}=ticket(b,variant,cli)
    const stat=lstatSync(file)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>1024*1024 ||
        (process.geteuid && (stat.uid!==process.geteuid() || (stat.mode&0o777)!==0o600))) return
    const {value,checksum}=JSON.parse(readFileSync(file,'utf8'))
    if (value.version!==1 || typeof value.text!=='string' || digest(value)!==checksum ||
        !Number.isSafeInteger(value.at) || !Number.isSafeInteger(value.until) || value.signature!==signature()) return
    const now=Date.now()
    if (value.at<=now && now<value.until) return value.text as string
  } catch { /* a miss never prevents the normal query */ }
}

export async function publish(b:Binding, t:Target, cli:string,
    render:(at:number,expires:(at:number)=>void)=>Promise<string|undefined>) {
  const {file,signature}=ticket(b,t,cli)
  const before=signature(), at=Date.now()
  let until=Number.MAX_SAFE_INTEGER
  let text:string|undefined
  const prior=mark(file)
  try { text=await render(at,time=>{ if (time>at) until=Math.min(until,time) }) }
  catch (error) {
    // A fresh source check may uncover an in-place edit invisible to directory marks.
    if (prior && mark(file)===prior) replaceFile(stage(file,'{}\n'),file)
    throw error
  }
  if (text===undefined || before!==signature() || Date.now()>=until) return
  const value:Result={version:1,signature:before,at,until,text}
  mkdirSync(dirname(file),{recursive:true,mode:0o700})
  replaceFile(stage(file,JSON.stringify({value,checksum:digest(value)})+'\n'),file)
}
