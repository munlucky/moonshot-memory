import { createRequire } from 'node:module'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { Fault, requireThat } from '../domain/records.js'
import { addNote, type HostRun } from '../store/usage-log.js'
import { autoSettings, autoStatus, excludedFolder, learnNew, runAuto, setAuto } from '../store/auto-loop.js'
import { bind, boundRoots, current, forServer, normalizeAttributionPath, type Binding } from '../store/bindings.js'

// Each command loads only what it runs.
const load = createRequire(import.meta.url)
const onboarding = () => load('../adapters/sessions/onboarding-scope.js') as typeof import('../adapters/sessions/onboarding-scope.js')
const syncState = () => load('../adapters/sessions/sync-state.js') as typeof import('../adapters/sessions/sync-state.js')
const standing = () => load('../retrieval/standing-rules.js') as typeof import('../retrieval/standing-rules.js')
const reports = () => load('./auto-report.js') as typeof import('./auto-report.js')

// What was learned without asking also changes the rules in a file the user exported.
function follow<T extends {hosts?:HostRun[]}>(binding:Binding, result:T) {
  return result.hosts?.some(h=>h.applied) ? {...result,...standing().refreshed(binding)} : result
}

export function checkout() {
  let root=realpathSync.native(process.cwd())
  for (;;) {
    const git=lstatSync(join(root,'.git'),{throwIfNoEntry:false})
    if (git) return {root,main:git.isDirectory()}
    if (dirname(root)===root) return
    root=dirname(root)
  }
}

export function enroll(root:string, entries=onboarding().onboardingRoots().entries) {
  const binding=bind(root)
  const previous=syncState().loadSyncState(binding)
  if (previous) return {binding,status:previous.status}
  if (!entries.length) return {binding,status:'no_sources'}
  const file=onboarding().writeScopeManifest(binding,entries)
  const plan=syncState().enableSync(binding,file,undefined,false,entries)
  requireThat(plan.status==='preview','CONFLICT',3)
  syncState().enableSync(binding,file,plan.digest,false,entries)
  return {binding,status:'enabled'}
}

export function hookBinding() {
  const {on,all_projects,excluded}=autoSettings()
  requireThat(!excludedFolder(realpathSync.native(process.cwd()),excluded),'UNBOUND',3)
  if (!on || !all_projects) return current(true)
  const git=checkout()
  requireThat(git,'UNBOUND',3)
  // Linked worktrees still require a known family. A pin must never register a different checkout.
  if (!git.main) return current(true)
  if (process.env.MOONSHOT_MEMORY_BINDING) forServer(undefined,git.root)
  const registered=boundRoots().some(b=>!relative(b.root,git.root))
  if (registered) {
    const binding=current()
    if (syncState().loadSyncState(binding)) return binding
  }
  return enroll(git.root).binding
}

function here():Binding|undefined {
  try { return current() }
  catch (error) { if (!(error instanceof Fault && error.code==='UNBOUND')) throw error }
}

// The user's own pause outlives the exclusion that stopped it first.
export function pauseByUser(binding:Binding) {
  const {on,paused}=autoSettings()
  if (paused.includes(binding.binding_id)) setAuto(on,{paused:paused.filter(id=>id!==binding.binding_id)})
  return syncState().pauseSync(binding)
}

function changeExclusion(folder:string, exclude:boolean) {
  requireThat(folder.trim())
  const target=normalizeAttributionPath(folder)
  const {on,excluded,paused}=autoSettings()
  const next=excluded.filter(f=>relative(f,target))
  if (exclude) next.push(target)
  const result=setAuto(on,{excluded:next})
  const changed:string[]=[], failed:string[]=[], stopped=new Set(paused)
  for (const {root} of boundRoots()) {
    if (!excludedFolder(root,[target]) || (!exclude && excludedFolder(root,next))) continue
    try {
      const binding=forServer(undefined,root)
      const state=syncState().loadSyncState(binding)
      if (exclude && state?.status==='active') {
        syncState().pauseSync(binding)
        stopped.add(binding.binding_id)
      } else if (!exclude && stopped.delete(binding.binding_id) && state?.status==='paused') {
        syncState().saveSyncState(binding,{...state,status:'active',updated_at:new Date().toISOString()},state)
      } else continue
      changed.push(root)
    } catch { failed.push(root) }
  }
  setAuto(on,{paused:[...stopped]})
  return {...result,changed,failed}
}

export function autoCommand([sub,folder,...extra]:string[], values:{days?:string,text?:boolean,json?:boolean}={}) {
  requireThat(!extra.length && (sub==='report' || (values.days===undefined && !values.text)))
  if (sub==='note') {
    requireThat(folder && folder.trim() && folder.length<=2000)
    return addNote(folder.trim(),here()?.project_id)
  }
  if (sub==='exclude' || sub==='include') {
    requireThat(folder)
    return changeExclusion(folder,sub==='exclude')
  }
  if (sub==='card') {
    requireThat(folder===undefined || folder==='ended')
    return import('../adapters/sessions/make-card.js').then(async ({makeCard})=>{
      const card=await makeCard(current(),{ended:folder==='ended'})
      // The card stored the session. A host that just refused a call is not asked again.
      return ['limit','failed','already running','disabled'].includes(card.reason ?? '') ? card : {...card,learned:follow(current(),learnNew(current()))}
    })
  }
  requireThat(folder===undefined)
  if (sub==='on' || sub==='off') return setAuto(sub==='on')
  if (sub==='run') {
    if (process.env.MOONSHOT_MEMORY_AUTO_CHILD && !autoSettings().on) return {ran:false,reason:'disabled'}
    return runAuto(current()).then(result=>follow(current(),result))
  }
  if (sub==='report') return reports().autoReport(values,values.json)
  requireThat(sub==='status')
  return autoStatus(here())
}
