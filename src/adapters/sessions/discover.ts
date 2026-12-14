import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { inputDigest, requireThat } from '../../domain/records.js'
import { home, inside } from '../../store/bindings.js'
import { fingerprint } from '../../store/recall-catalog.js'
import { agyReasons, maxDecoded } from './read.js'

export const scopeSchema=z.array(z.strictObject({
  source:z.enum(['codex','codex_archive','claude','qwen','agy_cli','agy_app']),
  root:z.string().min(1).refine(isAbsolute)
})).min(1)
export type ScopeEntry=z.infer<typeof scopeSchema>[number]
type Source=ScopeEntry['source']
export type Candidate={
  path:string, file_key:string, host:'codex'|'claude'|'qwen'|'agy', source:string,
  bytes:number, mark:string, reason?:string, unavailable?:boolean
}

function category(kind:Source,path:string) {
  const parts=path.toLowerCase().split(/[\\/]/)
  if (kind==='agy_cli'||kind==='agy_app') return {host:'agy',source:kind} as const
  if (kind==='codex'||kind==='codex_archive') {
    const archived=kind==='codex_archive'||parts.includes('archived_sessions')
    const format=/\.jsonl\.zst$/i.test(path)?'zst':'jsonl'
    return {host:'codex',source:(archived?'codex_archive_':'codex_')+format} as const
  }
  return {host:kind,source:parts.includes('subagents')?kind+'_subagents':kind}
}

export function readManifest(manifest:string) {
  const file=resolve(manifest)
  const stat=lstatSync(file,{bigint:true,throwIfNoEntry:false})
  requireThat(stat && stat.isFile() && stat.nlink===1n && stat.size<=1024*1024 &&
    !relative(file,realpathSync.native(file)),'UNSAFE_SOURCE')
  const raw=readFileSync(file,'utf8')
  const parsed=scopeSchema.safeParse(JSON.parse(raw))
  requireThat(parsed.success)
  const entries=parsed.data.map(entry=>({source:entry.source,root:resolve(entry.root)}))
  return {file,stat,raw,entries,manifestDigest:inputDigest('batch manifest',[raw,entries])}
}

export function discoverEntries(entries:ScopeEntry[]) {
  const candidates:Candidate[]=[]
  const seen=new Set<string>()
  const store=realpathSync.native(home())
  function visit(kind:Source,path:string) {
    const name=process.platform==='win32'?path.toLowerCase():path
    requireThat(!seen.has(name),'OVERLAPPING_SCOPE')
    seen.add(name)
    const {host,source}=category(kind,path)
    const item:Candidate={host,source,path,file_key:inputDigest('batch file',[kind,path]),bytes:0,mark:''}
    try {
      const s=lstatSync(path,{bigint:true})
      item.mark=fingerprint(s)
      item.bytes=s.isFile()?Number(s.size):0
      if (s.isSymbolicLink() || relative(path,realpathSync.native(path)) ||
          !relative(store,path) || inside(store,path)) item.reason='UNSAFE_SOURCE'
      else if (s.isDirectory()) {
        const names=readdirSync(path).sort()
        for (const child of names) visit(kind,join(path,child))
        return
      } else if (!s.isFile() || s.nlink!==1n) item.reason='UNSAFE_SOURCE'
      else if (host==='agy') item.reason=source==='agy_cli'?agyReasons.cli:agyReasons.app
      else if (!(host==='codex'?/\.jsonl(\.zst)?$/i:/\.jsonl$/i).test(path)) item.reason='UNSUPPORTED_FORMAT'
      else if (!item.bytes) item.reason='EMPTY_SOURCE'
      else if (item.bytes>maxDecoded && !/\.zst$/i.test(path)) item.reason='SOURCE_TOO_LARGE'
    } catch (error) {
      if (!(error as NodeJS.ErrnoException).errno) throw error
      item.unavailable=true
      item.reason='SOURCE_READ_FAILED'
    }
    candidates.push(item)
  }
  for (const entry of entries) visit(entry.source,resolve(entry.root))
  return candidates
}

// Inventory metadata before parsing any transcript. No implicit host home or linked tree.
export function discover(manifest:string) {
  const {file,stat,raw,entries}=readManifest(manifest)
  const candidates=discoverEntries(entries)
  return {candidates,entries,scope:inputDigest('batch scope',[file,fingerprint(stat),raw,candidates])}
}
