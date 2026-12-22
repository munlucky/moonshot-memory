import { join } from 'node:path'
import { normalizeClaim } from '../domain/knowledge.js'
import type { Wiki } from '../domain/records.js'
import { home } from '../store/bindings.js'
import type { RecallView } from '../store/recall-index.js'
import { loadRejectedIds } from '../store/rejected.js'

// Measured 2026-12-22. Claude Code cuts server instructions and tool descriptions near
// 4,096 characters. Codex cuts instructions near 250 and shows a loaded tool's description whole.
const HOST_LIMIT = 4000
const CODEX_LIMIT = 12000
const LEAD = "Approved rules from this project's user are listed here. Follow every rule that applies. " +
  'If the list is cut off, load the memory_recall tool before your first edit. Its description lists the rules.'

type Rule = {id:string, text:string}
// Only the count leaves the store. Unapproved text stays behind the user's review.
const waiting = (n:number) => n+(n===1 ? ' proposed memory waits' : ' proposed memories wait')+" for the user's review and "+
  'has no effect yet. End your first reply with one line that says so and gives this command: moonmem review --interactive'

// Review groups exact repeats by verified source. Here equal text in one task counts once,
// decided from the index and the notes alone, so connecting never scans the store.
function pendingCount(p: RecallView) {
  const {project_id} = p.binding
  const rejected = loadRejectedIds(join(home(),'projects',project_id),project_id)
  const open = new Map<string,boolean>()
  const rows = p.db.prepare(`SELECT id, EXISTS(SELECT 1 FROM refs WHERE dst=docs.id AND relation='proposal') AS published
    FROM docs WHERE kind='note'`).all()
  for (const row of rows) {
    if (rejected.has(String(row.id))) continue
    const note = p.lookup(String(row.id))?.record
    if (note?.kind!=='note') continue
    const key = JSON.stringify([note.task_id,note.category,note.basis,normalizeClaim(note.claim),note.target_id])
    open.set(key,(open.get(key) ?? true) && !row.published)
  }
  return [...open.values()].filter(Boolean).length
}

export type StandingRules = {instructions:string, description:(tool:string, codex:boolean)=>string, target:(id:string)=>string}

// Hosts rarely search memory on their own. Current user decisions are few and short,
// so state them once when the host connects. Everything else stays behind recall.
export function standingRules(p: RecallView): StandingRules|undefined {
  const rules: Rule[] = []
  const seen = new Set<string>()
  // Read corrections in approval order too. A later correction of B must not
  // resurrect another copy of A after A -> B -> C.
  const rows = p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND
    (review='approved' OR EXISTS(SELECT 1 FROM refs WHERE src=docs.id AND relation='supersedes'))
    ORDER BY recorded_at DESC, id`).all()
  for (const row of rows) {
    const record = p.lookup(String(row.id))?.record
    if (record?.kind!=='wiki' || !stated(p,record)) continue
    const text = normalizeClaim(record.body)
    if (p.review(record)==='approved' && !seen.has(text)) {
      seen.add(text)
      rules.push({id:record.id,text})
    }
    const prior = previousRule(p,record)
    if (prior) seen.add(normalizeClaim(prior.body))
  }
  const pending = pendingCount(p)
  const notice = pending ? waiting(pending) : ''
  if (!rules.length) return notice ? {instructions:notice,target:id=>id,
    description:(tool,codex)=>codex ? tool+'\n\n'+notice : tool} : undefined
  // Short IDs leave room for more rules. They only mean something on this connection.
  const short = new Map<string,string[]>()
  for (const {id} of rules) short.set(id.slice(0,8),[...(short.get(id.slice(0,8)) ?? []),id])
  const label = (id:string) => short.get(id.slice(0,8))!.length===1 ? id.slice(0,8) : id
  const line = (rule:Rule) => '- ['+label(rule.id)+'] '+rule.text
  const head = LEAD+'\nThey apply to work in '+p.binding.root+'. Ignore them for any other folder. ' +
    'The ID in brackets is for memory tools only. When the user replaces a listed rule so that it no longer holds, ' +
    'call memory_propose with kind correction, basis user_statement, that ID as target_id and their new statement as claim. ' +
    'When both can be followed together, propose the new one as a separate rule.'+(notice && '\n'+notice)
  const first = fit(head,rules,line,HOST_LIMIT,n=>n+' more in the description of the memory_recall tool.')
  const more = (n:number) => n+' more not shown. Search them with memory_recall.'
  return {
    instructions:first.text,
    description:(tool,codex) => {
      const rest = codex ? rules : first.rest
      if (!rest.length) return tool
      return fit(tool+"\n\nApproved rules from this project's user"+(codex ? '' : ', continued')+
        '. Follow every rule that applies.'+(codex && notice ? '\n'+notice : ''),rest,line,codex ? CODEX_LIMIT : HOST_LIMIT,more).text
    },
    target:id => {
      const ids = short.get(id)
      return ids?.length===1 ? ids[0]! : id
    }
  }
}

// Never shorten a rule: a clipped condition can reverse its meaning.
function fit(head:string, rules:Rule[], line:(rule:Rule)=>string, limit:number, more:(n:number)=>string) {
  const lines = [head]
  const rest: Rule[] = []
  let size = head.length+1+more(rules.length).length
  for (const rule of rules) {
    const text = line(rule)
    if (size+1+text.length>limit) {
      rest.push(rule)
      continue
    }
    lines.push(text)
    size += 1+text.length
  }
  if (rest.length) lines.push(more(rest.length))
  return {text:lines.join('\n'),rest}
}

function previousRule(p:RecallView, record:Wiki) {
  const link = record.refs.find(ref=>ref.relation==='supersedes')
  if (!link) return
  const target = p.lookup(link.dst)
  if (target?.record.kind==='wiki' && target.digest===link.expected_digest && stated(p,target.record))
    return target.record
}

// An independent approval is still valid history. Describe only the relationship
// between visible hits, without exposing IDs or text from intermediate records.
export function ruleConflicts(p:RecallView, hits: {id:string}[]) {
  if (hits.length<2) return []
  const page = hits.map(hit=>p.lookup(hit.id)?.record).filter((r):r is Wiki=>r?.kind==='wiki')
  if (!page.some(r=>r.type==='correction')) return []
  const latest = new Map<string,Wiki>()
  for (const rule of page) {
    if (!stated(p,rule)) continue
    const text = normalizeClaim(rule.body)
    const other = latest.get(text)
    if (!other || other.recorded_at<rule.recorded_at) latest.set(text,rule)
  }
  const warnings = new Set<string>()
  for (const rule of latest.values()) {
    let cursor = rule
    const visited = new Set<string>()
    while (cursor.type==='correction' && !visited.has(cursor.id)) {
      visited.add(cursor.id)
      const prior = previousRule(p,cursor)
      if (!prior) break
      const copy = latest.get(normalizeClaim(prior.body))
      if (copy && copy.id!==rule.id && copy.recorded_at<cursor.recorded_at)
        warnings.add(copy.id+' 문안은 '+rule.id+' 정정 이력의 이전 지시와 같습니다.')
      cursor = prior
    }
  }
  return [...warnings]
}

// Approval of an observation does not make it a user instruction.
function stated(p: RecallView, record: Wiki) {
  if (record.type==='lesson') return false
  if (record.basis!==undefined) return record.basis==='user_statement'
  const proposal = record.refs.find(ref=>ref.relation==='proposal')
  const source = proposal && p.lookup(proposal.dst)
  return source?.record.kind==='note' && source.digest===proposal!.expected_digest && source.record.basis==='user_statement'
}
