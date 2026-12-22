import { normalizeClaim } from '../domain/knowledge.js'
import type { RecordV1 } from '../domain/records.js'
import type { RecallView } from '../store/recall-index.js'

const MAX_RULES = 20
const MAX_TEXT = 2000

// Hosts rarely search memory on their own. Current user decisions are few and short,
// so state them once when the host connects. Everything else stays behind recall.
export function standingRules(p: RecallView): string|undefined {
  const rules: string[] = []
  const seen = new Set<string>()
  let size = 0
  let more = 0
  const rows = p.db.prepare(`SELECT id FROM docs WHERE kind='wiki' AND review='approved'
    ORDER BY recorded_at DESC, id`).all()
  for (const row of rows) {
    const record = p.lookup(String(row.id))?.record
    if (record?.kind!=='wiki' || p.review(record)!=='approved' || !stated(p,record)) continue
    const text = normalizeClaim(record.body)
    if (seen.has(text)) continue
    seen.add(text)
    // Never shorten a rule: a clipped condition can reverse its meaning.
    if (rules.length===MAX_RULES || size+text.length>MAX_TEXT) {
      more++
      continue
    }
    rules.push('- ['+record.id+'] '+text)
    size += text.length
  }
  if (!rules.length && !more) return
  return ['Approved rules for the project at '+p.binding.root+', stated or confirmed by its user. ' +
    'Follow every rule that applies to work in that folder. Ignore them for any other folder. ' +
    'The ID in brackets is for memory tools only. When the user replaces a listed rule so that it no longer holds, call memory_propose with kind correction, ' +
    'basis user_statement, that ID as target_id and their new statement as claim. When both can be followed together, propose the new one as a separate rule.',
  ...rules, ...(more ? [more+' more not shown. Search them with memory_recall.'] : [])].join('\n')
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
