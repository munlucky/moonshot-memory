import { requireThat, type Check } from '../domain/records.js'
import { decideIntervention, interventionInput, type Candidate } from '../domain/intervention.js'
import type { RecallView } from '../store/recall-index.js'
import { recallCurrent } from './query.js'

export function interventionContext(p: RecallView, data: unknown, environment?: string) {
  const parsed = interventionInput.safeParse(data)
  requireThat(parsed.success)
  const input = parsed.data
  const result = recallCurrent(p, {query:input.query, ...(input.task_id && {task_id:input.task_id}), limit:6}, environment)
  const candidates: Candidate[] = []
  if (result.selection!=='applied') return decideIntervention(input,p.binding,candidates,result.selection)

  // Only follow the direct evidence links inspected by this recall. Keep each
  // check intact so a label and a failure from different records cannot match.
  for (const row of [...result.wiki,...result.evidence,...result.withheld]) {
    const record = p.lookup(row.id)?.record
    if (!record || record.kind!==row.kind || record.project_id!==p.binding.project_id)
      return decideIntervention(input,p.binding,[],'incomplete_source')
    const checks:Check[] = []
    if (record.kind==='wiki') {
      for (const ref of record.refs) {
        if (ref.relation!=='evidence') continue
        const source = p.lookup(ref.dst)?.record
        if (source?.kind!=='evidence' || source.project_id!==record.project_id)
          return decideIntervention(input,p.binding,[],'incomplete_source')
        if (source.source==='check') checks.push(source)
      }
    } else if (record.kind==='evidence' && record.source==='check') checks.push(record)
    else continue

    const withheld = !('comparison' in row)
    candidates.push({id:record.id,kind:record.kind,project_id:record.project_id,task_id:record.task_id,
      review:withheld ? 'withheld' : row.review, comparison:withheld ? 'changed' : row.comparison,
      summary:!withheld && record.kind==='evidence' ? row.summary : '', checks, withheld})
  }
  return decideIntervention(input,p.binding,candidates,result.selection)
}
