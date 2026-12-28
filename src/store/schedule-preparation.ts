import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { home, type Binding } from './bindings.js'

export function schedulePreparation(b:Binding,cli:string,request?:string) {
  if (process.env.NODE_TEST_CONTEXT || process.env.MOONSHOT_MEMORY_AUTO_CHILD) return
  try {
    if (!request && !existsSync(join(home(),'prepared-hooks'))) return
    const child=spawn(process.execPath,[join(dirname(cli),'prepare.js')],{
      cwd:b.root,detached:true,stdio:'ignore',windowsHide:true,
      env:{...process.env,MOONSHOT_MEMORY_HOOK:request}
    })
    child.on('error',()=>{}).unref()
  } catch { /* optional */ }
}
