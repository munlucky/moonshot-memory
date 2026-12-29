import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { gitLayout } from './layout.js'

export type HeadState = [] | [commit:string, shallow:string|undefined, grafts:string|undefined, replaced:[string,string][]]
function content(path:string) {
  try { return readFileSync(path,'utf8') }
  catch (e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e }
}

// The commit that is checked out, and everything beside the commits themselves that changes what Git says about their
// ancestry. Resolved IDs, not how Git happens to store them today. Throws for anything but the plain layout.
export function headState(root:string):HeadState {
  const dot=join(root,'.git')
  if (!lstatSync(dot,{throwIfNoEntry:false})) return []
  const layout=gitLayout(root)
  if (!layout) throw Error('unknown checkout')
  const {common}=layout
  const admin=lstatSync(dot).isDirectory() ? dot : readFileSync(dot,'utf8').trim().slice('gitdir: '.length)
  const head=readFileSync(join(admin,'HEAD'),'utf8').trim()
  const ref=head.startsWith('ref: ') ? head.slice(5) : undefined
  if (ref && (!/^refs\/heads\/[^\s\\:]+$/.test(ref) || ref.includes('..'))) throw Error('unknown ref')
  const packed=content(join(common,'packed-refs')) ?? ''
  let commit=ref ? content(join(common,ref))?.trim() : head
  const replacements=new Map<string,string>()
  for (const line of packed.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || line.startsWith('^')) continue
    const [id,name]=line.split(' ')
    if (!name || !id) throw Error('bad ref')
    if (name===ref) commit ??= id
    if (name.startsWith('refs/replace/')) replacements.set(name.slice(13),id)
  }
  if (!commit || !/^[a-f0-9]{40}$/.test(commit)) throw Error('unresolved HEAD')
  const replace=join(common,'refs/replace')
  if (lstatSync(replace,{throwIfNoEntry:false})) for (const name of readdirSync(replace))
    replacements.set(name,readFileSync(join(replace,name),'utf8').trim())
  return [commit,content(join(common,'shallow')),content(join(common,'info/grafts')),[...replacements].sort()]
}
