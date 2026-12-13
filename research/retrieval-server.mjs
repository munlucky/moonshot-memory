// Disposable research profiles only. Preserve serve argument order and MCP wire format.
import {serve} from '../dist/adapters/mcp/server.js'
import {observer} from './retrieval-metrics.mjs'

if (process.argv[2]!=='serve' || !process.env.MOONSHOT_MEMORY_HOME) process.exit(2)
process.env.MOONSHOT_MEMORY_TRACE='file'
await serve(process.argv.slice(3),observer(process.env.MOONMEM_EXPECTED))
