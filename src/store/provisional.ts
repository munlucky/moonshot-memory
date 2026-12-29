import { missingExtraction } from './extraction-source.js'
import { join } from 'node:path'
import { order } from '../domain/records.js'
import { compareClaims, normalizeClaim } from '../domain/knowledge.js'
import { codeLike } from '../domain/session-extract.js'
import { safeText } from '../domain/screen.js'
import { AUTO_TASK, currentRules } from '../retrieval/standing-rules.js'
import { home, type Binding } from './bindings.js'
import { withQuery, type RecallView } from './recall-index.js'
import { loadRejectedIds } from './rejected.js'

// Knowledge in use before the user confirmed it. It is only an open proposal with an end date in the auto state:
// memory tools, rule files and shared packets never see it, and losing the state only ends it early.
export type Provisional = {proposal_id:string, said:string, until:string}

export const PROVISIONAL_MS = 21*86400_000
const SHOWN = 5
// The first localeCompare of a process loads the tables of a language. UTC times have the same order without them.
const UTC = /^[\d:.T-]+Z$/
const newest = (a:string, b:string) => UTC.test(a) && UTC.test(b) ? order(a,b) : a.localeCompare(b)
const BYTES = 2000

const HEAD = 'Unconfirmed temporary memory (미확인 임시 기억), learned from what the user said in earlier sessions. The current code, the repository ' +
  'SOT, the approved rules and what the user says now always come first. Use an item only where it fits this request, and say so in a few words when you do. It never permits a push, a deletion or skipping a question. ' +
  'If the user says that one is wrong ("아니야", "no"), run: moonmem undo ID. If the user confirms one, run: moonmem answer ID yes'

// Stored claims end with the user's words. Compare the rules themselves.
export const bare = (text:string) => text.replace(/ \((?:user said|사용자 원문|reason|이유): [^]*\)$/,'')

export function conflicts(claim:string, other:string) {
  const c = compareClaims(bare(claim),bare(other))
  return c?.relation==='conflicting' && c.score>=0.6
}

const rejected = (b:Binding) => loadRejectedIds(join(home(),'projects',b.project_id),b.project_id)
const published = (p:RecallView, id:string) => !!p.db.prepare("SELECT 1 FROM refs WHERE dst=? AND relation='proposal'").get(id)

// A statement about the code is outdated by the next change, and a pasted report of an agent looks like one. Only a rule may hold it.
// Newest statement first. An older one that says the same or the opposite of a newer one or of a rule is left out.
export function liveProvisional(b:Binding, items:Provisional[], now=Date.now()) {
  const open = items.filter(i=>Date.parse(i.until)>now).sort((x,y)=>newest(y.said,x.said))
  if (!open.length) return []
  const gone = rejected(b)
  return withQuery(b,p=>{
    const known = currentRules(p).rules.map(r=>r.text)
    return open.flatMap(item=>{
      const note = gone.has(item.proposal_id) || published(p,item.proposal_id) ? undefined : p.lookup(item.proposal_id)?.record
      if (note?.kind!=='note' || missingExtraction(p,note)) return []
      const text = safeText(normalizeClaim(note.claim))
      if (codeLike(bare(text))) return []
      if (known.some(k=>normalizeClaim(bare(k))===normalizeClaim(bare(text)) || conflicts(text,k))) return []
      known.push(text)
      return [{...item,text}]
    })
  })
}

// Proposals of the auto loop that have no effect any more. The user may say the same again, and then it counts as new.
export function idleProposals(b:Binding, inUse:Set<string>) {
  const gone = rejected(b)
  return withQuery(b,p=>new Set(p.db.prepare("SELECT id FROM docs WHERE kind='note' AND task_id=?").all(AUTO_TASK)
    .map(r=>String(r.id)).filter(id=>!inUse.has(id) && !gone.has(id) && !published(p,id))))
}

export function provisionalBlock(b:Binding, items:Provisional[], room:number, now=Date.now()) {
  const lines: string[] = []
  let left = Math.min(BYTES,room)-Buffer.byteLength(HEAD)
  for (const {proposal_id,said,text} of liveProvisional(b,items,now)) {
    if (lines.length===SHOWN) break
    const line = `- [${proposal_id.slice(0,8)}] ${text} (${said.slice(0,10)})`
    const size = Buffer.byteLength(line)+1
    if (size>left) continue
    left -= size
    lines.push(line)
  }
  return lines.length ? [HEAD,...lines].join('\n') : ''
}
