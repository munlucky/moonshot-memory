import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../../domain/z.js'
import { Fault, hash, requireThat, uuid, type RecordV1 } from '../../domain/records.js'
import { hasValue } from '../../domain/screen.js'
import { excludedFolder } from '../../store/auto-loop.js'
import { adoptProject, home, PERSONAL_ID, registeredBindings, verifiedBinding, type Binding } from '../../store/bindings.js'
import { decode, withProject, type Project } from '../../store/project.js'
import { extension, folders } from '../../store/recall-catalog.js'
import { changeRemote, originKey, remoteConfig, type RemoteConfig } from '../../store/remote-config.js'
import { loadCards, RECENT_MS, saveRemoteCards, type Card } from '../../store/work-card.js'
import { endpoint } from './endpoint.js'
import { implementation } from './share.js'
import { separate } from './remote.js'

// Records never change after they are written, so two computers merge by adding what the other one lacks. A branch of
// its own keeps this apart from packets that a user sends by hand.
const REF = 'refs/heads/moonmem-sync'
const TIP = 'refs/moonmem/tip'
const repo = () => join(home(),'remote.git')

function run(args:string[], {input,code='REMOTE_FAILED',env={},optional=false}:{input?:string|Buffer,code?:string,env?:Record<string,string>,optional?:boolean}={}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('GIT_')))
  const result = spawnSync('git',args,{input,timeout:60_000,windowsHide:true,maxBuffer:256*1024*1024,
    // A window that asks for a password in the background would come from nowhere.
    env:{...clean,GIT_TERMINAL_PROMPT:'0',...(process.env.MOONSHOT_MEMORY_AUTO_CHILD && {GCM_INTERACTIVE:'never'}),...env}})
  if (result.status!==0) {
    if (optional) return
    throw new Fault(code,3)
  }
  return result.stdout
}
const local = (args:string[], options:Parameters<typeof run>[1]={}) => run(['--git-dir',repo(),...args],options)

export function checkUrl(url:string) {
  requireThat(url && !/^-|[\s\x00-\x1f]/.test(url.replaceAll(' ','')) && !/^(?:ext|fd)::/i.test(url),'INVALID_REMOTE',3)
  // It would be stored in plain text and shown in process lists. Over HTTPS a token can stand alone, without a colon.
  requireThat(!/^https?:\/\/[^/?#]*@/i.test(url) && !/^[a-z+]+:\/\/[^/@]*:[^/@]*@/i.test(url),'INVALID_REMOTE',3)
}

// Whoever can read without signing in, everybody can. A place that cannot be asked over HTTPS stays the user's to judge.
export function checkPrivate(url:string) {
  const [kind,host,port,path] = endpoint(home(),url).split('|')
  if (kind!=='git') return
  const open = `https://${host}${/^https:/i.test(url) && port ? ':'+port : ''}${path!.startsWith('/') ? '' : '/'}${path}`
  const answer = run(['-c','credential.helper=','-c','http.extraHeader=','-c','core.askPass=','ls-remote',open,'HEAD'],
    {optional:true,env:{GCM_INTERACTIVE:'never',GIT_ASKPASS:'',SSH_ASKPASS:'',GIT_CONFIG_NOSYSTEM:'1',
      // A rule there could turn this address into one that signs in with a key.
      GIT_CONFIG_GLOBAL:join(home(),'no-git-config')}})
  requireThat(answer===undefined,'PUBLIC_REMOTE',3)
}

function pull(url:string) {
  if (!existsSync(repo())) run(['init','-q','--bare','--object-format=sha1',repo()])
  const tip = run(['ls-remote',url,REF],{code:'FETCH_FAILED'})!.toString().split(/\s/)[0]
  if (!tip) return
  if (local(['cat-file','-e',tip+'^{commit}'],{optional:true})===undefined)
    local(['fetch','-q','--no-tags','--no-recurse-submodules','--refmap=',url,'+'+REF+':'+TIP],{code:'FETCH_FAILED'})
  return tip
}
function list(tip:string|undefined) {
  const tree = new Map<string,string>()
  if (tip) for (const row of local(['ls-tree','-r','-z',tip])!.toString('utf8').split('\0')) {
    const hit = /^100644 blob ([0-9a-f]{40})\t(.+)$/s.exec(row)
    if (hit) tree.set(hit[2]!,hit[1]!)
  }
  return tree
}
// One process for all files. The answer holds each size, so the content is never searched for an end.
function blobs(ids:string[]) {
  const found = new Map<string,Buffer>()
  if (!ids.length) return found
  const out = local(['cat-file','--batch'],{input:ids.join('\n')+'\n'})!
  for (let at=0; at<out.length;) {
    const end = out.indexOf(10,at), [id,type,size] = out.toString('latin1',at,end).split(' ')
    requireThat(type==='blob','REMOTE_FAILED',3)
    found.set(id!,out.subarray(end+1,end+1+Number(size)))
    at = end+2+Number(size)
  }
  return found
}
const blobId = (bytes:Buffer) => createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')

type Changes = Map<string,Buffer|undefined>
function commit(tip:string|undefined, changes:Changes) {
  const parts: (string|Buffer)[] = [], ref = 'refs/moonmem/'+randomUUID(), message = 'moonmem sync\n\nWritten by moonmem. Do not edit by hand.\n'
  parts.push(`commit ${ref}\nmark :1\ncommitter moonmem <moonmem@localhost> ${Math.floor(Date.now()/1000)} +0000\ndata ${Buffer.byteLength(message)}\n${message}`)
  if (tip) parts.push(`from ${tip}\n`)
  for (const [path,bytes] of changes) {
    if (!bytes) parts.push(`D ${path}\n`)
    else parts.push(`M 100644 inline ${path}\ndata ${bytes.length}\n`,bytes,'\n')
  }
  parts.push('get-mark :1\ndone\n')
  const id = local(['fast-import','--quiet','--done'],{input:Buffer.concat(parts.map(p=>Buffer.from(p)))})!.toString().trim()
  local(['update-ref','-d',ref])
  requireThat(/^[0-9a-f]{40}$/.test(id),'REMOTE_FAILED',3)
  return id
}

const texts = (r:RecordV1) => [r.task_id,r.summary,...(r.kind==='wiki' ? [r.body] : r.kind==='note' ? [r.claim]
  : r.kind==='handoff' ? [r.progress,r.next_action,...r.failed_attempts,r.goal ?? '',...(r.plan ?? [])] : r.kind==='evidence' ? [r.label] : [])]
// What the user confirmed, the open work, and what those two point to. Proposals that wait, conversations, imported Relay
// runs, settings and the index stay on this computer.
function wanted(p:Project) {
  const keep = new Map<string,{path:string,bytes:Buffer}>()
  // Values were replaced when it was stored. An old record may still hold one that is found today.
  const unsafe = new Set([...p.entries.values()].filter(({record:r})=>texts(r).some(hasValue)).map(({record:r})=>r.id)), hidden = new Set(unsafe)
  // Without the record that replaced it, an old rule would hold again and a finished step would look open.
  const next = new Map<string,string[]>()
  for (const {record:r} of p.entries.values()) for (const ref of r.refs)
    if (ref.relation==='previous' || ref.relation==='supersedes') next.set(ref.dst,[...(next.get(ref.dst) ?? []),r.id])
  for (let size=-1; size!==hidden.size;) {
    size = hidden.size
    for (const [id,later] of next) if (later.every(x=>hidden.has(x))) hidden.add(id)
  }
  const held = [...unsafe].filter(id=>['wiki','handoff','closure'].includes(p.lookup(id)!.record.kind)).length
  const add = (r:RecordV1|undefined) => {
    if (!r || keep.has(r.id) || hidden.has(r.id)) return
    const path = folders[r.kind]+'/'+r.id+extension(folders[r.kind]), bytes = readFileSync(join(p.root,path))
    requireThat(hash(bytes)===p.lookup(r.id)!.digest,'BUSY',4)
    keep.set(r.id,{path,bytes})
  }
  for (const {record:r} of p.entries.values()) {
    if (r.kind!=='wiki' && r.kind!=='handoff' && r.kind!=='closure') continue
    add(r)
    if (!keep.has(r.id)) continue
    for (const ref of r.refs) {
      const to = p.lookup(ref.dst)?.record
      if (to?.kind==='note' || to?.kind==='evidence' && to.source==='check') add(to)
    }
  }
  return {keep,held}
}

const line = z.string().max(300)
const cardSchema = z.array(z.object({session_key:z.string().max(200),host:z.enum(['codex','claude','agy','qwen']),events:z.number(),at:z.iso.datetime(),
  // Both become arguments of git.
  branch:z.string().max(300).regex(/^[^-\s]\S*$/).optional(),head:z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/).optional(),
  goal:line,done:z.array(line).max(3),next:z.array(line).max(3),dead_ends:z.array(z.object({what:line,why:line})).max(4),decided:z.array(line).max(3)})).max(200)

const RECORD = /^(evidence|handoffs|closures|notes|wiki)\/([0-9a-f-]{36})\.(?:json|md)$/
type Report = {project_id:string, root?:string, status:string, received:number, sent:number, deleted:number, held:number}

function exchange(b:Binding, device:string, tree:Map<string,string>, changes:Changes) {
  const alone = ![...tree.keys()].some(p=>p.startsWith('devices/') && p!=='devices/'+device)
  const report: Report = {project_id:b.project_id,...(b.project_id!==PERSONAL_ID && {root:b.root}),status:'synced',received:0,sent:0,deleted:0,held:0}
  const top = 'projects/'+b.project_id+'/', dir = join(home(),'projects',b.project_id)
  const remote = new Map<string,{path:string,blob:string}>(), dead = new Map<string,string>(), cards: string[] = []
  for (const [path,blob] of tree) {
    if (!path.startsWith(top)) continue
    const [area,...rest] = path.slice(top.length).split('/'), name = rest.join('/')
    const hit = area==='records' && RECORD.exec(name)
    if (hit) remote.set(hit[2]!,{path:name,blob})
    else if (area==='deleted' && uuid.safeParse(name).success) dead.set(name,blob)
    else if (area==='cards' && name!==device+'.json') cards.push(blob)
  }
  const known = withProject(b,p=>new Map([...p.entries].map(([id,e])=>[id,e.record.recorded_at])))
  const incoming = [...remote].filter(([id])=>!known.has(id))
  const read = blobs([...new Set([...incoming.map(([,r])=>r.blob),...dead.values(),...cards])])
  const markers = join(dir,'deleted'), mine = new Map<string,string>()
  if (existsSync(markers)) for (const id of readdirSync(markers)) {
    if (uuid.safeParse(id).success && !known.has(id)) mine.set(id,readFileSync(join(markers,id),'utf8').trim())
  }
  const gone = (id:string) => dead.has(id) ? read.get(dead.get(id)!)!.toString().trim() : undefined

  const {keep,held} = withProject(b,p=>{
    // A request that is saved again after its deletion gets the same ID. The newer record wins.
    for (const id of dead.keys()) {
      const entry = p.lookup(id)
      if (!entry || entry.record.recorded_at>gone(id)!) continue
      const proposal = entry.record.kind==='wiki' ? entry.record.refs.find(r=>r.relation==='proposal')?.dst : undefined
      p.deleteRecord(id,(p.deleteRecord(id) as {digest:string}).digest,false)
      report.deleted++
      // Without its rule the proposal would wait for an answer that the user has already given.
      if (proposal && p.lookup(proposal) && ![...p.entries.values()].some(e=>e.record.refs.some(r=>r.dst===proposal)))
        p.deleteRecord(proposal,(p.deleteRecord(proposal) as {digest:string}).digest,false)
    }
    const fresh: {r:RecordV1,text:string}[] = []
    for (const [id,{path,blob}] of incoming) {
      const bytes = read.get(blob)!, at = gone(id) ?? mine.get(id)
      try {
        const [folder] = path.split('/'), text = new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(bytes), r = decode(folder!,text)
        requireThat(r.id===id && r.project_id===b.project_id && path===folders[r.kind]+'/'+id+extension(folder!) &&
          (r.kind!=='evidence' || r.source==='check') && !texts(r).some(hasValue))
        if (at===undefined || r.recorded_at>at) fresh.push({r,text})
      } catch { report.held++ }
    }
    // A correction must find the rule that it replaces.
    for (const {r,text} of fresh.sort((x,y)=>x.r.recorded_at<y.r.recorded_at ? -1 : 1)) {
      try { p.save(r,text); report.received++ } catch (error) {
        if (!(error instanceof Fault)) throw error
        report.held++
      }
    }
    if (report.received) p.rescan(true)
    return wanted(p)
  })
  report.held += held

  const put = (path:string, bytes:Buffer) => {
    if (tree.get(top+path)===blobId(bytes)) return false
    changes.set(top+path,bytes)
    return true
  }
  for (const [id,{path,bytes}] of keep) {
    if (dead.has(id)) changes.set(top+'deleted/'+id,undefined)
    // The same ID with another content was not made by this program. Neither side is overwritten.
    if (remote.has(id)) { if (remote.get(id)!.blob!==blobId(bytes)) report.held++ }
    else if (put('records/'+path,bytes)) report.sent++
  }
  for (const [id,at] of mine) if (!dead.has(id) && !keep.has(id)) {
    if (remote.has(id)) report.sent++
    put('deleted/'+id,Buffer.from(at+'\n'))
  }
  // Proposals and checks go when nothing points to them any more, everything else only with its deletion. What is held back
  // here is still sent by a computer that has a copy, so it is taken out only while there is no other one.
  for (const [id,{path}] of remote) if (!keep.has(id) && (dead.has(id) || mine.has(id) || alone && known.has(id) || /^(?:notes|evidence)\//.test(path) && (known.has(id) || !held && !report.held)))
    changes.set(top+'records/'+path,undefined)

  const now = Date.now(), recent = (c:Card) => now-Date.parse(c.at)<=RECENT_MS
  const own = loadCards(b).cards.filter(recent).filter(c=>!hasValue(JSON.stringify([c.goal,c.done,c.next,c.dead_ends,c.decided])))
  if (own.length) put('cards/'+device+'.json',Buffer.from(JSON.stringify(own)+'\n'))
  else if (tree.has(top+'cards/'+device+'.json')) changes.set(top+'cards/'+device+'.json',undefined)
  saveRemoteCards(b,cards.flatMap(blob=>{
    try { return cardSchema.parse(JSON.parse(read.get(blob)!.toString('utf8'))) as Card[] } catch { report.held++; return [] }
  }).filter(recent))
  return report
}

const nothing = (p:Project) => ![...p.entries.values()].some(({record:r})=>r.kind==='wiki' || r.kind==='handoff')

// Each project once, whatever number of worktrees it has.
function projects(tree:Map<string,string>, changes:Changes) {
  const found: Binding[] = [], skipped: {root:string,status:string}[] = [], keys: Record<string,string> = {}, seen = new Set<string>()
  const names = [...tree].filter(([path])=>/^keys\/[0-9a-f]{64}$/.test(path)), read = blobs([...new Set(names.map(([,blob])=>blob))])
  for (const [path,blob] of names) {
    const id = read.get(blob)!.toString().trim()
    if (uuid.safeParse(id).success && id!==PERSONAL_ID) keys[path.slice(5)] = id
  }
  for (const binding of registeredBindings()) {
    if (seen.has(binding.project_id) || !existsSync(binding.root) || excludedFolder(binding.root)) continue
    let key
    try { key = originKey(verifiedBinding(binding).root) } catch { continue }
    if (!key) { skipped.push({root:binding.root,status:'no_origin'}); continue }
    let b = binding
    if (keys[key] && keys[key]!==b.project_id) {
      const to = keys[key]!
      if (!withProject(b,nothing) || !adoptProject(b.project_id,to)) { skipped.push({root:b.root,status:'other_id'}); continue }
      b = {...b,project_id:to}
    }
    if (!keys[key]) {
      keys[key] = b.project_id
      changes.set('keys/'+key,Buffer.from(b.project_id+'\n'))
    }
    seen.add(b.project_id)
    found.push(b)
  }
  if (existsSync(join(home(),'projects',PERSONAL_ID)) || [...tree.keys()].some(p=>p.startsWith('projects/'+PERSONAL_ID+'/')))
    found.push({root:home(),binding_id:PERSONAL_ID,project_id:PERSONAL_ID})
  return {found,skipped,keys}
}

function lock() {
  const path = join(home(),'remote-running')
  try { if (Date.now()-statSync(path).mtimeMs>10*60_000) rmSync(path,{recursive:true,force:true}) } catch { /* no lock */ }
  try { mkdirSync(path); return () => rmSync(path,{recursive:true,force:true}) } catch { return }
}

const failed = (code:string) => changeRemote(c=>({...c!,error:{code,since:c!.error?.since ?? new Date().toISOString(),...(c!.error?.told && {told:c!.error.told})}}))

export function syncRemote() {
  const config = remoteConfig()
  if (!config?.on) return {ran:false,reason:'off'}
  const unlock = lock()
  if (!unlock) return {ran:false,reason:'already running'}
  try { return exchangeAll(config) }
  catch (error) {
    failed(error instanceof Fault ? error.code : 'STORE_ERROR')
    throw error
  } finally { unlock() }
}

function exchangeAll({url,device}:RemoteConfig) {
  const total = new Map<string,Report>()
  let checked = false
  for (let turn=0, before:string|undefined|null=null;; turn++) {
    const tip = pull(url)
    // The push was refused although nobody else was faster.
    requireThat(turn===0 || turn<5 && tip!==before,'PUSH_FAILED',3)
    before = tip
    const tree = list(tip), changes: Changes = new Map()
    const {found,skipped,keys} = projects(tree,changes)
    for (const b of found) {
      separate(home(),url,b.root)
      const mine: Changes = new Map(), last = total.get(b.project_id)
      try {
        const r = exchange(b,device,tree,mine)
        for (const [path,bytes] of mine) changes.set(path,bytes)
        total.set(b.project_id,{...r,received:r.received+(last?.received ?? 0),deleted:r.deleted+(last?.deleted ?? 0)})
      } catch (error) {
        // One damaged or busy project must not stop the others. The next run tries it again.
        total.set(b.project_id,{project_id:b.project_id,root:b.root,status:error instanceof Fault ? error.code : 'STORE_ERROR',received:0,sent:0,deleted:0,held:0})
      }
    }
    if (!tree.has('devices/'+device)) changes.set('devices/'+device,Buffer.from('moonmem\n'))
    if (changes.size) {
      // Asked again before each upload: a repository can be made public later.
      if (!checked) checkPrivate(url)
      checked = true
      const next = commit(tip,changes)
      if (local(['push','-q','--no-follow-tags',url,next+':'+REF],{optional:true})===undefined) continue
      local(['update-ref',TIP,next])
    }
    const others = [...tree.keys()].some(p=>p.startsWith('devices/') && p!=='devices/'+device)
    changeRemote(c=>{
      const {error,...rest} = c!
      return {...rest,projects:keys,others,last_ok:new Date().toISOString()}
    })
    return {ran:true,projects:[...total.values()],skipped,other_computers:others}
  }
}

export function connectRemote(url:string, dry:boolean) {
  checkUrl(url)
  const roots = registeredBindings().filter(b=>existsSync(b.root)).map(b=>b.root)
  for (const root of new Set([implementation,...roots])) separate(home(),url,root)
  checkPrivate(url)
  run(['ls-remote',url,REF],{code:'FETCH_FAILED'})
  if (dry) return {status:'preview',...preview()}
  const old = remoteConfig()
  changeRemote(()=>({schema_version:1,on:true,url,device:old?.device ?? randomUUID(),projects:{},others:false}))
  return {status:'connected',...syncRemote()}
}

function preview() {
  const {found,skipped} = projects(new Map(),new Map())
  return {projects:found.map(b=>withProject(b,p=>{
    const {keep,held} = wanted(p)
    return {project_id:b.project_id,...(b.project_id!==PERSONAL_ID && {root:b.root}),records:keep.size,cards:loadCards(b).cards.length,held}
  })),skipped}
}

export function remoteStatus() {
  const config = remoteConfig()
  if (!config) return {status:'not_connected'}
  const [,host,port,path] = endpoint(home(),config.url).split('|')
  return {status:config.on ? 'on' : 'off',...(host && {repository:host+(port ? ':'+port : '')+path}),projects:Object.keys(config.projects).length,
    other_computers:config.others,last_ok:config.last_ok,...(config.error && {error:config.error.code,failing_since:config.error.since})}
}
