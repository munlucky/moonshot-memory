import { existsSync, realpathSync, readFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { resolve, dirname, join, relative, isAbsolute, sep } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Fault, inputDigest, requireThat, uuid } from '../domain/records.js'
import { stage } from './files.js'
import { git } from '../adapters/git/checkout.js'

export function home() {
  return resolve(process.env.MOONSHOT_MEMORY_HOME || join(homedir(), '.moonshot-memory'))
}
export function init() {
  mkdirSync(home(), {recursive: true, mode: 0o700})
  return {status: 'initialized'}
}
const link = z.strictObject({run_id:z.string(), task_id:z.string(), worktreePath:z.string(), startBaselineSha:z.string()})
const bindings = z.array(z.strictObject({binding_id: uuid, project_id: uuid, root: z.string().min(1),
  git:z.strictObject({family:z.string(),checkout:z.string()}).optional(),relay:z.array(link).optional()}))
export type Binding = z.infer<typeof bindings>[number]
const file = () => join(home(), 'bindings.json')
function load() {
  if (!existsSync(file())) return []
  const result = bindings.safeParse(JSON.parse(readFileSync(file(), 'utf8')))
  requireThat(result.success, 'CONFLICT', 3)
  return result.data
}
const same = (a:string,b:string) => relative(a,b)===''
const hasGit = (root:string) => existsSync(join(root,'.git'))

// Git can reuse both the worktree name and its administrative path after removal.
function identity(path:string) {
  const s=statSync(path,{bigint:true})
  return inputDigest('git identity',[String(s.dev),String(s.ino),String(s.birthtimeNs)])
}

// A copied .git pointer alone does not establish membership in a worktree family.
function gitFamily(root:string, all:Binding[], code:'CONFLICT'|'UNBOUND') {
  const common=(dir:string)=>{
    const [top,shared]=git(dir,['rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir'],true).split('\n')
    requireThat(top && shared && same(top,dir) && existsSync(shared),code,3)
    return realpathSync.native(shared)
  }
  const shared=common(root)
  const family=identity(shared)
  const stamp=(dir:string)=>({family,checkout:identity(join(dir,'.git'))})
  const roots=git(root,['worktree','list','--porcelain','-z'],true).split('\0')
    .filter(line=>line.startsWith('worktree ')).map(line=>line.slice(9))
  requireThat(roots.some(path=>same(root,path)),code,3)
  const pinned=new Set(all.filter(b=>b.git).map(b=>b.project_id))
  const related:Binding[]=[]
  for (const b of all) {
    if (!roots.some(path=>same(b.root,path)) || !hasGit(b.root)) continue
    const current=same(root,b.root)
    const mark=stamp(b.root)
    if (b.git ? b.git.family!==family || b.git.checkout!==mark.checkout : pinned.has(b.project_id)) {
      requireThat(!current,code,3)
      continue
    }
    if (!current) requireThat(same(shared,common(b.root)),code,3)
    related.push(b)
  }
  requireThat(new Set(related.map(b=>b.project_id)).size<=1,code,3)
  const project=related[0]?.project_id
  if (project) {
    const peers=all.filter(b=>b.project_id===project)
    // Legacy rows have no identity. Only adopt them together from a consistent live family.
    requireThat(peers.every(b=>b.git ? b.git.family===family :
      pinned.has(project) || !existsSync(b.root) || related.includes(b)),code,3)
  }
  return {related,stamp}
}

export function bind(root?: string, project?: string) {
  requireThat(project === undefined || uuid.safeParse(project).success)
  if (root===undefined) root=git(process.cwd(),['rev-parse','--show-toplevel'])
  requireThat(existsSync(root) && statSync(root).isDirectory())
  root = realpathSync.native(root)
  const all = load()
  const matches=all.filter(b=>same(b.root,root))
  requireThat(matches.length<=1,'CONFLICT',3)
  const found = matches[0]
  const family=hasGit(root) ? gitFamily(root,all,'CONFLICT') : undefined
  const inferred=family?.related[0]?.project_id
  requireThat(!project || !inferred || project===inferred,'CONFLICT',3)
  project ??= inferred ?? found?.project_id
  if (project && !inferred) requireThat(all.every(b=>b.project_id!==project ||
    (!family && !b.git && !hasGit(b.root))),'CONFLICT',3)
  requireThat(!found || project===found.project_id,'CONFLICT',3)
  const binding:Binding=found ?? {binding_id:randomUUID(),project_id:project ?? randomUUID(),root}
  if (family) {
    if (found && family.related.every(b=>b.git)) return found
    for (const peer of family.related) peer.git ??= family.stamp(peer.root)
    binding.git ??= family.stamp(root)
  } else if (found) {
    return binding
  }
  if (!found) all.push(binding)
  init()
  renameSync(stage(file(), JSON.stringify(all) + '\n'), file())
  return binding
}
function verified(binding:Binding,all:Binding[]) {
  requireThat(all.filter(b=>same(b.root,binding.root) || b.binding_id===binding.binding_id).length===1,'UNBOUND',3)
  if (hasGit(binding.root)) {
    gitFamily(binding.root,all,'UNBOUND')
  } else {
    requireThat(all.every(b=>b.project_id!==binding.project_id || (!b.git && !hasGit(b.root))),'UNBOUND',3)
  }
  return binding
}
export function current() {
  const all = load()
  let dir = realpathSync.native(process.cwd())
  for (;;) {
    const match = all.find(b => relative(b.root, dir) === '')
    if (match) return verified(match,all)
    requireThat(!hasGit(dir) && dir !== dirname(dir), 'UNBOUND', 3)
    dir = dirname(dir)
  }
}
export function connectRun(binding: Binding, target: z.infer<typeof link>, confirm?: string) {
  const all = load()
  const owner = all.find(b => b.relay?.some(item => item.run_id === target.run_id))
  const existing = owner?.relay?.find(item => item.run_id === target.run_id)
  const digest = inputDigest('relay import',[binding.binding_id,binding.project_id,target])
  if (existing) {
    requireThat(owner?.binding_id === binding.binding_id &&
      inputDigest('relay import',[owner.binding_id,owner.project_id,existing]) === digest,'CONFLICT',3)
    return
  }
  if (!confirm) return {status:'confirmation_required',project_id:binding.project_id,...target,digest}
  requireThat(confirm === digest,'CONFLICT',3)
  const local = all.find(b => b.binding_id === binding.binding_id)
  requireThat(local,'UNBOUND',3)
  local.relay = [...(local.relay ?? []),target]
  renameSync(stage(file(),JSON.stringify(all) + '\n'),file())
}
export function forServer(explicit?: string, hostRoot?: string,
  failed?: (reason:'binding_conflict'|'binding_missing'|'binding_root')=>void) {
  const env = process.env.MOONSHOT_MEMORY_BINDING
  if (env && explicit !== undefined && env !== explicit) {
    failed?.('binding_conflict')
    throw new Fault('UNBOUND',3)
  }
  const id = explicit ?? (env || undefined)
  if (id === undefined && !hostRoot) {
    failed?.('binding_missing')
    throw new Fault('UNBOUND',3)
  }
  const all=load()
  const matches = all.filter(b => id !== undefined ? b.binding_id === id :
    relative(b.root,hostRoot!) === '')
  const binding = matches[0]
  requireThat(matches.length === 1 && binding && existsSync(binding.root) &&
    statSync(binding.root).isDirectory() && !relative(realpathSync.native(binding.root),binding.root), 'UNBOUND', 3)
  if (hostRoot && relative(hostRoot,binding.root)) {
    failed?.('binding_root')
    throw new Fault('UNBOUND',3)
  }
  return verified(binding,all)
}
export function inside(root: string, path: string) {
  const rel = relative(root, path)
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
