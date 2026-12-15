import { Fault, requireThat } from '../../domain/records.js'
import { localKey } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import { stamp } from '../../store/recall-catalog.js'
import { previewSession, storeSession, type PreviewOverlay } from '../../store/sessions.js'
import { agyCopyReason, agyPath } from './agy-scope.js'
import type { Candidate } from './discover.js'
import { readSource } from './read.js'
import { blockedSources, checkActiveSnapshot,
  type SyncState, type TrackedFile } from './sync-state.js'

type Read=Awaited<ReturnType<typeof readSource>>

export type AgySyncOptions={
  checkApproval?:()=>void
  busyTimeoutMs?:number
  yieldOnBusy?:boolean
  beforeSessionCommit?:()=>void
}

// One batch in memory at a time. Never use the unchanged-file or prefix shortcuts.
export async function reconcileAgy(binding:Binding,saved:SyncState,items:Candidate[],dryRun:boolean,
  dryRunOverlay?:PreviewOverlay,options?:AgySyncOptions) {
  const blocked=blockedSources(binding,saved)
  const groups=new Map<string,Candidate[]>()
  const files:TrackedFile[]=[]
  const stored:string[]=[]
  let bytes=0,reads=0,added=0
  let yielded=false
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
    let groupYielded=false
    if (!reason && first) {
      const guard=()=>{
        if (options?.checkApproval) options.checkApproval()
        else checkActiveSnapshot(binding,saved)
        for (const item of group) {
          let mark:string
          try {mark=stamp(item.path)} catch {throw new Fault('CONCURRENT_WRITE',3)}
          requireThat(mark===item.mark,'CONCURRENT_WRITE',3)
        }
      }
      try {
        const result=dryRun ? previewSession(binding,first.batch,dryRunOverlay)
          : storeSession(binding,first.batch,undefined,guard,{
              busyTimeoutMs:options?.busyTimeoutMs,
              beforeCommit:options?.beforeSessionCommit
            })
        if (result.status==='excluded') reason='EXCLUDED'
        else {
          added+=result.added
          if (result.added && !dryRun) stored.push(sessionKey)
        }
      } catch (error) {
        if (options?.yieldOnBusy && error instanceof Fault && error.code==='BUSY') {
          reason='CONTENTION_YIELD'
          groupYielded=true
        } else {
          if (!(error instanceof Fault) || !['SOURCE_CHANGED','CONCURRENT_WRITE','CONFLICT','EXCLUDED'].includes(error.code)) throw error
          reason=error.code
        }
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
          status:reason==='EXCLUDED'?'excluded':(reason==='CONCURRENT_WRITE' || reason==='CONTENTION_YIELD')?'partial':'held'})
      } else {
        files.push({...base,session_key:sessionKey,status:'synced',
          next:first!.batch.events.length,last_synced_at:new Date().toISOString()})
      }
    }
    if (groupYielded) {
      yielded=true
      break
    }
  }
  return {files,stored,bytes,reads,added,yielded}
}
