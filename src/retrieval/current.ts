import { isDeepStrictEqual } from 'node:util'
import type { Wiki } from '../domain/records.js'
import type { RecallView } from '../store/recall-index.js'
import type { recall } from './query.js'

type Result = ReturnType<typeof recall>
type Comparisons = ReadonlyMap<string,{comparison:string}>
type Withheld = {id:string,kind:'wiki'|'evidence',reason:'changed_observation'|'changed_check'}
type Selection = 'applied'|'partial_search'|'conflict'|'incomplete_source'

// Approval copies the proposal's evidence links in order. A note is only used
// through that exact approval link, never as another search result.
function decision(p: RecallView, wiki: Wiki, comparisons: Comparisons) {
  const proposals = wiki.refs.filter(ref=>ref.relation==='proposal')
  const link = proposals[0]
  const refs = wiki.refs.filter(ref=>ref.relation==='evidence')
  if (proposals.length!==1 || !link?.expected_digest || !refs.length ||
      refs.length+1!==wiki.refs.length || new Set(refs.map(r=>r.dst)).size!==refs.length)
    return 'incomplete_source'
  const entry = p.lookup(link.dst)
  const note = entry?.record
  if (!entry || entry.digest!==link.expected_digest || note?.kind!=='note' || note.id!==link.dst ||
      note.project_id!==wiki.project_id || note.task_id!==wiki.task_id || (note.category!==wiki.type && !(note.category==='correction' && note.target_id && wiki.type==='decision')) ||
      note.claim.replace(/\r\n?/g,'\n')!==wiki.body || !isDeepStrictEqual(note.refs,refs) ||
      !isDeepStrictEqual(note.event,wiki.event) || !isDeepStrictEqual(note.topics,wiki.topics) ||
      (wiki.basis!==undefined && wiki.basis!==note.basis)) return 'incomplete_source'

  let eligible = note.basis==='observed'
  for (const ref of refs) {
    const source = p.lookup(ref.dst)
    const check = source?.record
    const state = comparisons.get(ref.dst)
    if (!ref.expected_digest || source?.digest!==ref.expected_digest || check?.kind!=='evidence' ||
        check.id!==ref.dst || check.project_id!==wiki.project_id || !state) return 'incomplete_source'
    if (check.task_id!==wiki.task_id || check.source!=='check' || check.observed!=='passed' ||
        check.exit_code!==0 || state.comparison!=='changed') eligible = false
  }
  return eligible ? 'withhold' : 'keep'
}

export function projectCurrent(p: RecallView, result: Result, comparisons: Comparisons) {
  const skip = (selection:Selection) => ({...result,selection,withheld:[] as Withheld[]})
  if (result.coverage!=='both_searched') return skip('partial_search')
  if (result.conflicts.length) return skip('conflict')
  if (result.missing_source_ids.length) return skip('incomplete_source')

  // RecallView reuses verified entries within this request. Never compare files twice.
  const withheld:Withheld[] = []
  for (const row of result.wiki) {
    if (row.comparison!=='changed' || row.review!=='approved') continue
    const wiki = p.lookup(row.id)?.record
    if (wiki?.kind!=='wiki' || wiki.id!==row.id || wiki.project_id!==p.binding.project_id)
      return skip('incomplete_source')
    if (wiki.type!=='decision') continue
    const action = decision(p,wiki,comparisons)
    if (action==='incomplete_source') return skip(action)
    if (action==='withhold') withheld.push({id:row.id,kind:'wiki',reason:'changed_observation'})
  }
  for (const row of result.evidence) {
    if (row.comparison!=='changed' || !('observed' in row) || row.observed!=='passed') continue
    const check = p.lookup(row.id)?.record
    if (check?.kind!=='evidence' || check.id!==row.id || check.project_id!==p.binding.project_id ||
        check.source!=='check' || check.observed!=='passed' || check.exit_code!==0)
      return skip('incomplete_source')
    withheld.push({id:row.id,kind:'evidence',reason:'changed_check'})
  }
  const ids = new Set(withheld.map(r=>r.id))
  const keep = (row:{id:string}) => !ids.has(row.id)
  return {...result,wiki:result.wiki.filter(keep),evidence:result.evidence.filter(keep),
    selection:'applied' as const,withheld}
}
