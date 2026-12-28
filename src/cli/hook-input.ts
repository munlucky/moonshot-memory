import { closeSync, existsSync, openSync, readdirSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createRequire } from 'node:module'

type Input = Record<string,unknown>

// A hook may inherit an open pipe without a writer.
export async function hookInput():Promise<Input> {
  const input=process.stdin
  const timer=setTimeout(()=>input.destroy(),300)
  try {
    let text=''
    for await (const chunk of input.setEncoding('utf8')) {
      text+=chunk
      if (text.length>65536) return {}
    }
    const value=JSON.parse(text)
    return value && typeof value==='object' && !Array.isArray(value) ? value : {}
  } catch { return {} }
  finally { clearTimeout(timer) }
}

// Antigravity runs its hook somewhere else. Never use the launcher's cwd.
export function agyFolder({cwd,workspacePaths}:Input):string|undefined {
  if (cwd!=null && typeof cwd!=='string') return
  const folder=cwd || (Array.isArray(workspacePaths) && workspacePaths.length===1 && workspacePaths[0])
  if (typeof folder==='string' && isAbsolute(folder)) return folder
}

function firstLine(path:string) {
  const fd=openSync(path,'r')
  try {
    let bytes=Buffer.alloc(0)
    for (const part=Buffer.alloc(65536); bytes.length<4*1024*1024;) {
      const n=readSync(fd,part,0,part.length,null)
      if (!n) break
      const end=part.subarray(0,n).indexOf(10)
      bytes=Buffer.concat([bytes,part.subarray(0,end<0 ? n : end)])
      if (end>=0) break
    }
    return bytes.toString('utf8')
  } finally { closeSync(fd) }
}

// True only with proof from the host itself. Without it the start may be a person's.
export function byAgent(host:string, input:Input):boolean {
  try {
    if (host==='codex' && typeof input.transcript_path==='string') {
      const {startedByProgram}=createRequire(import.meta.url)('../adapters/sessions/codex.js') as typeof import('../adapters/sessions/codex.js')
      const row=JSON.parse(firstLine(input.transcript_path))
      return row.type==='session_meta' && startedByProgram(row.payload)
    }
    // Antigravity names a file after each subagent conversation before that conversation starts.
    const id=input.conversationId
    if (host==='agy' && typeof id==='string' && /^[\w-]{8,64}$/.test(id)) {
      const root=join(homedir(),'.gemini')
      return ['antigravity','antigravity-cli','antigravity-ide'].map(name=>join(root,name,'brain')).filter(existsSync)
        .some(brain=>readdirSync(brain).some(parent=>existsSync(join(brain,parent,'.system_generated','subagents',id+'.json'))))
    }
  } catch { /* no proof */ }
  return false
}
