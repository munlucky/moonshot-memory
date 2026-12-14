import { isAbsolute, resolve } from 'node:path'
import { Fault, inputDigest, requireThat } from '../../domain/records.js'
import { localKey } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import { stamp } from '../../store/recall-catalog.js'
import { importSession, storeSession } from '../../store/sessions.js'
import { agyCopyReason, agyPath, agyTarget } from './agy-scope.js'
import type { Candidate } from './discover.js'
import { readSource } from './read.js'
import { activeSync, blockedSources, checkActiveSnapshot, saveSyncState,
  type SyncState, type TrackedFile } from './sync-state.js'

type Read=Awaited<ReturnType<typeof readSource>>
const incomplete=new Set(['AGY_FINAL_UNVERIFIED','AGY_INCOMPLETE_TURN','CONCURRENT_WRITE'])

// One batch in memory at a time. Never use the unchanged-file or prefix shortcuts.
export async function reconcileAgy(binding:Binding,saved:SyncState,items:Candidate[],dryRun:boolean) {
  const blocked=blockedSources(binding,saved)
  const groups=new Map<string,Candidate[]>()
  const files:TrackedFile[]=[]
  const stored:string[]=[]
  let bytes=0,reads=0,added=0
  for (const item of items) {
    const id=agyPath(item.source,item.path)?.id
    const group=id?localKey(binding.project_id,'agy',id):item.file_key
    const copies=groups.get(group)??[]
    copies.push(item)
    groups.set(group,copies)
  }
  for (const [sessionKey,group] of groups) {
    let first:Read|undefined
    const copies:{digest?:string,reason?:string}[]=[]
    for (const item of group) {
      const reason=blocked[item.source]??item.reason
      if (reason || !item.agy) {
        copies.push({reason:reason??'UNSUPPORTED_SOURCE'})
        continue
      }
      try {
        let started=false
        const data=await readSource(binding,'agy',item.path,undefined,item.agy,n=>{
          if (!started) reads++
          started=true
          bytes+=n
        })
        requireThat(data.mark===item.mark && data.session_key===sessionKey,'SOURCE_CHANGED')
        copies.push({digest:data.sourceDigest})
        first??=data
      } catch (error) {
        if (!(error instanceof Fault) || error.exit!==2) throw error
        copies.push({reason:error.code==='SOURCE_CHANGED'?'CONCURRENT_WRITE':error.code})
      }
    }
    let reason=agyCopyReason(copies)
    if (!reason && first) {
      const guard=()=>{
        checkActiveSnapshot(binding,saved)
        for (const item of group) {
          let mark:string
          try {mark=stamp(item.path)} catch {throw new Fault('CONCURRENT_WRITE',3)}
          requireThat(mark===item.mark,'CONCURRENT_WRITE',3)
        }
      }
      try {
        const result=dryRun ? importSession(binding,first.batch,first.sourceDigest)
          : storeSession(binding,first.batch,undefined,guard)
        if ('status' in result && result.status==='excluded') reason='EXCLUDED'
        else {
          added+=result.added
          if (result.added && !dryRun) stored.push(sessionKey)
        }
      } catch (error) {
        if (!(error instanceof Fault) || !['SOURCE_CHANGED','CONCURRENT_WRITE','CONFLICT','EXCLUDED'].includes(error.code)) throw error
        reason=error.code
      }
    }
    for (const item of group) {
      const {file_key,source,mark}=item
      const base={file_key,source,mark,host:'agy' as const}
      if (blocked[source]) {
        files.push({...base,status:'blocked',reason:blocked[source]})
      } else if (reason) {
        // A rejected copy cannot advance the last confirmed session position.
        files.push({...saved.files[file_key],...base,session_key:sessionKey,reason,
          status:reason==='EXCLUDED'?'excluded':incomplete.has(reason)?'partial':'held'})
      } else {
        files.push({...base,session_key:sessionKey,status:'synced',
          next:first!.batch.events.length,last_synced_at:new Date().toISOString()})
      }
    }
  }
  return {files,stored,bytes,reads,added}
}

// Targeted synchronization shares the active approval and the same write guard.
// Do not discover siblings, touch other file states, or run global boundaries.
export async function syncAgyFile(binding:Binding,path:string,workspacePaths:string[],rootConversationId?:string) {
  const saved=activeSync(binding)
  requireThat(isAbsolute(path),'UNSUPPORTED_SOURCE')
  path=resolve(path)
  const matches=saved.entries.filter(e=>e.conversations && agyTarget(e,path))
  requireThat(matches.length===1,'UNSUPPORTED_SOURCE')
  const entry=matches[0]!
  const source=entry.source
  const blocked=blockedSources(binding,saved)[source]
  if (blocked) throw new Fault(blocked,3)
  const file_key=inputDigest('batch file',[source,path])
  const result=await reconcileAgy(binding,saved,[{
    path,source,host:'agy',file_key,bytes:0,mark:stamp(path),
    agy:{entry,workspacePaths,rootConversationId}
  }],false)
  const file=result.files[0]!
  const files={...saved.files,[file_key]:file}
  const now=new Date().toISOString()
  const related=Object.values(files).filter(f=>f.source===source)
  const count=(status:TrackedFile['status'])=>
    new Set(related.filter(f=>f.status===status).map(f=>f.session_key)).size
  const stats={...saved.sources[source]!,files:related.length,synced_sessions:count('synced'),
    partial_sessions:count('partial'),held_files:related.filter(f=>f.status==='held').length,
    ...(file.status==='synced'?{last_success_at:now}:{last_error:file.reason})}
  saveSyncState(binding,{...saved,files,updated_at:now,sources:{...saved.sources,[source]:stats}},saved,true)
  return {status:file.status,reason:file.reason,added_events:result.added}
}
