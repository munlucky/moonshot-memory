import { requireThat } from '../domain/records.js'
import { current } from '../store/bindings.js'
import { runSync } from '../adapters/sessions/sync.js'
import { invoke, parseCommand, trace } from './invoke.js'

// `session sync run` alone. It is the command that runs often, and it needs only the collector.
export const done = invoke(async () => {
  const {values,positionals} = parseCommand()
  const {source,interval,cycles} = values
  const binding = trace.measure('binding', current)
  requireThat(positionals.length===2 && !values.diagnose && !values.summary && !values.quiet &&
    [values.target,values.root,values.scope,values.boundary,values.host,values.task,values.from,values.limit,
      values.digest,values.ids,values.apply].every(v=>v===undefined))
  return runSync(binding,{source,interval,cycles,dryRun:!!values['dry-run']})
})
