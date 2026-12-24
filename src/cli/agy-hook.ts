import { isAbsolute } from 'node:path'

// A hook may inherit an open pipe without a writer. Never use the launcher's cwd.
export async function agyFolder():Promise<string|undefined> {
  const input=process.stdin
  const timer=setTimeout(()=>input.destroy(),300)
  try {
    let text=''
    for await (const chunk of input.setEncoding('utf8')) {
      text+=chunk
      if (text.length>65536) return
    }
    const {cwd,workspacePaths}=JSON.parse(text)
    if (cwd!=null && typeof cwd!=='string') return
    const folder=cwd || (Array.isArray(workspacePaths) && workspacePaths.length===1 && workspacePaths[0])
    if (typeof folder==='string' && isAbsolute(folder)) return folder
  } catch { return }
  finally { clearTimeout(timer) }
}
