import { spawnSync } from 'node:child_process'
import { existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,
  realpathSync,renameSync,writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join,relative,resolve } from 'node:path'
import { hash,inputDigest,requireThat,uuid } from '../../domain/records.js'
import { home,inside,type Binding } from '../../store/bindings.js'
import { decode,encode,type Project } from '../../store/project.js'
import { manifest,manifestSchema,prepare,relativeFile,shared,type Shared } from './packet.js'

function gitBytes(root:string,args:string[],options:{input?:string,index?:string,code?:string}={}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('GIT_')))
  env.GIT_TERMINAL_PROMPT='0'
  if (options.index) env.GIT_INDEX_FILE=options.index
  const result = spawnSync('git',['--no-optional-locks','-C',root,'-c','core.autocrlf=false',
    ...args],
    {env,input:options.input,timeout:15000,windowsHide:true})
  requireThat(result.status === 0,options.code ?? 'INVALID_CHECKOUT',3)
  return result.stdout
}

export function blob(root:string, revision:string) {
  return gitBytes(root,['cat-file','blob',revision],{code:'INVALID_PACKET'})
}

export function runGit(...args:Parameters<typeof gitBytes>) {
  return gitBytes(...args).toString('utf8').trim()
}

export function git(root:string,...args:string[]) {
  return runGit(root,args)
}

export const implementation = fileURLToPath(new URL('../../../',import.meta.url))

export function checkout(binding: Binding, path: string) {
  requireThat(path && existsSync(path) && lstatSync(path).isDirectory(),'INVALID_CHECKOUT',3)
  const root = realpathSync.native(resolve(path))
  for (const forbidden of [binding.root,realpathSync.native(home()),realpathSync.native(implementation)]) {
    requireThat(relative(root,forbidden) && !inside(forbidden,root) && !inside(root,forbidden),'INVALID_CHECKOUT',3)
  }
  requireThat(!relative(root,git(root,'rev-parse','--show-toplevel')),'INVALID_CHECKOUT',3)
  return root
}

function packets(root:string, project:string, create:boolean) {
  let dir = root
  for (const part of ['projects',project,'packets']) {
    dir = join(dir,part)
    if (!existsSync(dir) && create) mkdirSync(dir)
    requireThat(existsSync(dir) && lstatSync(dir).isDirectory(),'INVALID_PACKET')
  }
  return dir
}

function readFile(file:string) {
  const stat = lstatSync(file)
  requireThat(stat.isFile() && stat.nlink === 1,'INVALID_PACKET')
  return readFileSync(file)
}

function load(dir:string, project:string, packet:string) {
  requireThat(uuid.safeParse(packet).success && lstatSync(dir).isDirectory(),'INVALID_PACKET')
  const folder = join(dir,'records')
  requireThat(lstatSync(folder).isDirectory() && readdirSync(dir).length === 2 &&
    readdirSync(folder).length > 0,'INVALID_PACKET')
  return validatePacket(project,packet,readdirSync(folder).length+1,file=>readFile(join(dir,file)))
}

export function validatePacket(project:string, packet:string, count:number, read:(file:string)=>Buffer) {
  const info = manifestSchema.safeParse(JSON.parse(read('manifest.json').toString('utf8')))
  requireThat(info.success && info.data.project_id === project && info.data.packet_id === packet &&
    count === info.data.records.length+1,'INVALID_PACKET')
  const records = info.data.records.map(item=>{
    const ext = item.path.endsWith('.md') ? '.md' : '.json'
    requireThat(item.path === 'records/' + item.id + ext,'INVALID_PACKET')
    const bytes = read(item.path)
    requireThat(hash(bytes) === item.sha256,'INVALID_PACKET')
    const record = decode(ext === '.md' ? 'wiki' : '',bytes.toString('utf8'))
    shared(record)
    requireThat(record.id === item.id && record.project_id === project &&
      relativeFile(record) === item.path && encode(record) === bytes.toString('utf8'),'INVALID_PACKET')
    return record
  })
  const expected = manifest(project,records)
  requireThat(inputDigest('manifest',expected) === inputDigest('manifest',info.data),'INVALID_PACKET')
  const index = new Map(records.map(r=>[r.id,r]))
  for (const r of records) for (const ref of r.refs) {
    const dst = index.get(ref.dst)
    if (dst) requireThat(ref.expected_digest === hash(encode(dst)) && r !== dst &&
      ((ref.relation === 'evidence' && dst.kind === 'evidence') ||
       (ref.relation === 'previous' && dst.kind === 'handoff' && r.task_id === dst.task_id) ||
       (ref.relation === 'supersedes' && dst.kind === 'wiki')),'INVALID_PACKET')
  }
  return {info:expected,records}
}

export function previewPacket(p:Project, ids:string[], path:string) {
  const root = checkout(p.binding,path)
  return packetAt(p,ids,root)
}

function packetAt(p:Project,ids:string[],root:string) {
  const {info,records,digest:content} = prepare(p,ids)
  const expected = inputDigest('destination',[root,content])
  return {status:'review',digest:expected,manifest:info,additions:records}
}

export function exportPacket(p:Project, ids:string[], path:string, dry:boolean, digest?:string) {
  requireThat(dry !== !!digest && path)
  const root = checkout(p.binding,path)
  const preview = packetAt(p,ids,root)
  if (dry) return preview
  const {digest:expected,manifest:info,additions:records} = preview
  requireThat(digest === expected,'CONFLICT',3)
  const parent = packets(root,info.project_id,true)
  const dir = join(parent,info.packet_id)
  if (existsSync(dir)) {
    load(dir,info.project_id,info.packet_id)
    return {status:'unchanged',packet_id:info.packet_id}
  }
  const temp = mkdtempSync(join(parent,'.pending-'))
  mkdirSync(join(temp,'records'))
  for (const r of records) writeFileSync(join(temp,relativeFile(r)),encode(r),{flag:'wx',flush:true})
  writeFileSync(join(temp,'manifest.json'),JSON.stringify(info)+'\n',{flag:'wx',flush:true})
  renameSync(temp,dir)
  return {status:'exported',packet_id:info.packet_id}
}

export function importPackets(p:Project, from:string, trust?:string, remote?:{head:string,destination:string}) {
  const root = checkout(p.binding,from)
  const project = p.binding.project_id
  const parent = packets(root,project,false)
  const prefix = 'projects/' + project + '/packets'
  const head = git(root,'rev-parse','--verify','HEAD')
  const upstream = git(root,'for-each-ref','--format=%(upstream)','refs/heads/' + git(root,'branch','--show-current'))
  if (remote) requireThat(remote.head===head,'CONFLICT',3)
  else if (upstream) requireThat(git(root,'rev-parse',upstream) === head,'NOT_FAST_FORWARD',3)
  const tree = git(root,'ls-tree','-r','--name-only',head,'--',prefix).split('\n')
  const tracked = new Set(tree)
  const missing = new Set<string>()
  const incoming = new Map<string,Shared>()
  for (const name of readdirSync(parent).sort()) {
    const {info,records} = load(join(parent,name),project,name)
    for (const id of info.missing_source_ids) missing.add(id)
    for (const file of ['manifest.json',...info.records.map(item=>item.path)]) {
      const path = prefix + '/' + name + '/' + file
      requireThat(tracked.delete(path),'INVALID_PACKET')
      const bytes = readFile(join(root,path))
      requireThat(bytes.equals(blob(root,head+':'+path)),'INVALID_PACKET')
    }
    for (const record of records) {
      const other = incoming.get(record.id)
      requireThat(!other || encode(other) === encode(record),'CONFLICT',3)
      incoming.set(record.id,record)
    }
  }
  requireThat(!tracked.size && incoming.size && git(root,'rev-parse','HEAD') === head,'INVALID_PACKET')
  const wiki = [...incoming.values()].filter(r=>r.kind === 'wiki')
  const digest = remote ? inputDigest('receive',[project,head,remote.destination,[...incoming.values()]])
    : inputDigest('trust',[project,head,wiki])
  requireThat(!trust || trust === digest,'CONFLICT',3)
  const held:string[] = []
  const saved:string[] = []
  const skipped:string[] = []
  const pending = []
  for (const r of incoming.values()) {
    const prior = p.entries.get(r.id)
    if (prior) {
      if (prior.digest === hash(encode(r))) skipped.push(r.id)
      else held.push(r.id)
    } else if (p.diagnostics.some(path=>path.endsWith('/'+r.id+'.json') || path.endsWith('/'+r.id+'.md'))) {
      held.push(r.id)
    } else if ((remote || r.kind === 'wiki') && !trust) pending.push(r)
    else {
      p.save(r)
      saved.push(r.id)
    }
  }
  return {saved,skipped,held,pending,missing_source_ids:[...missing].sort(),...(pending.length ? {digest} : {})}
}
