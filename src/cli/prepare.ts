import { fileURLToPath } from 'node:url'
import { prepare, prepareKnown } from './hook.js'

const [host,who]=process.argv.slice(2)
const cli=fileURLToPath(new URL('./main.js',import.meta.url))
if (!host) {
  try { await prepareKnown(cli,process.env.MOONSHOT_MEMORY_HOOK) }
  catch { process.exitCode=1 }
} else if ( ['claude','codex','qwen','agy'].includes(host) &&
    (who==='person' || who==='maybe' || who==='nobody')) {
  try { await prepare(host,who,cli) }
  catch { process.exitCode=1 }
}
