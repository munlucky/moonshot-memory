import { resume } from '../domain/handoffs.js'
import { prepareRead, prepareRecall, recall, recallCurrent, read } from '../retrieval/query.js'
import { current } from '../store/bindings.js'
import { withBatchQuery, withQuery } from '../store/recall-index.js'
import { invoke, parseCommand, readInput, trace } from './invoke.js'

export const done = invoke(() => {
  const {cmd,values,positionals} = parseCommand()
  const {task,head,environment} = values
  const binding = trace.measure('binding', current)
  const input = readInput(cmd,positionals)
  if (cmd === 'recall') {
    return values.current
      ? withQuery(binding,p=>recallCurrent(p,input,environment,values.literal ? 'literal' : values.korean ? 'korean' : 'lexical'),trace)
      : withBatchQuery(binding,p=>prepareRecall(p,input,'lexical',false),p=>recall(p,input,environment),trace)
  }
  if (cmd === 'read') {
    const ids = input && typeof input === 'object' && Array.isArray((input as { ids?: unknown }).ids)
      ? (input as { ids: unknown[] }).ids.filter((x): x is string => typeof x === 'string') : []
    return ids.length && ids.length <= 5
      ? withBatchQuery(binding, p => prepareRead(p, ids), p => read(p, input, environment), trace)
      : withQuery(binding,p=>read(p,input,environment),trace)
  }
  if (cmd === 'resume') return withQuery(binding,p=>resume(p, {...(task !== undefined && {task_id:task}),
        ...(values.run !== undefined && {run_id:values.run}),
        ...(head !== undefined && {handoff_id:head})}, environment),trace)
})
