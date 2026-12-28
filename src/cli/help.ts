import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { delimiter, join, relative } from 'node:path'
import { home } from '../store/bindings.js'

export const version = () => String(JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version)

export { HELP } from './usage.js'

// An open app keeps the PATH it started with, and a package runner adds none. Then the plain command is missing or
// runs an old release, which answers INVALID_INPUT to a command it does not know.
export function commandHint(cli:string, path=process.env.PATH ?? '') {
  try {
    const launcher = join(home(),'bin','moonmem.mjs')
    if (!existsSync(launcher)) return ''
    const name = process.platform==='win32' ? 'moonmem.cmd' : 'moonmem', now = realpathSync.native(cli)
    const first = path.split(delimiter).find(dir=>dir && existsSync(join(dir,name)))
    if (first!==undefined) {
      if (!relative(join(home(),'bin'),first)) return ''
      // npm puts the package beside its command. On other systems the command is a link to it.
      for (const file of [name,'node_modules/moonshot-memory/dist/cli/main.js','../moonshot-memory/dist/cli/main.js','../lib/node_modules/moonshot-memory/dist/cli/main.js'])
        try { if (realpathSync.native(join(first,file))===now) return '' } catch { /* not this layout */ }
    }
    return `In this session, run node "${launcher.replaceAll('\\','/')}" wherever these notes say moonmem.`
  } catch { return '' }
}
