import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { serve } from '../dist/adapters/mcp/server.js'

// Instrument only the benchmark child. Never log paths, arguments or record bodies.
const counts={enumeration:0,l0:0,host:0,records:0}
for(const api of [fs,fs.promises]) {
  for (const method of ['readdirSync','readdir','opendir','opendirSync','readFileSync','readFile','openSync','open','createReadStream']) {
    const original=api[method]
    if(!original) continue
    api[method]=function(file,...args) {
      if(typeof file==='string'){
        const path=file.replaceAll('\\','/')
        if(/^(readdir|opendir)/.test(method)) counts.enumeration++
        else if(/\/projects\/[^/]+\/(sessions|episodes|collection|session-links)\//.test(path)) counts.l0++
        else if(/\.(jsonl|zst|db)$|\/(\.codex|\.claude|\.qwen|\.gemini)\//i.test(path)) counts.host++
        else if(path.includes('/projects/')) counts.records++
      }
      return original.call(this,file,...args)
    }
  }
}
syncBuiltinESMExports()
const write=process.stdout.write.bind(process.stdout)
process.stdout.write=(...args)=>{
  process.stderr.write('io '+JSON.stringify(counts)+'\n')
  return write(...args)
}
await serve([])
