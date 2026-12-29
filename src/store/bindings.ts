import { existsSync, lstatSync, realpathSync, readFileSync, mkdirSync, statSync } from 'node:fs'
import { resolve, dirname, basename, join, relative, isAbsolute, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { z } from '../domain/z.js'
import { Fault, inputDigest, requireThat, uuid } from '../domain/records.js'
import { readSettled, replaceFile, stage, withFileLock } from './files.js'
import { commitIds, git, probeGit } from '../adapters/git/checkout.js'
import { gitLayout, type GitLayout } from '../adapters/git/layout.js'
import { sharedProject } from './remote-config.js'

export function home() {
  return resolve(process.env.MOONSHOT_MEMORY_HOME || join(homedir(), '.moonshot-memory'))
}
export function init() {
  mkdirSync(home(), {recursive: true, mode: 0o700})
  return {status: 'initialized'}
}
const link = z.strictObject({run_id:z.string(), task_id:z.string(), worktreePath:z.string(), startBaselineSha:z.string()})
export const PERSONAL_ID = '00000000-0000-0000-0000-000000000000'
const projectId = uuid.refine(id=>id!==PERSONAL_ID)
const bindings = z.array(z.strictObject({binding_id: uuid, project_id: projectId, root: z.string().min(1),
  git:z.strictObject({family:z.string(),checkout:z.string()}).optional(),relay:z.array(link).optional()}))
export type Binding = z.infer<typeof bindings>[number]
const file = () => join(home(), 'bindings.json')
// Registration is the first write to a home. Leave no permanent lock file in its inventory.
// Collisions only serialize a few unrelated registrations, and the temporary file count is bounded.
const registryLock = () => join(tmpdir(),'moonmem-bindings-'+inputDigest('home',normalizeAttributionPath(home())).slice(0,2))
function cloneBindings(list: readonly Binding[]): Binding[] {
  return list.map(b => ({
    ...b,
    ...(b.git ? { git: { ...b.git } } : {}),
    ...(b.relay ? { relay: b.relay.map(r => ({ ...r })) } : {})
  }))
}
let cachedBindings: { path: string, raw: string, data: Binding[] } | undefined
function load(): Binding[] {
  const p = file()
  if (!existsSync(p)) return []
  const raw = readSettled(p)
  if (cachedBindings && cachedBindings.path === p && cachedBindings.raw === raw) {
    return cloneBindings(cachedBindings.data)
  }
  const result = bindings.safeParse(JSON.parse(raw))
  requireThat(result.success, 'CONFLICT', 3)
  cachedBindings = { path: p, raw, data: result.data }
  return cloneBindings(result.data)
}
function loadReadOnlyFast(): readonly Binding[] {
  const p = file()
  if (!existsSync(p)) return []
  const raw = readSettled(p)
  if (cachedBindings && cachedBindings.path === p && cachedBindings.raw === raw) {
    return cachedBindings.data
  }
  const result = bindings.safeParse(JSON.parse(raw))
  requireThat(result.success, 'CONFLICT', 3)
  cachedBindings = { path: p, raw, data: result.data }
  return result.data
}
export const boundRoots = () => load().map(({root,binding_id})=>({root,binding_id}))
export const registeredBindings = () => load()
const same = (a:string,b:string) => relative(a,b)===''
const hasGit = (root:string) => existsSync(join(root,'.git'))

// Git can reuse both the worktree name and its administrative path after removal.
function identity(path:string) {
  const s=statSync(path,{bigint:true})
  return inputDigest('git identity',[String(s.dev),String(s.ino),String(s.birthtimeNs)])
}

const locationArgs=['rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir']
const worktreeArgs=['worktree','list','--porcelain','-z']
type GitProbe = [location:string, worktrees:string]

// Git itself accepted this checkout when it was registered. While the same .git is still in place,
// the files say what Git would say. Any other checkout, layout or refusal is decided by Git.
function knownLayout(dir:string, all:readonly Binding[]) {
  const b=all.find(b=>same(b.root,dir))
  try { return b?.git && identity(join(dir,'.git'))===b.git.checkout ? gitLayout(dir) : undefined } catch { return }
}

// A copied .git pointer alone does not establish membership in a worktree family.
function gitFamily(root:string, all:readonly Binding[], code:'CONFLICT'|'UNBOUND', checked?:GitProbe|GitLayout) {
  const probe=Array.isArray(checked) ? checked : undefined
  const layout=Array.isArray(checked) ? undefined : checked ?? knownLayout(root,all)
  const common=(dir:string,location?:string)=>{
    const plain=dir===root ? layout : knownLayout(dir,all)
    if (plain) return plain.common
    location ??= git(dir,locationArgs,true)
    const [top,shared]=location.split('\n')
    requireThat(top && shared && same(top,dir) && existsSync(shared),code,3)
    return realpathSync.native(shared)
  }
  const shared=common(root,probe?.[0])
  const family=identity(shared)
  const stamp=(dir:string)=>({family,checkout:identity(join(dir,'.git'))})
  const plain=layout?.worktrees
  const roots=plain?.some(path=>same(root,path)) ? plain : (probe?.[1] ?? git(root,worktreeArgs,true)).split('\0')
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

export function bind(root?: string, project?: string, linkedOnly=false) {
  return withFileLock(registryLock(),()=>bindLocked(root,project,linkedOnly))
}
function bindLocked(root:string|undefined, project:string|undefined, linkedOnly:boolean) {
  requireThat(project === undefined || projectId.safeParse(project).success)
  if (root===undefined) root=git(process.cwd(),['rev-parse','--show-toplevel'])
  requireThat(existsSync(root) && statSync(root).isDirectory())
  root = realpathSync.native(root)
  const all = load()
  const matches=all.filter(b=>same(b.root,root))
  requireThat(matches.length<=1,'CONFLICT',3)
  const found = matches[0]
  const family=hasGit(root) ? gitFamily(root,all,'CONFLICT') : undefined
  const inferred=family?.related[0]?.project_id
  if (linkedOnly) {
    requireThat(inferred && family && lstatSync(join(root,'.git')).isFile(),'UNBOUND',3)
    const key=normalizeAttributionPath(root)
    const shared=family.stamp(root).family
    requireThat(all.every(b=>b.project_id===inferred || (b.git?.family!==shared &&
      !b.relay?.some(r=>normalizeAttributionPath(r.worktreePath)===key))),'UNBOUND',3)
  }
  requireThat(!project || !inferred || project===inferred,'CONFLICT',3)
  project ??= inferred ?? found?.project_id
  if (!project && family) {
    // Another computer of the user may know this repository already. A second clone here stays a project of its own.
    const shared=sharedProject(root)
    if (projectId.safeParse(shared).success && all.every(b=>b.project_id!==shared)) project=shared
  }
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
  replaceFile(stage(file(), JSON.stringify(all) + '\n'), file())
  return binding
}
// Only for a project that has learned nothing yet. The caller has checked that.
export function adoptProject(from:string, to:string) {
  requireThat(projectId.safeParse(to).success)
  return withFileLock(registryLock(),()=>{
    const all=load()
    if (all.some(b=>b.project_id===to)) return false
    replaceFile(stage(file(),JSON.stringify(all.map(b=>b.project_id===from ? {...b,project_id:to} : b))+'\n'),file())
    return true
  })
}
export const verifiedBinding = (binding:Binding) => verified(binding,loadReadOnlyFast())
function verified(binding:Binding,all:readonly Binding[],probe?:GitProbe|GitLayout) {
  requireThat(all.filter(b=>same(b.root,binding.root) || b.binding_id===binding.binding_id).length===1,'UNBOUND',3)
  if (hasGit(binding.root)) {
    gitFamily(binding.root,all,'UNBOUND',probe)
  } else {
    requireThat(!probe && all.every(b=>b.project_id!==binding.project_id || (!b.git && !hasGit(b.root))),'UNBOUND',3)
  }
  return binding
}
function bindLinked(root:string) {
  try { return bind(root,undefined,true) } catch { throw new Fault('UNBOUND',3) }
}
export function current(autoBind=false) {
  const all = loadReadOnlyFast()
  let dir = realpathSync.native(process.cwd())
  for (;;) {
    const match = all.find(b => relative(b.root, dir) === '')
    if (match) return verified(match,all)
    if (autoBind && hasGit(dir)) return bindLinked(dir)
    requireThat(!hasGit(dir) && dir !== dirname(dir), 'UNBOUND', 3)
    dir = dirname(dir)
  }
}
export function connectRun(binding: Binding, target: z.infer<typeof link>, confirm?: string) {
  return withFileLock(registryLock(),()=>connectLocked(binding,target,confirm))
}
function connectLocked(binding:Binding,target:z.infer<typeof link>,confirm?:string) {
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
  replaceFile(stage(file(),JSON.stringify(all) + '\n'),file())
}
function selectServerBinding(explicit?: string, hostRoots?: string|string[],
  failed?: (reason:'roots_multiple'|'binding_conflict'|'binding_missing'|'binding_root')=>void) {
  const env = process.env.MOONSHOT_MEMORY_BINDING
  if (env && explicit !== undefined && env !== explicit) {
    failed?.('binding_conflict')
    throw new Fault('UNBOUND',3)
  }
  const id = explicit ?? (env || undefined)
  if (id === undefined && !hostRoots) {
    failed?.('binding_missing')
    throw new Fault('UNBOUND',3)
  }
  const all=loadReadOnlyFast()
  // Resolve all roots against one snapshot before applying a pin. A pin must
  // never hide a second registration, even one whose Git identity has changed.
  let hostRoot = typeof hostRoots==='string' ? hostRoots : hostRoots?.[0]
  if (Array.isArray(hostRoots) && hostRoots.length!==1) {
    const registered = all.filter(b=>hostRoots.some(root=>same(b.root,root)))
    if (registered.length!==1) {
      failed?.(registered.length?'roots_multiple':'binding_missing')
      throw new Fault('UNBOUND',3)
    }
    hostRoot = registered[0]!.root
  }
  const matches = all.filter(b => id !== undefined ? b.binding_id === id :
    relative(b.root,hostRoot!) === '')
  const binding = matches[0]
  requireThat(matches.length === 1 && binding && existsSync(binding.root) &&
    statSync(binding.root).isDirectory() && !relative(realpathSync.native(binding.root),binding.root), 'UNBOUND', 3)
  if (hostRoot && relative(hostRoot,binding.root)) {
    failed?.('binding_root')
    throw new Fault('UNBOUND',3)
  }
  return {binding,all}
}
export function forServer(...args:Parameters<typeof selectServerBinding>) {
  const {binding,all}=selectServerBinding(...args)
  return verified(binding,all)
}
export async function forMcp(...args:Parameters<typeof selectServerBinding>) {
  const [id,roots]=args
  const root=typeof roots==='string' ? roots : roots?.length===1 ? roots[0] : undefined
  if (root && id===undefined && !process.env.MOONSHOT_MEMORY_BINDING &&
      hasGit(root) && !loadReadOnlyFast().some(b=>same(b.root,root))) bindLinked(root)
  const {binding,all}=selectServerBinding(...args)
  if (!hasGit(binding.root)) return verified(binding,all)
  const ownership=()=>{
    const live=selectServerBinding(...args)
    requireThat(live.binding.root===binding.root && live.binding.binding_id===binding.binding_id &&
      live.binding.project_id===binding.project_id,'UNBOUND',3)
    return live
  }
  // Check the layout once, after the ownership recheck. Use it only in this synchronous turn.
  if (binding.git) {
    await Promise.resolve()
    const live=ownership()
    const layout=knownLayout(binding.root,live.all)
    if (layout?.worktrees.some(path=>same(path,binding.root))) return verified(live.binding,live.all,layout)
  }
  const probe=await Promise.all([probeGit(binding.root,locationArgs),probeGit(binding.root,worktreeArgs)])
  const live=ownership()
  return verified(live.binding,live.all,probe)
}
export function inside(root: string, path: string) {
  const rel = relative(root, path)
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export type PathAttributionReason =
  | 'MATCHED'
  | 'PROJECT_UNKNOWN'
  | 'CWD_SIBLING_WORKTREE_APPROVED'
  | 'CWD_SIBLING_WORKTREE_UNAPPROVED'
  | 'CWD_DELETED_IN_BINDING_HISTORY'
  | 'CWD_DELETED_UNKNOWN'
  | 'PROJECT_MISMATCH'
  | 'PROJECT_CONFLICT'

export type SiblingWorktree = {
  root: string
  binding_id?: string
  approved: boolean
  conflict: boolean
}

export type BindingHistory = {
  current_roots: Set<string>
  current_relay_paths: Set<string>
  other_roots: Set<string>
  other_relay_paths: Set<string>
  overlapping_paths: Set<string>
}

function canonicalPath(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync.native(abs)
  } catch {
    const tail: string[] = []
    let cur = abs
    for (;;) {
      const parent = dirname(cur)
      if (parent === cur) return abs
      tail.unshift(basename(cur))
      cur = parent
      if (existsSync(cur)) {
        try {
          return join(realpathSync.native(cur), ...tail)
        } catch {
          return abs
        }
      }
    }
  }
}

export function normalizeAttributionPath(p: string): string {
  const c = canonicalPath(p)
  return process.platform === 'win32' ? c.toLowerCase() : c
}

function loadBindingsReadOnly(): Binding[] {
  if (!existsSync(file())) return []
  try {
    const result = bindings.safeParse(JSON.parse(readSettled(file())))
    return result.success ? result.data : []
  } catch {
    return []
  }
}

function readSyncSlotStatus(path: string, binding: Binding): 'active' | 'paused' | 'disabled' | 'other_owner' | 'missing' {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return 'missing'
  if (!stat.isFile() || stat.nlink !== 1) return 'disabled'
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    if (parsed.schema_version !== 1 || parsed.project_id !== binding.project_id) return 'disabled'
    if (parsed.binding_id !== binding.binding_id) return 'other_owner'
    if (parsed.status === 'active') {
      return typeof parsed.scope_digest === 'string' && parsed.scope_digest.length === 64 &&
        Array.isArray(parsed.entries) && parsed.entries.length > 0
        ? 'active'
        : 'disabled'
    }
    if (parsed.status === 'paused') return 'paused'
    return 'disabled'
  } catch {
    return 'disabled'
  }
}

function syncSlotStatus(binding:Binding) {
  const root = join(home(), 'projects', binding.project_id)
  const own = join(root, 'sync-' + binding.binding_id + '.json')
  const ownStatus = readSyncSlotStatus(own, binding)
  if (ownStatus !== 'missing') return ownStatus==='other_owner' ? 'disabled' : ownStatus
  const legacy = join(root, 'collection', 'sync-state.json')
  const status=readSyncSlotStatus(legacy,binding)
  return status==='other_owner' ? 'missing' : status
}

export function isBindingSyncApproved(binding: Binding): boolean {
  return syncSlotStatus(binding)==='active'
}

export function canCollectSibling(binding:Binding,cwd:string,reason:PathAttributionReason) {
  if (reason!=='CWD_DELETED_IN_BINDING_HISTORY' &&
      !(reason==='CWD_SIBLING_WORKTREE_UNAPPROVED' && hasGit(binding.root))) return false
  if (!isBindingSyncApproved(binding)) return false
  const key=normalizeAttributionPath(cwd)
  const peers=load().filter(b=>normalizeAttributionPath(b.root)===key)
  return !peers.length || (peers.length===1 && peers[0]!.project_id===binding.project_id &&
    syncSlotStatus(peers[0]!)==='missing')
}

// Deleted checkouts can share a repository with a surviving checkout. Every registered project
// that still exists must be verifiable. One whose folders are all gone has nothing left to compare,
// and its own paths are refused by history. It must not switch this off for everyone else.
export function uniqueCommits(binding:Binding,ids:string[]) {
  try {
    const all=load()
    requireThat(all.some(b=>b.binding_id===binding.binding_id && b.project_id===binding.project_id &&
      same(b.root,binding.root)) && hasGit(binding.root),'UNBOUND',3)
    verified(binding,all)
    const matches=commitIds(binding.root,ids)
    // The other projects can only take commits away.
    if (!matches.size) return matches
    const others=Map.groupBy(all.filter(b=>b.project_id!==binding.project_id),b=>b.project_id)
    for (const peers of others.values()) {
      const live=peers.find(b=>hasGit(b.root))
      if (!live) {
        if (peers.every(b=>!b.git || !existsSync(b.root))) continue
        return new Set<string>()
      }
      verified(live,all)
      for (const id of commitIds(live.root,ids)) matches.delete(id)
    }
    return matches
  } catch { return new Set<string>() }
}

type LiveGitFamily = {
  shared: string
  family: string
  worktrees: Map<string, string>
}

function readGitCommon(dir: string, all: Binding[]): string | undefined {
  const plain = knownLayout(dir, all)
  if (plain) return plain.common
  return commonFromGit(dir,git(dir,locationArgs,true))
}

function commonFromGit(dir:string,out:string) {
  if (!out) return undefined
  const [top, shared] = out.split(/\r?\n/)
  if (!top || !shared || !same(top, dir) || !existsSync(shared)) return undefined
  try {
    return realpathSync.native(shared)
  } catch {
    return undefined
  }
}

function inspectGitFamilyReadOnly(root: string, all: Binding[]): LiveGitFamily | undefined {
  if (!hasGit(root)) return undefined
  const shared = readGitCommon(root, all)
  if (!shared) return undefined
  let family: string
  try {
    family = identity(shared)
  } catch {
    return undefined
  }
  const plain = knownLayout(root, all)?.worktrees
  const listed = plain?.some(wt => same(wt, root)) ? plain : git(root, worktreeArgs, true).split('\0')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice(9))
  const worktrees = new Map<string, string>()
  for (const wt of listed) {
    if (!wt) continue
    try {
      const canonical = realpathSync.native(wt)
      worktrees.set(normalizeAttributionPath(canonical), canonical)
    } catch {
      // Prunable or deleted worktree path is not an active checkout on disk.
    }
  }
  if (!worktrees.has(normalizeAttributionPath(root))) return undefined
  return { shared, family, worktrees }
}

function buildBindingHistory(binding: Binding, all: Binding[]): BindingHistory {
  const current_roots = new Set<string>([normalizeAttributionPath(binding.root)])
  const current_relay_paths = new Set<string>()
  const other_roots = new Set<string>()
  const other_relay_paths = new Set<string>()
  const overlapping_paths = new Set<string>()

  for (const item of binding.relay ?? []) {
    if (item.worktreePath) current_relay_paths.add(normalizeAttributionPath(item.worktreePath))
  }

  for (const b of all) {
    const bKey = normalizeAttributionPath(b.root)
    const isCurrent = b.project_id === binding.project_id
    if (isCurrent) {
      current_roots.add(bKey)
      for (const item of b.relay ?? []) {
        if (item.worktreePath) current_relay_paths.add(normalizeAttributionPath(item.worktreePath))
      }
    } else {
      other_roots.add(bKey)
      if (binding.git?.family && b.git?.family === binding.git.family) {
        overlapping_paths.add(bKey)
      }
      for (const item of b.relay ?? []) {
        if (item.worktreePath) {
          const rKey = normalizeAttributionPath(item.worktreePath)
          other_relay_paths.add(rKey)
          if (binding.git?.family && b.git?.family === binding.git.family) {
            overlapping_paths.add(rKey)
          }
        }
      }
    }
  }

  for (const key of current_roots) {
    if (other_roots.has(key) || other_relay_paths.has(key)) overlapping_paths.add(key)
  }
  for (const key of current_relay_paths) {
    if (other_roots.has(key) || other_relay_paths.has(key)) overlapping_paths.add(key)
  }

  return { current_roots, current_relay_paths, other_roots, other_relay_paths, overlapping_paths }
}

export function loadBindingHistory(binding: Binding): BindingHistory {
  return buildBindingHistory(binding, load())
}

export function listSiblingWorktrees(binding: Binding): SiblingWorktree[] {
  const all = loadBindingsReadOnly()
  return siblings(binding,all,inspectGitFamilyReadOnly(binding.root,all),dir=>readGitCommon(dir,all))
}

// A sync may have several unregistered siblings. Git still decides each one.
// Limit concurrent children and classify in worktree order, independent of completion order.
export async function syncSiblings(binding: Binding) {
  const all = loadBindingsReadOnly()
  const family = inspectGitFamilyReadOnly(binding.root,all)
  const common = new Map<string,string|undefined>()
  if (family) {
    const self = normalizeAttributionPath(binding.root)
    const dirs = [...family.worktrees].filter(([key])=>key!==self)
    for (let i=0; i<dirs.length; i+=4) {
      await Promise.all(dirs.slice(i,i+4).map(async ([,dir])=>{
        if (hasGit(dir)) common.set(dir,knownLayout(dir,all)?.common ?? commonFromGit(dir,await probeGit(dir,locationArgs)))
      }))
    }
  }
  return siblings(binding,all,family,dir=>common.get(dir))
}

function siblings(binding:Binding, all:Binding[], liveGit:LiveGitFamily|undefined, common:(dir:string)=>string|undefined) {
  const history = buildBindingHistory(binding, all)
  const selfKey = normalizeAttributionPath(binding.root)
  const pinnedProject = all.some(b => b.project_id === binding.project_id && Boolean(b.git)) || Boolean(binding.git)
  const result: SiblingWorktree[] = []

  if (liveGit) {
    const familyConflict = Boolean(binding.git && binding.git.family !== liveGit.family)
    for (const [wtKey, wtRoot] of liveGit.worktrees) {
      if (wtKey === selfKey) continue
      const exact = all.filter(b => normalizeAttributionPath(b.root) === wtKey)
      const currentExact = exact.filter(b => b.project_id === binding.project_id)
      const otherExact = exact.filter(b => b.project_id !== binding.project_id)
      const wtShared = common(wtRoot)
      if (familyConflict || !wtShared || !same(wtShared, liveGit.shared) ||
          otherExact.length > 0 || history.other_roots.has(wtKey) || history.other_relay_paths.has(wtKey) ||
          history.overlapping_paths.has(wtKey) || exact.length > 1) {
        result.push({ root: wtRoot, ...(currentExact[0] ? { binding_id: currentExact[0].binding_id } : {}), approved: false, conflict: true })
        continue
      }
      if (currentExact.length === 1) {
        const peer = currentExact[0]!
        let wtCheckout: string | undefined
        try { wtCheckout = identity(join(wtRoot, '.git')) } catch { wtCheckout = undefined }
        const identityConflict = !wtCheckout || (peer.git
          ? (peer.git.family !== liveGit.family || peer.git.checkout !== wtCheckout)
          : pinnedProject)
        if (identityConflict) {
          result.push({ root: wtRoot, binding_id: peer.binding_id, approved: false, conflict: true })
          continue
        }
        result.push({
          root: wtRoot,
          binding_id: peer.binding_id,
          approved: isBindingSyncApproved(peer),
          conflict: false
        })
        continue
      }
      result.push({ root: wtRoot, approved: false, conflict: false })
    }
    return result.sort((a, b) => a.root.localeCompare(b.root))
  }

  if (!binding.git && !hasGit(binding.root)) {
    const seen = new Set<string>()
    for (const b of all) {
      if (b.project_id !== binding.project_id) continue
      if (!existsSync(b.root)) continue
      let canonical: string
      try { canonical = realpathSync.native(b.root) } catch { continue }
      const key = normalizeAttributionPath(canonical)
      if (key === selfKey || seen.has(key)) continue
      seen.add(key)
      const exact = all.filter(item => normalizeAttributionPath(item.root) === key)
      const conflict = Boolean(b.git || hasGit(canonical) || exact.length > 1 || history.overlapping_paths.has(key))
      result.push({
        root: canonical,
        binding_id: b.binding_id,
        approved: conflict ? false : isBindingSyncApproved(b),
        conflict
      })
    }
  }
  return result.sort((a, b) => a.root.localeCompare(b.root))
}

export function classifyPathAttribution(binding: Binding, rawPath: unknown): PathAttributionReason {
  if (typeof rawPath !== 'string' || !rawPath.length || !isAbsolute(rawPath)) {
    return 'PROJECT_UNKNOWN'
  }
  let canonical: string | undefined
  try {
    canonical = realpathSync.native(rawPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='ENOENT' || lstatSync(rawPath,{throwIfNoEntry:false}))
      return 'PROJECT_UNKNOWN'
  }
  // Happy path: matching binding.root requires zero git subprocesses and zero bindings.json reads.
  if (canonical !== undefined && same(binding.root, canonical)) {
    return 'MATCHED'
  }

  const all = load()
  const history = buildBindingHistory(binding, all)

  if (canonical === undefined) {
    const key = normalizeAttributionPath(rawPath)
    const inCurrent = history.current_roots.has(key) || history.current_relay_paths.has(key)
    const inOther = history.other_roots.has(key) || history.other_relay_paths.has(key)
    if (history.overlapping_paths.has(key) || (inCurrent && inOther)) {
      return 'PROJECT_CONFLICT'
    }
    if (inCurrent) {
      return 'CWD_DELETED_IN_BINDING_HISTORY'
    }
    return 'CWD_DELETED_UNKNOWN'
  }

  const key = normalizeAttributionPath(canonical)
  const inCurrentHistory = history.current_roots.has(key) || history.current_relay_paths.has(key)
  const inOtherHistory = history.other_roots.has(key) || history.other_relay_paths.has(key)
  if (history.overlapping_paths.has(key) || (inCurrentHistory && inOtherHistory)) {
    return 'PROJECT_CONFLICT'
  }

  const exact = all.filter(b => normalizeAttributionPath(b.root) === key)
  const currentExact = exact.filter(b => b.project_id === binding.project_id)
  const otherExact = exact.filter(b => b.project_id !== binding.project_id)

  const bindingHasGit = hasGit(binding.root)
  const liveGit = bindingHasGit ? inspectGitFamilyReadOnly(binding.root, all) : undefined

  if (binding.git && (!liveGit || liveGit.family !== binding.git.family)) {
    return 'PROJECT_CONFLICT'
  }

  if (liveGit) {
    if (liveGit.worktrees.has(key)) {
      const wtShared = hasGit(canonical) ? readGitCommon(canonical, all) : undefined
      if (!wtShared || !same(wtShared, liveGit.shared)) {
        return 'PROJECT_CONFLICT'
      }
      if (otherExact.length > 0 || inOtherHistory || exact.length > 1) {
        return 'PROJECT_CONFLICT'
      }
      const pinnedProject = all.some(b => b.project_id === binding.project_id && Boolean(b.git)) || Boolean(binding.git)
      if (currentExact.length === 1) {
        const peer = currentExact[0]!
        let wtCheckout: string
        try {
          wtCheckout = identity(join(canonical, '.git'))
        } catch {
          return 'PROJECT_CONFLICT'
        }
        if (peer.git ? (peer.git.family !== liveGit.family || peer.git.checkout !== wtCheckout) : pinnedProject) {
          return 'PROJECT_CONFLICT'
        }
        return isBindingSyncApproved(peer)
          ? 'CWD_SIBLING_WORKTREE_APPROVED'
          : 'CWD_SIBLING_WORKTREE_UNAPPROVED'
      }
      return 'CWD_SIBLING_WORKTREE_UNAPPROVED'
    }

    // Detect copied/impostor .git pointer claiming the same shared git directory outside worktree list.
    if (hasGit(canonical)) {
      const dotGit = join(canonical, '.git')
      const dotGitStat = lstatSync(dotGit, { throwIfNoEntry: false })
      if (dotGitStat) {
        if (dotGitStat.isDirectory()) {
          try {
            if (same(realpathSync.native(dotGit), liveGit.shared)) return 'PROJECT_CONFLICT'
          } catch { /* ignore */ }
        } else {
          const candidateShared = readGitCommon(canonical, all)
          if (candidateShared && same(candidateShared, liveGit.shared)) {
            return 'PROJECT_CONFLICT'
          }
        }
      }
    }

    if (inCurrentHistory) {
      return 'PROJECT_CONFLICT'
    }
    return 'PROJECT_MISMATCH'
  }

  if (inCurrentHistory) {
    if (exact.length > 1 || otherExact.length > 0 || hasGit(canonical)) {
      return 'PROJECT_CONFLICT'
    }
    if (currentExact.length === 1) {
      const peer = currentExact[0]!
      if (peer.git) return 'PROJECT_CONFLICT'
      return isBindingSyncApproved(peer)
        ? 'CWD_SIBLING_WORKTREE_APPROVED'
        : 'CWD_SIBLING_WORKTREE_UNAPPROVED'
    }
    return 'PROJECT_CONFLICT'
  }

  return 'PROJECT_MISMATCH'
}
