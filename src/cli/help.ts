import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { delimiter, join, relative } from 'node:path'
import { home } from '../store/bindings.js'

export const version = () => String(JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')).version)

export const HELP = `moonmem - long-term memory for coding agents, kept on this computer

  moonmem install              connect Claude Code, Codex, Qwen Code and Antigravity (one question)
  moonmem uninstall            remove every setting it made; the memory itself stays

  moonmem auto status          what was learned in this project
  moonmem auto report          how well it works, in all projects (--days N, --text)
  moonmem undo ID              take back something it learned
  moonmem everywhere ID        use a rule in all projects
  moonmem auto exclude FOLDER  never learn in this folder (include: again)
  moonmem auto off             stop learning (on: again)

  moonmem remote connect URL   share this memory between your computers through a private Git repository
  moonmem remote status        when it was last shared (sync: now, off: stop)

  moonmem recall "words"       search what is remembered
  moonmem review --interactive approve or reject proposals by hand
  moonmem doctor               check the store

Add --dry-run to install or uninstall to see the changes first, and --json for programs.
All commands: https://github.com/munlucky/moonshot-memory/blob/main/docs/COMMANDS.ko.md`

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
