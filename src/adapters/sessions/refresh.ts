import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { selectEvents } from '../../domain/session.js'
import { home, type Binding } from '../../store/bindings.js'
import { fillSession, setAside, settleAside, state, transaction } from '../../store/session-index.js'
import { discoverEntries } from './discover.js'
import { readSource } from './read.js'
import { loadSyncState, saveSyncState } from './sync-state.js'
import { runSync } from './sync.js'
import { withoutHostText } from './transcript.js'

// Earlier releases stored a message without its text when it only mentioned a token, a password or a long name.
// Raise this number when stored text can be recovered by reading the host's files again.
const VERSION = '1'
const marker = (b:Binding) => join(home(),'projects',b.project_id,'screened')
// An old copy may hold text the host wrote. Losing that is no loss.
const settle = (b:Binding) => transaction(b,true,p=>settleAside(p,body=>!!withoutHostText(body).trim()))
function current(b:Binding) {
  try { return readFileSync(marker(b),'utf8').trim()===VERSION } catch { return false }
}

// Runs once per project after a normal sync, so files stored by hand are known too. Returns the sessions that changed.
export async function refreshSessions(b:Binding) {
  if (current(b)) return []
  // An interrupted run left old copies aside. Settle them first.
  const changed = new Set<string>(settle(b))
  const saved = loadSyncState(b)
  if (saved?.status!=='active') return [...changed]
  const live = new Map(discoverEntries(saved.entries).filter(f=>f.host!=='agy' && !f.sidecar && !f.reason).map(f=>[f.file_key,f]))
  const found = new Map<string,NonNullable<ReturnType<typeof live.get>>>()
  for (const f of Object.values(saved.files)) {
    const file = live.get(f.file_key)
    if (f.session_key && f.status!=='excluded' && file && !found.has(f.session_key)) found.set(f.session_key,file)
  }
  const keep:string[] = [], moved = new Set<string>()
  transaction(b,true,p=>{
    const refs = new Set(p.db.prepare(`SELECT DISTINCT session_key FROM session_segments JOIN session_refs USING(segment_id)`).all()
      .map(r=>String(r.session_key)))
    for (const id of found.keys()) {
      const s = state(p,id)
      if (!s || s.excluded || s.dirty || !s.count) continue
      if (refs.has(id) || s.boundaries?.length) keep.push(id)
      else { setAside(p,id); moved.add(id) }
    }
  })
  const fill = async (ids:Iterable<string>) => {
    for (const id of ids) {
      const file = found.get(id)!
      try {
        const {batch} = await readSource(b,file.host,file.path)
        if (!batch) continue
        const fresh = new Map(selectEvents(b.project_id,batch).events.map(e=>[e.event_key,e]))
        if (transaction(b,true,p=>fillSession(p,id,fresh))) changed.add(id)
      } catch { /* the stored copy stays as it is */ }
    }
  }
  try {
    if (moved.size) {
      saveSyncState(b,{...saved,files:Object.fromEntries(Object.entries(saved.files).filter(([,f])=>!f.session_key || !moved.has(f.session_key)))},saved)
      await runSync(b,{},'manual')
    }
  } finally {
    for (const id of settle(b)) { changed.add(id); moved.delete(id) }
  }
  // What is left is linked to knowledge, or its file ends in the middle of a turn. Only its empty messages are filled.
  await fill([...keep,...moved])
  mkdirSync(join(home(),'projects',b.project_id),{recursive:true,mode:0o700})
  writeFileSync(marker(b),VERSION+'\n',{mode:0o600})
  return [...changed]
}
