import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The same place written as SSH, scp, HTTPS or a local path gives the same text.
export function endpoint(root:string, address:string) {
  if (!isAbsolute(address)) {
    if (/^file:\/\//i.test(address)) address = fileURLToPath(address)
    else {
      const scp = /^(?:[^/@:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(address)
      const url = scp ? new URL('ssh://'+scp[1]+'/'+scp[2]) : URL.parse(address)
      if (url) {
        const port = url.protocol==='ssh:' && url.port==='22' ? '' : url.port
        return ['git',url.hostname.toLowerCase(),port,url.pathname.replace(/\/$/,'').replace(/\.git$/,'')].join('|')
      }
    }
  }
  const path = resolve(root,address)
  const canonical = existsSync(path) ? realpathSync.native(path) : path
  return process.platform==='win32' ? canonical.toLowerCase() : canonical
}
