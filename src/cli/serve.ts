import { timing } from '../diagnostics/timing.js'
import { Fault, requireThat } from '../domain/records.js'
import { serve } from '../adapters/mcp/server.js'

const trace = timing('cli','serve')
async function main() {
  try {
    const args = process.argv.slice(3)
    requireThat(!args.some(arg=>arg==='--current' || ['--korean','--literal'].includes(arg.split('=',1)[0]!)))
    await trace.measureAsync('startup', () => serve(args))
    trace.finish('ok')
  } catch (error) {
    trace.finish('error')
    process.exit(error instanceof Fault ? error.exit : error instanceof SyntaxError ? 2 : 4)
  }
}
export const done = main()
