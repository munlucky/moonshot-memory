#!/usr/bin/env node
process.env.UV_THREADPOOL_SIZE ??= '32'
import { readFileSync } from 'node:fs'

const cmd = process.argv[2]
const rest = process.argv.slice(3)
const isFastSummary = (cmd === 'status' && rest.includes('--summary') && rest.every(a => a === '--summary' || a === '--json' || a === '--quiet')) ||
  (cmd === 'alert' && rest.every(a => a === '--json'))
if (cmd!==undefined && ['--version','-v','version'].includes(cmd))
  console.log(String(JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version))
else if (cmd===undefined || ['help','--help','-h'].includes(cmd)) console.log((await import('./usage.js')).HELP)
else if (cmd==='serve') await import('./serve.js')
else if (cmd==='resume' || cmd==='read' || cmd==='recall') await import('./query.js')
else if (isFastSummary) await import('./summary.js')
else if (cmd==='hook-context' && process.argv.length===5 && process.argv[3]==='--host' &&
    ['claude','codex','agy','qwen'].includes(process.argv[4]!)) {
  try { await import('./start.js') } catch { if (process.argv[4]==='agy') console.log('{}') }
} else await import('./app.js')
