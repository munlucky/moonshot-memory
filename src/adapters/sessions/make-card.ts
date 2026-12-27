import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { autoOn, excludedFolder } from '../../store/auto-loop.js'
import type { Binding } from '../../store/bindings.js'
import { defaultExecHost, type ExtractHost, type HostExtractorFn } from '../../store/session-extract-bridge.js'
import { checkpoint } from '../../store/sessions.js'
import { logUsage } from '../../store/usage-log.js'
import { anchor, CARD_PROMPT, loadCards, lockCards, readCard, saveCards, sessionText, type Card } from '../../store/work-card.js'
import { checkpointSource } from './checkpoint.js'
import { discoverEntries } from './discover.js'
import { loadSyncState } from './sync-state.js'
import { checkRoot } from './transcript.js'

const QUIET_MS = 3*60_000
const FRESH_MS = 2*86400_000
const PER_DAY = 12
const DAY = 86400_000

// Other projects' files lie in the same folders. Their first rows already say so.
function folderOf(path:string) {
  const fd = openSync(path,'r')
  try {
    const bytes = Buffer.alloc(512*1024), n = readSync(fd,bytes,0,bytes.length,0)
    const hit = /"cwd":("(?:[^"\\]|\\.)*")/.exec(bytes.toString('utf8',0,n))
    return hit ? JSON.parse(hit[1]!) as string : undefined
  } catch { return } finally { closeSync(fd) }
}

// Stores the newest quiet session up to its last finished turn and notes where it stands. One model call at most.
export async function makeCard(b:Binding, {ended=false,execHost=defaultExecHost}:{ended?:boolean,execHost?:HostExtractorFn}={}) {
  if (!autoOn() || excludedFolder(b.root)) return {made:false,reason:'disabled'}
  const saved = loadSyncState(b)
  if (saved?.status!=='active') return {made:false,reason:'not collected'}
  const unlock = lockCards(b)
  if (!unlock) return {made:false,reason:'already running'}
  try {
    const now = Date.now(), before = loadCards(b)
    const made = before.made.filter(at=>now-Date.parse(at)<DAY)
    if (made.length>=PER_DAY || (before.wait_until && Date.parse(before.wait_until)>now)) return {made:false,reason:'enough for now'}
    const files = discoverEntries(saved.entries).filter(f=>!f.reason && !f.sidecar && (f.source==='claude' || f.source==='codex_jsonl'))
      .map(f=>({...f,changed:statSync(f.path).mtimeMs})).filter(f=>now-f.changed<FRESH_MS).sort((x,y)=>y.changed-x.changed)
    const positions=new Map([...before.cards,...before.read].map(c=>[c.session_key,c.events]))
    for (const f of files) {
      if (!ended && now-f.changed<QUIET_MS) continue
      const prior=saved.files[f.file_key]
      if (prior?.status==='synced' && prior.mark===f.mark && prior.session_key && positions.has(prior.session_key)) {
        const current=checkpoint(b,prior.session_key)
        if (current && positions.get(prior.session_key)!>=current.count) { if (ended) break; continue }
      }
      const cwd = folderOf(f.path)
      try { checkRoot(b,cwd) } catch { continue }
      const host = f.host as ExtractHost
      let result
      try { result=await checkpointSource(b,host,f.path) } catch { continue }
      const id = loadSyncState(b)?.files[f.file_key]?.session_key
      if (!id) continue
      const events=result.events
      if ((positions.get(id) ?? -1)>=events) { if (ended) break; continue }
      const {at,said,text} = sessionText(b,id,events)
      // A program or another agent wrote every prompt of such a session.
      if (!said.length) continue
      if (!autoOn() || excludedFolder(b.root) || loadSyncState(b)?.status!=='active') return {made:false,reason:'disabled'}
      made.push(new Date(Date.now()).toISOString())
      saveCards(b,{...before,made})
      const res = execHost(host,CARD_PROMPT,text,b.root,'Write the work card of the session provided on stdin.')
      const latest = loadCards(b)
      const rest = {cards:latest.cards.filter(c=>c.session_key!==id),read:latest.read.filter(c=>c.session_key!==id)}
      logUsage(b.project_id,{type:'card',host,ok:res.ok,...(res.limit && {limit:true}),cost_usd:res.cost_usd})
      if (!res.ok) {
        saveCards(b,{...latest,made,wait_until:new Date(now+(res.limit ? 6 : 1)*3600_000).toISOString()})
        return {made:false,reason:res.limit ? 'limit' : 'failed'}
      }
      const found = readCard(res.text,said)
      const card:Card|undefined = found && {session_key:id,host,events,at,...anchor(cwd!,at),...found}
      const all=[...rest.cards,...(card ? [card] : [])].sort((x,y)=>Date.parse(x.at)-Date.parse(y.at))
      // Evict only the card text. Keep the read position until the session itself is removed.
      const read=[...rest.read,...all.slice(0,-10).map(({session_key,events})=>({session_key,events}))]
      if (!card) read.push({session_key:id,events})
      saveCards(b,{cards:all.slice(-10),read,made})
      return {made:!!card,...(card ? {goal:card.goal} : {reason:'nothing to go on from'})}
    }
    return {made:false,reason:'nothing new'}
  } finally { unlock() }
}
