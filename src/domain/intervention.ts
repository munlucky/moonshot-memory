import { lstatSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { z } from './z.js'
import { inside, type Binding } from '../store/bindings.js'
import type { Check } from './records.js'

export const triggers = ['explicit','session_start','before_edit','after_failure'] as const
export type Trigger = typeof triggers[number]
const text = (max:number) => z.string().min(1).max(max).regex(/\S/)
const comparison = z.enum(['matched','changed','unknown'])
export const interventionInput = z.strictObject({
  trigger:z.enum(triggers), query:text(512), task_id:text(128).optional(),
  path:text(1024).optional(), failure:text(256).optional(),
  detail:z.boolean().optional(), repeated:z.number().int().min(0).max(1000).optional(),
  shown:z.array(z.strictObject({id:text(128),comparison,detail:z.boolean().optional()})).max(64).optional(),
  limit:z.number().int().min(1).max(6).optional()
}).superRefine((v,ctx)=>{
  if ((v.trigger==='before_edit') !== !!v.path)
    ctx.addIssue({code:'custom',message:'path required only for before_edit'})
  if (v.trigger==='after_failure' ? !v.task_id || !v.failure : v.failure || v.repeated!==undefined)
    ctx.addIssue({code:'custom',message:'after_failure requires task_id and failure'})
})
export type InterventionInput = z.infer<typeof interventionInput>

type Source = Pick<Check,'id'|'project_id'|'task_id'|'label'|'observed'|'watched'>
// The caller supplies only verified direct checks from one current selection.
export type Candidate = {
  id:string, project_id:string, task_id:string, kind:'wiki'|'evidence', review:string,
  comparison:string, summary:string, checks:Source[], withheld?:boolean
}
export type Item = {
  id:string, kind:Candidate['kind'], comparison:z.infer<typeof comparison>, constraint?:string, withheld?:true,
  source_ids?:string[]
  detail?:{tool:'memory_read', ids:string[]} | {tool:'memory_episode_v1', record_ids:string[]}
}
export type Decision = {trigger:Trigger, present:boolean, reason:string, items:Item[], omitted:number}

// Check each existing component before descending. A deleted watched file can
// still be an edit target, but a dangling link cannot stand in for one.
export function editPath(root:string, path:string) {
  if (path.split(/[\\/]/).includes('..')) return
  const target = resolve(root,path)
  if (!inside(root,target)) return
  const parts = relative(root,target).split(sep)
  let current = root
  try {
    for (const part of parts) {
      current = resolve(current,part)
      const stat = lstatSync(current,{throwIfNoEntry:false})
      if (!stat) break
      if (stat.isSymbolicLink() || (current===target ? !stat.isFile() || stat.nlink!==1 : !stat.isDirectory())) return
    }
    return parts.join('/')
  } catch { return }
}

export function interventionPath(input:InterventionInput, root:string) {
  return input.trigger==='before_edit' && input.path ? editPath(root,input.path) : undefined
}

export function inScope(input:InterventionInput, path:string|undefined, s:Source) {
  if (input.trigger==='before_edit') return path!==undefined && s.watched.some(w=>w.path===path)
  if (input.trigger==='after_failure') return !!input.task_id && s.task_id===input.task_id &&
    s.observed==='failed' && s.label===input.failure
  return true
}

function relevant(input:InterventionInput, project:string, path:string|undefined, c:Candidate) {
  if (c.project_id!==project || (input.task_id && c.task_id!==input.task_id)) return false
  if (c.withheld ? c.review!=='withheld' || c.comparison!=='changed' :
      c.review!==(c.kind==='wiki' ? 'approved' : 'not_applicable')) return false
  if (c.kind==='evidence' && (c.checks.length!==1 || c.checks[0]?.id!==c.id ||
      c.checks[0].task_id!==c.task_id)) return false
  if (c.checks.some(s=>s.project_id!==project)) return false
  switch (input.trigger) {
    case 'explicit': return true
    case 'session_start': return c.kind==='wiki' && !c.withheld
    case 'before_edit': return c.checks.some(s=>inScope(input,path,s))
    case 'after_failure': return !c.withheld && c.checks.some(s=>inScope(input,path,s))
  }
}

function projectItem(c:Candidate, deep:boolean, input:InterventionInput, path?:string):Item {
  const item:Item = {id:c.id, kind:c.kind, comparison:comparison.safeParse(c.comparison).data ?? 'unknown'}
  if (c.withheld) return {...item,withheld:true}
  // Wiki summary is identical to the full body in schema v1.
  if (c.kind==='wiki') {
    item.source_ids = c.checks.filter(s=>s.task_id===c.task_id && inScope(input,path,s)).map(s=>s.id)
  }
  const check = c.checks[0]
  if (c.kind==='evidence' && check && c.summary===check.label+' '+check.observed &&
      [...c.summary].length<=160 && !/[\p{Cc}\p{Zl}\p{Zp}\\/]/u.test(c.summary) &&
      !c.checks.some(s=>s.watched.some(w=>c.summary.includes(w.path)))) item.constraint=c.summary
  if (deep) item.detail = c.kind==='evidence'
    ? {tool:'memory_episode_v1',record_ids:[c.id]} : {tool:'memory_read',ids:[c.id]}
  return item
}

const emptyReason = {explicit:'no_candidates', session_start:'no_constraints',
  before_edit:'outside_watch_scope', after_failure:'no_matching_failure'}

// Pure policy. The only I/O is resolving the edit scope in the wrapper below.
export function selectIntervention(input:InterventionInput, project:string, path:string|undefined,
    candidates:Candidate[], selection:string):Decision {
  const base = {trigger:input.trigger,present:false,items:[] as Item[],omitted:0}
  if (selection!=='applied') return {...base,reason:'selection_'+selection}
  const deep = !!input.detail || (input.trigger==='after_failure' && (input.repeated ?? 0)>=1)
  const matched = candidates.filter(c=>relevant(input,project,path,c)).map(c=>projectItem(c,deep,input,path))
  if (!matched.length) return {...base,reason:emptyReason[input.trigger]}
  const fresh = matched.filter(item=>{
    const seen = input.shown?.filter(s=>s.id===item.id) ?? []
    if (seen.at(-1)?.comparison!==item.comparison) return true
    if (!item.detail) return false
    if (input.detail) return true
    const changed = seen.findLastIndex(s=>s.comparison!==item.comparison)
    return !seen.slice(changed+1).some(s=>s.detail)
  })
  if (!fresh.length) return {...base,reason:'already_shown'}
  const limit = input.limit ?? 3
  const items:Item[] = []
  const result = (reason:string):Decision => ({trigger:input.trigger,present:!!items.length,
    items,reason,omitted:fresh.length-items.length})
  for (const item of fresh) {
    if (items.length===limit) return result('item_limit')
    items.push(item)
    // Reserve space for the longest reason and the count including this item.
    if (Buffer.byteLength(JSON.stringify({...result('byte_limit'),omitted:fresh.length}))>4096) {
      items.pop()
      return result('byte_limit')
    }
  }
  return result(items.some(i=>i.detail) ? 'detail' : 'minimal')
}

export function decideIntervention(input:InterventionInput, binding:Pick<Binding,'project_id'|'root'>,
    candidates:Candidate[], selection:string):Decision {
  const path = selection==='applied' ? interventionPath(input,binding.root) : undefined
  return selectIntervention(input,binding.project_id,path,candidates,selection)
}
