#!/usr/bin/env node
import { readFileSync } from 'node:fs'

const cmd = process.argv[2]
if (cmd!==undefined && ['--version','-v','version'].includes(cmd))
  console.log(String(JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version))
else if (cmd===undefined || ['help','--help','-h'].includes(cmd)) console.log((await import('./help.js')).HELP)
else await import('./app.js')
