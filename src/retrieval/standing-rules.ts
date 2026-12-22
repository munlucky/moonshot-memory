import { normalizeClaim } from '../domain/knowledge.js'
import type { RecordV1 } from '../domain/records.js'
import type { RecallView } from '../store/recall-index.js'

// Measured 2026-12-22. Claude Code cuts server instructions and tool descriptions near
// 4,096 characters. Codex cuts instructions near 250 and shows a loaded tool's description whole.
const HOST_LIMIT = 4000
const CODEX_LIMIT = 12000
const LEAD = "Approved rules from this project's user are listed here. Follow every rule that applies. " +
  'If the list is cut off, load the memory_recall tool before your first edit. Its description lists the rules.'

type Rule = {id:string, text:string}
export type StandingRules = {instructions:string, description:(tool:string, codex:boolean)=>string, target:(id:string)=>string}

// Hosts rarely search memory on their own. Current user decisions are few and short,
// so state them once when the host connects. Everything else stays behind recall.
export function standingRules(p: RecallView): StandingRules|undefined {
  const rules: Rule[] = []
  const seen = new Set<string>()
  const rows = p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved'
    ORDER BY recorded_at DESC, id`).all()
  for (const row of rows) {
    const record = p.lookup(String(row.id))?.record
    if (record?.kind!=='wiki' || p.review(record)!=='approved' || !stated(p,record)) continue
    const text = normalizeClaim(record.body)
    if (seen.has(text)) continue
    seen.add(text)
    rules.push({id:record.id,text})
  }
  if (!rules.length) return
  // Short IDs leave room for more rules. They only mean something on this connection.
  const short = new Map<string,string[]>()
  for (const {id} of rules) short.set(id.slice(0,8),[...(short.get(id.slice(0,8)) ?? []),id])
  const label = (id:string) => short.get(id.slice(0,8))!.length===1 ? id.slice(0,8) : id
  const line = (rule:Rule) => '- ['+label(rule.id)+'] '+rule.text
  const head = LEAD+'\nThey apply to work in '+p.binding.root+'. Ignore them for any other folder. ' +
    'The ID in brackets is for memory tools only. When the user replaces a listed rule so that it no longer holds, ' +
    'call memory_propose with kind correction, basis user_statement, that ID as target_id and their new statement as claim. ' +
    'When both can be followed together, propose the new one as a separate rule.'
  const first = fit(head,rules,line,HOST_LIMIT,n=>n+' more in the description of the memory_recall tool.')
  const more = (n:number) => n+' more not shown. Search them with memory_recall.'
  return {
    instructions:first.text,
    description:(tool,codex) => {
      const rest = codex ? rules : first.rest
      if (!rest.length) return tool
      return fit(tool+"\n\nApproved rules from this project's user"+(codex ? '' : ', continued')+
        '. Follow every rule that applies.',rest,line,codex ? CODEX_LIMIT : HOST_LIMIT,more).text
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

// A correction replaces a rule only after the user approves it. Other wikis need a user statement.
function stated(p: RecallView, record: Extract<RecordV1,{kind:'wiki'}>) {
  if (record.type==='correction') return true
  if (record.type==='lesson') return false
  if (record.basis!==undefined) return record.basis==='user_statement'
  const proposal = record.refs.find(ref=>ref.relation==='proposal')
  const source = proposal && p.lookup(proposal.dst)
  return source?.record.kind==='note' && source.digest===proposal!.expected_digest && source.record.basis==='user_statement'
}
