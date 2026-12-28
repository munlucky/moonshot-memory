#!/usr/bin/env node
import { readFileSync } from 'node:fs'

const cmd = process.argv[2]
if (cmd!==undefined && ['--version','-v','version'].includes(cmd))
  console.log(String(JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version))
else if (cmd===undefined || ['help','--help','-h'].includes(cmd)) console.log((await import('./usage.js')).HELP)
else if (cmd==='serve') await import('./serve.js')
else if (cmd==='hook-context' && process.argv.length===5 && process.argv[3]==='--host' &&
    ['claude','codex','agy','qwen'].includes(process.argv[4]!)) {
  try { await import('./start.js') } catch { if (process.argv[4]==='agy') console.log('{}') }
} else await import('./app.js')
