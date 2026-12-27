import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hash } from '../../domain/records.js'
import { replaceFile, stage } from '../../store/files.js'
import type { Project } from '../../store/project.js'

// A disposable hint, never evidence. A lost hint means a complete boundary pass. Capture
// the input BEFORE deriving anything so interrupted work and changed outputs are retried.
function stamp(file:string) {
  const s=lstatSync(file,{throwIfNoEntry:false})
  return s && [s.ino,s.size,s.mtimeMs,s.ctimeMs]
}
function stamps(root:string,name:string) {
  const dir=join(root,name)
  if (!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return []
  return readdirSync(dir).filter(x=>!x.endsWith('.tmp')).sort().map(x=>[x,stamp(join(dir,x))])
}

export function boundaryCache(p:Project,idleMs:number,now:number) {
  const path=join(p.root,'boundary-cache.json')
  let prior:Record<string,string>={}
  try {
    const file=lstatSync(path)
    if (file.isFile() && file.nlink===1) prior=JSON.parse(readFileSync(path,'utf8')) ?? {}
  } catch { /* first run or disposable cache missing */ }
  const next:Record<string,string>={}
  // New evidence, handoffs, or episode changes can change attribution even without new messages.
  const common=hash(JSON.stringify([1,idleMs,p.binding.project_id,
    p.db.prepare('SELECT id,digest FROM docs ORDER BY id').all(),
    p.db.prepare('SELECT * FROM session_refs ORDER BY owner_id,segment_id,first_seq').all(),
    stamps(p.root,'session-links'),stamps(p.root,'episodes')]))
  const segments=new Map<string,unknown[]>()
  for (const r of p.db.prepare('SELECT session_key,segment_id,digest FROM session_segments ORDER BY segment_id').all()) {
    const id=String(r.session_key)
    const parts=segments.get(id) ?? []
    parts.push([r.segment_id,r.digest,stamp(join(p.root,'sessions',id,r.segment_id+'.jsonl'))])
    segments.set(id,parts)
  }
  return {
    candidate(id:string,hint:unknown) {
      const mark=hash(JSON.stringify([common,hint,stamp(join(p.root,'collection',id+'.json')),segments.get(id)]))
      if (prior[id]===mark) { next[id]=mark; return }
      return (latest:number)=>{ if (now-latest>=idleMs) next[id]=mark }
    },
    finish() {
      const data=JSON.stringify(next)
      if (data===JSON.stringify(prior)) return
      try { replaceFile(stage(path,data),path) } catch { /* the next run can scan again */ }
    }
  }
}
