import { connectRemote, remoteStatus, syncRemote } from '../adapters/git/auto-remote.js'
import { requireThat } from '../domain/records.js'
import { refreshed } from '../retrieval/standing-rules.js'
import { registeredBindings } from '../store/bindings.js'
import { changeRemote, remoteConfig } from '../store/remote-config.js'

// New rules also belong in a rule file that the user exported.
function follow<T extends object>(result:T) {
  const changed = 'projects' in result && Array.isArray(result.projects) ? result.projects.filter(p=>p.received || p.deleted).map(p=>p.project_id) : []
  for (const b of registeredBindings()) if (changed.includes(b.project_id)) {
    try { refreshed(b) } catch { /* the folder is gone, or its file was edited */ }
  }
  return result
}

export function remoteCommand([sub,url,...extra]:string[], values:{'dry-run'?:boolean,quiet?:boolean}) {
  requireThat(!extra.length && (sub==='connect') === (url!==undefined) && (sub==='connect' || !values['dry-run']) && (sub==='sync' || !values.quiet))
  if (sub==='connect') return follow(connectRemote(url!,!!values['dry-run']))
  if (sub==='sync') return follow(syncRemote())
  if (sub==='off') {
    requireThat(remoteConfig(),'INVALID_REFERENCE')
    changeRemote(c=>({...c!,on:false}))
    return remoteStatus()
  }
  requireThat(sub==='status')
  return remoteStatus()
}

// After a card was made or something was learned, in the same background process.
export function syncQuietly() {
  try { if (remoteConfig()?.on) follow(syncRemote()) } catch { /* remote status tells */ }
}
