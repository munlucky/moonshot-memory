import { existsSync, realpathSync, readFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { resolve, dirname, join, relative, isAbsolute, sep } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Fault, inputDigest, requireThat, uuid } from '../domain/records.js'
import { stage } from './files.js'

export function home() {
  return resolve(process.env.MOONSHOT_MEMORY_HOME || join(homedir(), '.moonshot-memory'))
}
export function init() {
  mkdirSync(home(), {recursive: true, mode: 0o700})
  return {status: 'initialized'}
}
const link = z.strictObject({run_id:z.string(), task_id:z.string(), worktreePath:z.string(), startBaselineSha:z.string()})
const bindings = z.array(z.strictObject({binding_id: uuid, project_id: uuid, root: z.string().min(1),
  relay:z.array(link).optional()}))
export type Binding = z.infer<typeof bindings>[number]
const file = () => join(home(), 'bindings.json')
function load() {
  if (!existsSync(file())) return []
  const result = bindings.safeParse(JSON.parse(readFileSync(file(), 'utf8')))
  requireThat(result.success, 'CONFLICT', 3)
  return result.data
}
export function bind(root: string, project?: string) {
  requireThat(project === undefined || uuid.safeParse(project).success)
  requireThat(existsSync(root) && statSync(root).isDirectory())
  root = realpathSync.native(root)
  init()
  const all = load()
  const found = all.find(b => relative(b.root, root) === '')
  if (found) {
    requireThat(!project || project === found.project_id, 'CONFLICT', 3)
    return found
  }
  const binding = {binding_id: randomUUID(), project_id: project ?? randomUUID(), root}
  renameSync(stage(file(), JSON.stringify([...all, binding]) + '\n'), file())
  return binding
}
export function current() {
  const all = load()
  let dir = realpathSync.native(process.cwd())
  for (;;) {
    const match = all.find(b => relative(b.root, dir) === '')
    if (match) return match
    requireThat(dir !== dirname(dir), 'UNBOUND', 3)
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
  const matches = load().filter(b => id !== undefined ? b.binding_id === id :
    relative(b.root,hostRoot!) === '')
  const binding = matches[0]
  requireThat(matches.length === 1 && binding && existsSync(binding.root) &&
    statSync(binding.root).isDirectory() && !relative(realpathSync.native(binding.root),binding.root), 'UNBOUND', 3)
  if (hostRoot && relative(hostRoot,binding.root)) {
    failed?.('binding_root')
    throw new Fault('UNBOUND',3)
  }
  return binding
}
export function inside(root: string, path: string) {
  const rel = relative(root, path)
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
