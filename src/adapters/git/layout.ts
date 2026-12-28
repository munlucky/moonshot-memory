import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { readSettled } from '../../store/files.js'

// Git keeps the facts asked for here in a few small files. Read them without a process.
// Everything that is not the plain layout gives undefined, and then the caller asks Git.
export type GitLayout = {common:string, worktrees:string[]}
class Unknown extends Error {}
function plain(value:unknown):asserts value { if (!value) throw new Unknown() }
const same = (a:string,b:string) => relative(a,b)===''

function small(path:string) {
  const stat = lstatSync(path,{throwIfNoEntry:false})
  plain(stat?.isFile() && stat.size<1024*1024)
  return readSettled(path)
}
const folder = (path:string) => plain(lstatSync(path,{throwIfNoEntry:false})?.isDirectory())
function head(dir:string) {
  plain(/^(?:ref: refs\/\S+|[0-9a-f]{40})\s*$/.test(small(join(dir,'HEAD'))))
}
// Git refuses a repository when it cannot read one of its settings. Only the settings that Git and the usual tools
// write themselves are read here, in the form in which they write them. Everything else is for Git.
const KEYS:Record<string,RegExp> = {
  core:/^(?:repositoryformatversion = [01]|bare = false|(?:filemode|logallrefupdates|symlinks|ignorecase|precomposeunicode|longpaths) = (?:true|false)|autocrlf = (?:true|false|input)|hookspath = [^"\\#;]+)$/i,
  user:/^(?:name|email) = [^"\\#;]+$/i,
  remote:/^(?:url|pushurl|fetch|gh-resolved) = [^"\\#;]+$/i,
  branch:/^(?:remote|merge|vscode-merge-base|gh-merge-base|github-pr-owner-number) = [^"\\#;]+$/i
}
function config(path:string) {
  let allowed:RegExp|undefined
  for (const line of small(path).split(/\r?\n/)) {
    if (!line) continue
    const header = /^\[(?:(core|user)|(remote|branch) "[^"\\]+")\]$/.exec(line)
    if (header) allowed = KEYS[header[1] ?? header[2]!]
    else plain(line[0]==='\t' && allowed?.test(line.slice(1)))
  }
}

export function gitLayout(dir:string):GitLayout|undefined {
  try {
    plain(same(realpathSync.native(dir),dir))
    const dot = join(dir,'.git'), stat = lstatSync(dot)
    let common = dot
    if (!stat.isDirectory()) {
      const pointer = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(small(dot))
      plain(pointer && isAbsolute(pointer[1]!))
      const admin = resolve(pointer[1]!)
      plain(basename(dirname(admin))==='worktrees')
      folder(admin)
      head(admin)
      common = resolve(admin,small(join(admin,'commondir')).trim())
      plain(same(common,dirname(dirname(admin))))
    }
    plain(basename(common)==='.git')
    folder(common)
    common = realpathSync.native(common)
    plain(basename(common)==='.git')
    // Git refuses a repository of another user. That is known here only where files have an owner,
    // so a checkout on another volume, or with another owner, is left to Git.
    const places = [statSync(dir),stat,statSync(common)]
    plain(places.every(s=>s.dev===places[0]!.dev && (!process.geteuid || s.uid===process.geteuid())))
    head(common)
    folder(join(common,'objects'))
    folder(join(common,'refs'))
    config(join(common,'config'))
    const worktrees = [dirname(common)], linked = join(common,'worktrees')
    if (lstatSync(linked,{throwIfNoEntry:false})) {
      folder(linked)
      for (const name of readdirSync(linked)) {
        const back = small(join(linked,name,'gitdir')).trim()
        plain(isAbsolute(back) && /[\\/]\.git$/.test(back))
        worktrees.push(back.slice(0,-5))
      }
    }
    return {common,worktrees}
  } catch { return }
}

// The plain layout has SHA-1 names, no borrowed settings and, without this file, the whole history.
export const wholeHistory = ({common}:GitLayout) => !existsSync(join(common,'shallow'))
