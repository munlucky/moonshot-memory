import { join } from 'node:path'
import { normalizeClaim } from '../domain/knowledge.js'
import type { Wiki } from '../domain/records.js'
import { safeText } from '../domain/screen.js'
import { appendPersonal, everywhere } from '../store/everywhere.js'
import { home, type Binding } from '../store/bindings.js'
import { withQuery, type RecallView } from '../store/recall-index.js'
import { loadRejectedIds } from '../store/rejected.js'
import { createHash } from 'node:crypto'
import { refreshRules, RULES_FILE, RULES_FILE_LIMIT, ruleFile } from './rule-file.js'

// Measured 2026-12-22. Claude Code cuts server instructions and tool descriptions near
// 4,096 characters. Codex cuts instructions near 250 and shows a loaded tool's description whole.
const HOST_LIMIT = 4000
const characters=(text:string)=>text.length
const CODEX_LIMIT = 12000
const LEAD = "Approved rules from this project's user are listed here. Follow every rule that applies. " +
  'If the list is cut off, load the memory_recall tool before your first edit. Its description lists the rules.'

type Rule = {id:string, text:string, lesson?:true}
// Only the count leaves the store. Unapproved text stays behind the user's review.
const waiting = (n:number) => n+(n===1 ? ' proposed memory waits' : ' proposed memories wait')+" for the user's review and "+
  'has no effect yet. End your first reply with one line that says so and gives this command: moonmem review --interactive'

// The auto loop asks about its own finds, so they are not counted here.
export const AUTO_TASK = 'auto'

// Review groups exact repeats by verified source. Here equal text in one task counts once,
// decided from the index and the notes alone, so connecting never scans the store.
export function pendingCount(p: RecallView) {
  const {project_id} = p.binding
  const rejected = loadRejectedIds(join(home(),'projects',project_id),project_id)
  const open = new Map<string,boolean>()
  const rows = p.db.prepare(`SELECT id, EXISTS(SELECT 1 FROM refs WHERE dst=docs.id AND relation='proposal') AS published
    FROM docs WHERE kind='note'`).all()
  for (const row of rows) {
    if (rejected.has(String(row.id))) continue
    const note = p.lookup(String(row.id))?.record
    if (note?.kind!=='note' || note.task_id===AUTO_TASK) continue
    const key = JSON.stringify([note.task_id,note.category,note.basis,normalizeClaim(note.claim),note.target_id])
    open.set(key,(open.get(key) ?? true) && !row.published)
  }
  return [...open.values()].filter(Boolean).length
}

export type StandingRules = {instructions:string, description:(tool:string, client:string)=>string, target:(id:string)=>string}

function ruleRows(p:RecallView) {
  return p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND
    (review='approved' OR EXISTS(SELECT 1 FROM refs WHERE src=docs.id AND relation='supersedes'))
    ORDER BY recorded_at DESC, id`).all()
}

// Only verified lessons can select their evidence for the second batch.
export async function prepareRules(p:RecallView & {prefetch(ids:string[]):Promise<void>}) {
  const ids = ruleRows(p).map(row=>String(row.id))
  await p.prefetch(ids)
  await p.prefetch(ids.flatMap(id=>{
    const r = p.lookup(id)?.record
    if (r?.kind!=='wiki' || r.type!=='lesson' || p.review(r)!=='approved') return []
    return r.refs.filter(ref=>ref.relation==='evidence').map(ref=>ref.dst)
  }))
}

// Hosts rarely search memory on their own. Current user decisions are few and short,
// so state them once when the host connects. Everything else stays behind recall.
export function currentRules(p: RecallView) {
  const rules: Rule[] = []
  const seen = new Set<string>()
  // Read corrections in approval order too. A later correction of B must not
  // resurrect another copy of A after A -> B -> C.
  const rows = ruleRows(p)
  for (const row of rows) {
    const record = p.lookup(String(row.id))?.record
    if (record?.kind!=='wiki' || !stated(p,record)) continue
    const text = normalizeClaim(record.body)
    if (p.review(record)==='approved' && !seen.has(text)) {
      seen.add(text)
      rules.push({id:record.id,text:safeText(text)})
    }
    const prior = previousRule(p,record)
    if (prior) seen.add(normalizeClaim(prior.body))
  }
  // Short IDs leave room for more rules. They only mean something in this project.
  const short = new Map<string,string[]>()
  for (const {id} of rules) short.set(id.slice(0,8),[...(short.get(id.slice(0,8)) ?? []),id])
  const label = (id:string) => short.get(id.slice(0,8))!.length===1 ? id.slice(0,8) : id
  return {rules,short,line:(rule:Rule) => '- ['+label(rule.id)+'] '+rule.text}
}

const CORRECT = 'The ID in brackets is for memory tools only. When the user replaces a listed rule so that it no longer holds, ' +
  'call memory_propose with kind correction, basis user_statement, that ID as target_id and their new statement as claim. ' +
  'When both can be followed together, propose the new one as a separate rule.'

// Hosts never searched for approved lessons on their own (H88: 2/8, the same as no memory).
// A lesson is a past observation, so it carries the date and files of the check that backed it.
function approvedLessons(p: RecallView) {
  const rows = p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved' ORDER BY recorded_at DESC, id`).all()
  const lessons: string[] = []
  for (const row of rows) {
    const record = p.lookup(String(row.id))?.record
    if (record?.kind!=='wiki' || record.type!=='lesson') continue
    let latest: {at:string, paths:string[]}|undefined
    for (const ref of record.refs) {
      if (ref.relation!=='evidence') continue
      const found = p.lookup(ref.dst)
      const check = found && found.digest===ref.expected_digest ? found.record : undefined
      if (check?.kind==='evidence' && check.source==='check' && check.observed==='passed' && (!latest || latest.at<check.observed_at))
        latest = {at:check.observed_at,paths:check.watched.map(w=>w.path)}
    }
    const basis = latest ? ' (check passed '+latest.at.slice(0,10)+(latest.paths.length ? ', against '+latest.paths.join(', ') : '')+')' : ''
    lessons.push('- '+safeText(normalizeClaim(record.body))+basis)
  }
  return lessons
}

const LESSONS = 'Approved lessons from earlier work in this project are listed below. ' +
  'They record what a past check showed. Compare each one with the current code before you rely on it; the current code wins.'

// The same rules as a block for a file the host always reads. No path: the file may move with the repository.
export function ruleBlock(p: RecallView): {count:number, lessons:number, body:string, side?:string} {
  const {rules,line} = currentRules(p)
  const lessons = approvedLessons(p)
  const parts = rules.length ? ["Approved rules from this project's user are listed here. Follow every rule that applies.",CORRECT,...rules.map(line)] : []
  if (lessons.length) parts.push(LESSONS,...lessons)
  const full = parts.length ? parts.join('\n') : 'This project has no approved rules at the moment.'
  const base = {count:rules.length,lessons:lessons.length}
  if (Buffer.byteLength(full)<=RULES_FILE_LIMIT) return {...base,body:full}
  // Past what Codex reads, the block points to a file searched like any rule file (H91 G, H93).
  const version = createHash('sha256').update(full).digest('hex').slice(0,12)
  const body = ["Approved rules from this project's user are in "+RULES_FILE+', '+parts.length+' lines (version '+version+
    '), too many to read whole. Before your first edit, search '+RULES_FILE+' with Grep for the key terms of your task '+
    '(file type, tool, language, naming) and follow every matching rule.',CORRECT].join('\n')
  return {...base,body,side:full}
}

// With automatic learning on, a review is no chore of every session. The report still counts what waits.
export function standingRules(p: RecallView, askReview = true): StandingRules|undefined {
  const {rules,short,line:ruleLine} = currentRules(p)
  // A host that cannot see the block gets the lessons after the rules (H88 2/8, H94).
  const lessons = approvedLessons(p).map(text=>({id:'',text,lesson:true as const}))
  const items: Rule[] = lessons.length ? [...rules,{id:'',text:LESSONS,lesson:true},...lessons] : rules
  const line = (item:Rule) => item.lesson ? item.text : ruleLine(item)
  const {body,side} = ruleBlock(p)
  const files = [ruleFile(p.binding.root,'claude',body,side),ruleFile(p.binding.root,'codex',body,side)]
  const shown = files.filter(f=>f.state==='current' && f.whole)
  const old = files.filter(f=>f.state==='stale' || f.state==='conflict').map(f=>f.name)
  const pending = askReview ? pendingCount(p) : 0
  const notice = [old.length ? 'The moonmem rule block in '+old.join(' and ')+' is out of date. '+
    (rules.length ? 'Follow this list instead.' : 'Ignore it.') : '',pending ? waiting(pending) : ''].filter(Boolean).join('\n')
  const personal=everywhere()
  if (!items.length) {
    const instructions=appendPersonal(notice,HOST_LIMIT,personal,characters)
    return instructions ? {instructions,target:id=>id,description:(tool,client)=>/codex/i.test(client)
      ? appendPersonal(notice ? tool+'\n\n'+notice : tool,CODEX_LIMIT,personal,characters) : tool} : undefined
  }
  const head = (rules.length ? LEAD+'\nThey apply to work in '+p.binding.root+'. Ignore them for any other folder. '+CORRECT
    : 'The lessons below apply to work in '+p.binding.root+'. Ignore them for any other folder.')+(notice && '\n'+notice)
  // Claude Code reads the instructions before its name is known, so a host that cannot see
  // the file is sent to the tool description, which then holds the whole list.
  const inFile = shown.some(f=>f.host==='claude')
  const first = inFile
    ? {text:"Approved rules from this project's user are in the moonmem block of "+shown.map(f=>f.name).join(' and ')+
        '. If you cannot see that block, load the memory_recall tool before your first edit. Its description lists the rules.'+(notice && '\n'+notice),rest:items}
    : fit(head,items,line,HOST_LIMIT,n=>n+' more in the description of the memory_recall tool.')
  const more = (n:number) => n+' more not shown. Search them with memory_recall.'
  return {
    instructions:first.rest.length && !inFile ? first.text : appendPersonal(first.text,HOST_LIMIT,personal,characters),
    description:(tool,client) => {
      const codex = /codex/i.test(client)
      const host = codex ? 'codex' : client==='claude-code' ? 'claude' : undefined
      if (shown.some(f=>f.host===host)) return codex ? appendPersonal(notice ? tool+'\n\n'+notice : tool,CODEX_LIMIT,personal,characters) : tool
      const rest = codex ? [...items] : [...first.rest]
      if (!rest.length) return tool
      if (rest[0]!.lesson && rest[0]!.text!==LESSONS) rest.unshift({id:'',text:LESSONS,lesson:true})
      const result = fit(tool+"\n\nApproved rules from this project's user"+(codex || inFile ? '' : ', continued')+
        '. Follow every rule that applies.'+(codex && notice ? '\n'+notice : ''),rest,line,codex ? CODEX_LIMIT : HOST_LIMIT,more).text
      return appendPersonal(result,codex ? CODEX_LIMIT : HOST_LIMIT,personal,characters)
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

// Connecting already hides an approved copy of text a later correction replaced (currentRules).
// Recall showed that copy alone and hosts applied the old value every time (R16: 8/8).
// Map each such copy on the page to the rule that holds now. Text approved again after
// the correction is a current decision and stays.
export function supersededCopies(p:RecallView, hits:{id:string}[]) {
  const found = new Map<string,Wiki>()
  const rules = hits.map(hit=>p.lookup(hit.id)?.record).filter((r):r is Wiki=>r?.kind==='wiki' && r.type!=='lesson' && p.review(r)==='approved')
  // Only a correction makes a copy, and it leaves the replaced rule superseded. Without one, nothing more is read.
  if (!rules.length || !p.db.prepare(`SELECT 1 FROM docs WHERE kind='wiki' AND review='superseded' LIMIT 1`).all().length) return found
  const heads = p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved' AND
    EXISTS(SELECT 1 FROM refs WHERE src=docs.id AND relation='supersedes') ORDER BY recorded_at DESC, id`).all()
  if (!heads.length) return found
  const page = rules.filter(r=>stated(p,r))
  const texts = new Set(page.map(r=>normalizeClaim(r.body)))
  const replaced = new Map<string,{at:string, now:Wiki}>()
  for (const row of heads) {
    const head = p.lookup(String(row.id))?.record
    if (head?.kind!=='wiki' || !stated(p,head)) continue
    const own = normalizeClaim(head.body)
    let cursor = head
    const visited = new Set<string>()
    while (cursor.type==='correction' && !visited.has(cursor.id)) {
      visited.add(cursor.id)
      const prior = previousRule(p,cursor)
      if (!prior) break
      const text = normalizeClaim(prior.body)
      if (texts.has(text) && text!==own && !replaced.has(text)) replaced.set(text,{at:cursor.recorded_at,now:head})
      cursor = prior
    }
  }
  const again = (text:string, after:string) => p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved' AND recorded_at>?`)
    .all(after).some(row=>{
      const r = p.lookup(String(row.id))?.record
      return r?.kind==='wiki' && stated(p,r) && normalizeClaim(r.body)===text
    })
  for (const copy of page) {
    const text = normalizeClaim(copy.body)
    const link = replaced.get(text)
    if (link && copy.recorded_at<link.at && !again(text,link.at)) found.set(copy.id,link.now)
  }
  return found
}

// The current rules changed, so a block the user applied earlier follows. One the user edited stays and is reported.
export function refreshed(binding: Binding) {
  const rule_files = refreshRules(binding.root,()=>withQuery(binding,ruleBlock))
  return rule_files.length ? {rule_files} : undefined
}
