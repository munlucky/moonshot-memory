import { lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs'
import { dirname, join } from 'node:path'
import { key } from '../domain/session.js'
import { home, type Binding } from './bindings.js'
import { lookAll, readEarly, type Look } from './files.js'
import { identityOf } from './project.js'
import { fingerprint } from './recall-catalog.js'
import { maxBytes, parseState, transaction, type Kept, type State } from './session-index.js'

// What an unchanged run asks of a stored state.
export type Known=Pick<State,'excluded'|'dirty'|'count'|'next'|'cursor'>&{parser?:{finished:boolean}}
export type StateProof=NonNullable<ReturnType<typeof proveStates>>

// One proof for all stored sessions instead of one per session. The counts come from one statement, and the system
// looks at all files at once while this thread does something else. It holds only while current() does: no other
// connection has committed since before the first look, and the folders and the index are still the same.
export function proveStates(binding:Binding,ids:string[],busyTimeoutMs:number,kept:Kept) {
  try {
    const list=[...new Set(ids)].filter(id=>key.safeParse(id).success).sort()
    const opened=transaction(binding,false,p=>{
      const version=p.db.prepare('PRAGMA data_version')
      const before=version.get()!.data_version
      const counts=new Map(p.db.prepare(
        'SELECT session_key,count(*) n FROM session_events WHERE session_key IN (SELECT value FROM json_each(?)) GROUP BY session_key'
      ).all(JSON.stringify(list)).map(r=>[String(r.session_key),Number(r.n)]))
      const segments=p.db.prepare('SELECT session_key,segment_id FROM session_segments').all()
        .map(r=>join(p.root,'sessions',String(r.session_key),r.segment_id+'.jsonl'))
      return {root:p.root,version,before,counts,segments}
    },busyTimeoutMs,kept)
    const {root,version,before,counts}=opened
    const reader=kept.reader!,file=kept.file
    const path=(id:string)=>join(root,'collection',id+'.json')
    const linked=['session-links','episodes'].flatMap(name=>{
      try { return readdirSync(join(root,name)).filter(f=>!f.endsWith('.tmp')).map(f=>join(root,name,f)) } catch { return [] }
    })
    const paths=[...new Set([...list.map(path),...opened.segments,...linked])]
    const looks=new Map<string,Look>(),states=new Map<string,Known>()
    const looking=lookAll(paths)
    const ready=(async ()=>{
      ;(await looking).forEach((look,i)=>looks.set(paths[i]!,look))
      // Every state is read and validated in every run. A file that changed since its look is left to the ordinary window.
      const files=list.filter(id=>{
        const look=looks.get(path(id))
        return look && !(look instanceof Error) && look.isFile() && look.nlink===1n
      })
      for (let from=0;from<files.length;from+=256) {
        const part=files.slice(from,from+256),bytes=await readEarly(part.map(path),maxBytes)
        part.forEach((id,i)=>{
          const got=bytes[i]
          if (!got || fingerprint(got.stat)!==fingerprint(looks.get(path(id)) as BigIntStats)) return
          try { states.set(id,parseState(binding.project_id,id,got.chunk.toString('utf8'))) } catch { /* the ordinary read reports it */ }
        })
      }
    })().catch(()=>{})
    const current=()=>{
      try {
        if (kept.reader!==reader || kept.file!==file) return false
        reader.checkFolders()
        return identityOf(join(root,'index.sqlite'))===file && version.get()!.data_version===before &&
          lstatSync(join(root,'collection')).isDirectory()
      } catch { return false }
    }
    return {
      ready,looks,current,
      // Undefined: something is unusual, and the ordinary window decides what it is.
      async window<T>(ids:string[],accept:(s:Known,i:number)=>T|undefined):Promise<T[]|undefined> {
        await ready
        const items:T[]=[]
        for (const [i,id] of ids.entries()) {
          const s=states.get(id)
          if (!s || !s.excluded && (s.dirty || (counts.get(id)??0)!==s.count)) return
          const item=accept(s,i)
          if (item===undefined) break
          items.push(item)
        }
        return current() ? items : undefined
      }
    }
  } catch { return }
}

export class Ungrouped extends Error {}
// A preview stores nothing, so its files need one proof at the end instead of one after each file. Every file that was
// used must still be the discovered one in its place, and a session without a stored state must still have none.
// Otherwise nothing of the run counts, and it starts again with a proof for each file.
export function openGroup(binding:Binding) {
  const root=join(home(),'projects',binding.project_id)
  const items=new Map<string,string>(),claimed=new Set<string>(),files=new Set<string>()
  const list=()=>{
    const names=new Set<string>()
    for (const dir of ['collection','sessions']) {
      try { for (const name of readdirSync(join(root,dir))) names.add(name.toLowerCase().replace(/\.json$/,'')) }
      catch (error) { if ((error as NodeJS.ErrnoException).code!=='ENOENT') return }
    }
    return names
  }
  let names:Set<string>|undefined,listed=false
  return {
    item(path:string,mark:string) { items.set(path,mark) },
    opened(file:string) { files.add(file) },
    absent(id:string) {
      if (!listed) { listed=true; names=list() }
      if (!names || !key.safeParse(id).success || names.has(id)) return false
      claimed.add(id)
      return true
    },
    async holds() {
      try {
        const looks=await lookAll([...items.keys()])
        const marks=[...items.values()]
        if (!looks.every((s,i)=>!(s instanceof Error) && s.isFile() && s.nlink===1n && fingerprint(s)===marks[i])) return false
        for (const dir of new Set([...items.keys()].map(path=>dirname(path)))) if (realpathSync.native(dir)!==dir) return false
        if (claimed.size) {
          const now=list()
          if (!now || [...claimed].some(id=>now.has(id))) return false
        }
        return files.size<2 && [...files].every(file=>identityOf(join(root,'index.sqlite'))===file)
      } catch { return false }
    }
  }
}
export type Group=ReturnType<typeof openGroup>
