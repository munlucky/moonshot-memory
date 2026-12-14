import { isAbsolute, join, resolve } from 'node:path'
import { existsSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { inputDigest, requireThat, uuid } from '../../domain/records.js'
import type { Binding } from '../../store/bindings.js'
import { encode, withProject } from '../../store/project.js'
import { relativeFile } from './packet.js'
import { blob, validatePacket, checkout, git, importPackets, previewPacket, runGit } from './share.js'

function clean(root:string) {
  requireThat(!git(root,'status','--porcelain','--untracked-files=all','--ignored'),
    'DIRTY_CHECKOUT',3)
}

const implementation = fileURLToPath(new URL('../../../',import.meta.url))

function endpoint(root:string, address:string) {
  if (!isAbsolute(address)) {
    if (/^file:\/\//i.test(address)) address = fileURLToPath(address)
    else {
      const scp = /^(?:[^/@:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(address)
      const url = scp ? new URL('ssh://'+scp[1]+'/'+scp[2]) : URL.parse(address)
      if (url) {
        const port = url.protocol==='ssh:' && url.port==='22' ? '' : url.port
        return ['git',url.hostname.toLowerCase(),port,url.pathname.replace(/\/$/,'').replace(/\.git$/,'')].join('|')
      }
    }
  }
  const path = resolve(root,address)
  const canonical = existsSync(path) ? realpathSync.native(path) : path
  return process.platform==='win32' ? canonical.toLowerCase() : canonical
}

function separate(root:string, url:string, project:string) {
  const selected = endpoint(root,url)
  for (const source of new Set([implementation,project])) {
    if (!existsSync(join(source,'.git'))) continue
    requireThat(selected!==endpoint(source,'.') && selected!==endpoint(source,'.git'),'INVALID_REMOTE',3)
    if (!git(source,'remote').split(/\r?\n/).includes('origin')) continue
    for (const flags of [[],['--push']]) {
      const urls = git(source,'remote','get-url',...flags,'--all','origin')
      for (const address of urls.split(/\r?\n/))
        requireThat(selected!==endpoint(source,address),'INVALID_REMOTE',3)
    }
  }
}

function target(root:string, remote:string, project:string) {
  requireThat(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(remote))
  const branch = git(root,'branch','--show-current')
  requireThat(branch,'INVALID_CHECKOUT',3)
  const ref = 'refs/heads/'+branch
  const head = git(root,'rev-parse','--verify','HEAD')
  const url = git(root,'remote','get-url','--all',remote)
  requireThat(url && !/[\r\n]/.test(url) && url === git(root,'remote','get-url','--push','--all',remote),
    'INVALID_REMOTE',3)
  separate(root,url,project)
  const destination = inputDigest('remote',[root,remote,url,ref])
  return {root,remote,branch,ref,head,destination,project}
}

type Target = ReturnType<typeof target>
function unchanged(t:Target) {
  const now = target(t.root,t.remote,t.project)
  requireThat(t.head===now.head && t.destination===now.destination,'CONFLICT',3)
  clean(t.root)
}

function fetchTip(t:Target) {
  runGit(t.root,['fetch','--no-tags','--no-recurse-submodules','--refmap=',
    t.remote,t.ref+':refs/remotes/'+t.remote+'/'+t.branch],{code:'FETCH_FAILED'})
  return git(t.root,'rev-parse','--verify','FETCH_HEAD^{commit}')
}

function advance(t:Target, tip:string) {
  unchanged(t)
  if (tip===t.head) return
  runGit(t.root,['merge-base','--is-ancestor',t.head,tip],{code:'NOT_FAST_FORWARD'})
  // Refuse edits, removals, links, executables and files outside immutable packets.
  const diff = git(t.root,'diff','--no-renames','--raw','--no-abbrev',t.head,tip,'--')
  const packets = new Map<string,Set<string>>()
  for (const line of diff.split('\n').filter(Boolean)) {
    const [meta,path] = line.split('\t')
    const match = /^projects\/([^/]+)\/packets\/([^/]+)\/(.+)$/.exec(path ?? '')
    requireThat(/^:000000 100644 0+ [a-f0-9]+ A$/.test(meta!) && match &&
      uuid.safeParse(match[1]).success && uuid.safeParse(match[2]).success,'INVALID_PACKET',3)
    const prefix = 'projects/'+match[1]+'/packets/'+match[2]
    const files = packets.get(prefix) ?? new Set<string>()
    files.add(match[3]!)
    packets.set(prefix,files)
  }
  for (const [prefix,files] of packets) {
    const parts = prefix.split('/')
    validatePacket(parts[1]!,parts[3]!,files.size,file=>{
      requireThat(files.has(file),'INVALID_PACKET',3)
      return blob(t.root,tip+':'+prefix+'/'+file)
    })
  }
  git(t.root,'merge','--ff-only','--no-overwrite-ignore',tip)
  requireThat(git(t.root,'rev-parse','HEAD')===tip,'CONFLICT',3)
}

type Preview = ReturnType<typeof previewPacket>
function commitPacket(t:Target, preview:Preview) {
  const {manifest,additions} = preview
  const prefix = 'projects/'+manifest.project_id+'/packets/'+manifest.packet_id
  const files = new Map(additions.map(r=>[relativeFile(r),encode(r)]))
  files.set('manifest.json',JSON.stringify(manifest)+'\n')
  const dir = resolve(t.root,git(t.root,'rev-parse','--absolute-git-dir'))
  const index = join(dir,'moonmem-'+randomUUID())
  const message = index+'.txt'
  const indexed = (...args:string[])=>runGit(t.root,args,{index})
  try {
    indexed('read-tree',t.head)
    for (const [name,bytes] of files) {
      const blob = runGit(t.root,['hash-object','-w','--stdin'],{input:bytes})
      indexed('update-index','--add','--cacheinfo','100644',blob,prefix+'/'+name)
    }
    const tree = indexed('write-tree')
    if (tree===git(t.root,'rev-parse',t.head+'^{tree}')) return
    requireThat(!git(t.root,'ls-tree',t.head,'--',prefix),'CONFLICT',3)
    writeFileSync(message,[
      'feat(memory): 검토한 개인 기억 패킷 추가','',
      '[배경 및 목적]','선택한 프로젝트 기억을 다른 작업 환경에서 복원한다.','',
      '[주요 변경 내역]',manifest.packet_id+' 패킷에 축약 기록 '+additions.length+'건을 추가한다.','',
      '[계약·불변조건]','공유 허용 필드와 검토한 목적지를 유지한다.','',
      '[검증 상태]','moonmem send 패킷 및 목적지 digest 대조 PASS. 제품 시험 NOT_RUN.',''
    ].join('\n'),{flag:'wx',mode:0o600})
    return git(t.root,'commit-tree',tree,'-p',t.head,'-F',message)
  } finally {
    for (const file of [index,message]) {
      try { unlinkSync(file) } catch (error) {
        if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error
      }
    }
  }
}

export function send(binding:Binding, path:string, remote:string, ids:string[], dry:boolean, digest?:string) {
  requireThat(dry !== (digest!==undefined))
  const root = checkout(binding,path)
  clean(root)
  const t = target(root,remote,binding.root)
  const preview = withProject(binding,p=>previewPacket(p,ids,root))
  const expected = inputDigest('send',[preview.digest,t.destination,t.head])
  const scope = {remote,branch:t.branch,head:t.head,packet_id:preview.manifest.packet_id}
  if (dry) return {...preview,...scope,digest:expected}
  requireThat(digest===expected,'CONFLICT',3)
  requireThat(fetchTip(t)===t.head,'NOT_FAST_FORWARD',3)
  const commit = commitPacket(t,preview)
  if (!commit) return {...scope,status:'unchanged'}
  unchanged(t)
  runGit(root,['-c','remote.'+remote+'.mirror=false','push','--no-follow-tags','--recurse-submodules=no',
    remote,commit+':'+t.ref],{code:'PUSH_FAILED'})
  advance(t,commit)
  return {...scope,status:'sent',head:commit}
}

export function receive(binding:Binding, path:string, remote:string, trust?:string) {
  requireThat(trust!=='')
  const root = checkout(binding,path)
  clean(root)
  const t = target(root,remote,binding.root)
  const head = fetchTip(t)
  advance(t,head)
  const result = withProject(binding,p=>importPackets(p,root,trust,{head,destination:t.destination}))
  return {remote,branch:t.branch,head,...result}
}
