import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from '../../domain/z.js'
import { inputDigest, requireThat, uuid } from '../../domain/records.js'
import { home, inside } from '../../store/bindings.js'
import { look, lookAll, type Look } from '../../store/files.js'
import { fingerprint } from '../../store/recall-catalog.js'
import { maxDecoded } from './limits.js'
import { agyPath, agyReasons, agyScopeBlocks, agyTarget, conversations, type AgyAccess } from './agy-scope.js'

export const scopeSchema=z.array(z.strictObject({
  source:z.enum(['codex','codex_archive','claude','qwen','agy_cli','agy_app']),
  root:z.string().min(1).refine(isAbsolute),
  conversations:conversations.optional()
}).refine(e=>!e.conversations || e.source==='agy_cli' || e.source==='agy_app')).min(1)
export type ScopeEntry=z.infer<typeof scopeSchema>[number]
type Source=ScopeEntry['source']
export type Candidate={
  path:string, file_key:string, host:'codex'|'claude'|'qwen'|'agy', source:string,
  bytes:number, mark:string, reason?:string, unavailable?:boolean, sidecar?:boolean, agy?:AgyAccess
}

export function hasPairedClaudeSubagentJsonl(path:string):boolean {
  const match=/^(.+)\.meta\.json$/i.exec(basename(path))
  if (!match) return false
  const pairPath=join(dirname(path),match[1]!+'.jsonl')
  const stat=lstatSync(pairPath,{bigint:true,throwIfNoEntry:false})
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.nlink!==1n) return false
  try {
    return !relative(pairPath,realpathSync.native(pairPath))
  } catch {
    return false
  }
}

export function isPairedClaudeSubagentMeta(host:Candidate['host'],source:string,path:string):boolean {
  return host==='claude' && source==='claude_subagents' && hasPairedClaudeSubagentJsonl(path)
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
  let value:unknown
  try {value=JSON.parse(raw)} catch {requireThat(false,'INVALID_INPUT')}
  const parsed=scopeSchema.safeParse(value)
  requireThat(parsed.success)
  const entries=parsed.data.map(entry=>({...entry,root:resolve(entry.root)}))
  return {file,stat,raw,entries,manifestDigest:inputDigest('batch manifest',[raw,entries])}
}

const disjointRoots=(roots:string[])=>roots.every((root,i)=>roots.every((other,j)=>i===j ||
  (relative(root,other)!=='' && !inside(root,other))))

// A discovered file is still the same candidate while its own identity, size and times are unchanged and its
// folder still resolves to exactly the discovered path. Anything else goes through discovery again, which
// also decides the reason. Discovery compared the path with the store. The caller watches the store itself.
export const separateScopes=(entries:ScopeEntry[])=>disjointRoots(entries.map(e=>resolve(e.root)))
export function candidateRecheck(entries:ScopeEntry[]) {
  const disjoint=separateScopes(entries)
  return (item:Candidate)=>{
    if (!disjoint) return false
    const s=lstatSync(item.path,{bigint:true,throwIfNoEntry:false})
    if (!s?.isFile() || s.nlink!==1n || fingerprint(s)!==item.mark) return false
    const dir=dirname(item.path)
    try { return realpathSync.native(dir)===dir } catch { return false }
  }
}

// After full discovery in this cycle, recheck only the path being checkpointed.
// Overlapping scopes still require the full walk to reject duplicate candidates.
export function discoverEntries(entries:ScopeEntry[], recheck?:string) {
  const walk=walkEntries(entries,recheck)
  let step=walk.next()
  while (!step.done) step=walk.next(step.value.map(look))
  return step.value
}
// The same walk. The system looks at all members of a folder at once.
export async function discoverTogether(entries:ScopeEntry[]) {
  const walk=walkEntries(entries)
  let step=walk.next()
  while (!step.done) step=walk.next(await lookAll(step.value))
  return step.value
}
// Yields the paths to look at next and receives one look for each.
function* walkEntries(entries:ScopeEntry[], recheck?:string):Generator<string[],Candidate[],Look[]> {
  if (recheck) {
    const roots=entries.map(e=>resolve(e.root))
    const disjoint=disjointRoots(roots)
    const target=recheck
    if (disjoint) entries=entries.filter(e=>!relative(e.root,target) || inside(e.root,target))
    else recheck=undefined
  }
  const blocked=agyScopeBlocks(entries)
  const candidates:Candidate[]=[]
  const seen=new Set<string>()
  const store=realpathSync.native(home())
  function* visit(entry:ScopeEntry,path:string,s:Look,parentCanonical=false):Generator<string[],void,Look[]> {
    const kind=entry.source
    const name=process.platform==='win32'?path.toLowerCase():path
    requireThat(!seen.has(name),'OVERLAPPING_SCOPE')
    seen.add(name)
    const {host,source}=category(kind,path)
    const item:Candidate={host,source,path,file_key:inputDigest('batch file',[kind,path]),bytes:0,mark:''}
    const route=host==='agy'?agyPath(kind,path):undefined
    if (host==='agy' && entry.conversations) {
      requireThat(route,'UNSUPPORTED_SOURCE')
      if (blocked[source]) item.reason=blocked[source]
      if (!route.remaining.length) item.agy={entry:{...entry,
        conversations:entry.conversations.filter(c=>c.conversation_id===route.id)}}
    }
    try {
      if (s instanceof Error) throw s
      item.mark=fingerprint(s)
      item.bytes=s.isFile()?Number(s.size):0
      const needsRealpath=!parentCanonical || s.isSymbolicLink() || !s.isFile()
      if (s.isSymbolicLink() || (needsRealpath && relative(path,realpathSync.native(path))) ||
          !relative(store,path) || inside(store,path)) item.reason='UNSAFE_SOURCE'
      else if (s.isDirectory()) {
        if (route && !route.remaining.length) {
          item.reason='UNSAFE_SOURCE'
          candidates.push(item)
          return
        }
        const next=route?.remaining[0]
        // Re-read every directory on the way to the file, preserving exact spelling.
        let names=readdirSync(path)
        if (recheck && inside(path,recheck)) {
          const child=relative(path,recheck).split(sep,1)[0]!
          const key=process.platform==='win32'?child.toLowerCase():child
          names=names.filter(n=>(process.platform==='win32'?n.toLowerCase():n)===key)
        }
        names.sort()
        const children:string[]=[]
        for (const child of names) {
          if (host==='agy' && route && (next===null ? !uuid.safeParse(child).success : child!==next)) continue
          if (host==='agy' && !route && !entry.conversations &&
            lstatSync(join(path,child)).isDirectory()) continue
          children.push(join(path,child))
        }
        const looks=yield children
        for (const [i,child] of children.entries()) yield* visit(entry,child,looks[i]!,true)
        return
      } else if (!s.isFile() || s.nlink!==1n) item.reason='UNSAFE_SOURCE'
      else if (host==='agy' && !item.agy) item.reason=source==='agy_cli'?agyReasons.cli:agyReasons.app
      else if (!(host==='codex'?/\.jsonl(\.zst)?$/i:/\.jsonl$/i).test(path)) {
        item.sidecar=true
        item.reason=isPairedClaudeSubagentMeta(host,source,path)?'SIDECAR_META_JSON':'UNSUPPORTED_FORMAT'
      }
      else if (!item.bytes) item.reason='EMPTY_SOURCE'
      else if (item.bytes>maxDecoded && !/\.zst$/i.test(path)) item.reason='SOURCE_TOO_LARGE'
    } catch (error) {
      if (!(error as NodeJS.ErrnoException).errno) throw error
      item.unavailable=true
      item.reason='SOURCE_READ_FAILED'
    }
    candidates.push(item)
  }
  for (const entry of entries) {
    const root=resolve(entry.root)
    yield* visit(entry,root,(yield [root])[0]!)
  }
  return candidates
}

export function singleAgyAccess(manifest:string,path:string) {
  const {entries,file,stat,manifestDigest}=readManifest(manifest)
  const matches=entries.filter(entry=>entry.conversations && agyTarget(entry,resolve(path)))
  requireThat(matches.length===1,'UNSUPPORTED_SOURCE')
  const entry=matches[0]!
  const reason=agyScopeBlocks(entries)[entry.source]
  requireThat(!reason,reason)
  return {access:{entry},manifestDigest:inputDigest('agy file scope',[file,fingerprint(stat),manifestDigest])}
}

// Inventory metadata before parsing any transcript. No implicit host home or linked tree.
export function discover(manifest:string) {
  const {file,stat,raw,entries}=readManifest(manifest)
  const candidates=discoverEntries(entries)
  return {candidates,entries,scope:inputDigest('batch scope',[file,fingerprint(stat),raw,candidates])}
}
