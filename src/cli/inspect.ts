import { createRequire } from 'node:module'
import { current } from '../store/bindings.js'
import { withPreparedProject, withProject, withSnapshot } from '../store/project.js'
import { invoke, parseCommand, trace } from './invoke.js'

// The short commands that only look: they do not load the program that changes, collects or installs.
const load = createRequire(import.meta.url)
const knowledge = () => load('../domain/knowledge.js') as typeof import('../domain/knowledge.js')
const syncState = () => load('../adapters/sessions/sync-state.js') as typeof import('../adapters/sessions/sync-state.js')
const hook = () => load('./hook.js') as typeof import('./hook.js')

export const done = invoke(async () => {
  const {cmd,values,positionals} = parseCommand()
  const {task,environment} = values
  if (cmd==='hook-context') return hook().runHook(values.host,values.json,trace)
  const binding = trace.measure('binding', current)
  if (cmd==='review') return positionals.length
    ? withProject(binding, p => knowledge().review(p,positionals[0]!,environment), false, trace)
    : withPreparedProject<unknown>(binding, p => knowledge().prepareReview(p,task), p => task !== undefined
      ? knowledge().reviewTask(p,task,environment) : knowledge().pendingReviews(p,environment), trace)
  const report=syncState().syncStatus(binding)
  const {approval,collection,derivation,schedule,next}=report
  const ro=await withSnapshot(binding,p=>knowledge().projectStatus(p,environment),trace,true)
  const base=ro.index_state==='ready'
    ? {...ro.result,index_state:ro.index_state}
    : ro.index_state==='empty'
      ? {project_id:binding.project_id,binding_id:binding.binding_id,index_state:ro.index_state,
         sessions:0,events:0,checks:0,comparisons:{matched:0,changed:0,unknown:0},pending:0,
         open_handoffs:[],episodes:0,approved:0,superseded:0,diagnostics:[]}
      : {project_id:binding.project_id,binding_id:binding.binding_id,index_state:ro.index_state,
         sessions:null,events:null,checks:null,comparisons:null,pending:null,
         open_handoffs:null,episodes:null,approved:null,superseded:null,diagnostics:[]}
  return {...base,sync:{approval,collection,derivation,schedule,next}}
})
