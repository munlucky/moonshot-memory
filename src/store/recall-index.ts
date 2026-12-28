import type { DatabaseSync } from 'node:sqlite'
import type { Timing } from '../diagnostics/timing.js'
import { type RecordV1 } from '../domain/records.js'
import type { Binding } from './bindings.js'
import { changedFolders, pathDelta, RecallDrift, saveMarks } from './recall-catalog.js'
import { currentSearchFormat, upgradeRecallIndex, Project, verifyRows, verifySource, withProject, withReadOnlyProject, type Entry, type IndexHealth, type ReadOnlyProjectResult } from './project.js'
export { withReadOnlyProject, type IndexHealth, type ReadOnlyProjectResult }

export type RecallView = {
  readonly binding: Binding
  readonly db: DatabaseSync
  checkSearch?(): void
  lookup(id: string): Entry|undefined
  review(record: RecordV1): string
}

function requireCoverage(db: DatabaseSync) {
  const row = db.prepare('SELECT (SELECT count(*) FROM docs) AS docs, (SELECT count(*) FROM search_docsize) AS searchable').get()!
  if (row.docs!==row.searchable) throw new RecallDrift()
}

type BatchView = RecallView & {prefetch(ids:string[]):Promise<void>}
function view(project: Project): BatchView {
  const db = project.db
  const source = db.prepare('SELECT id,relative_path,digest,review FROM docs WHERE id=?')
  const consumed = new Map<string,{entry:Entry,review:string}>()
  return {
    binding: project.binding,
    db,
    checkSearch: () => requireCoverage(db),
    async prefetch(ids) {
      const rows = [...new Set(ids)].map(id=>consumed.has(id) ? undefined : source.get(id)).filter(row=>row!==undefined)
      try {
        await verifyRows(project,rows,(row,entry)=>consumed.set(entry.record.id,{entry,review:String(row.review)}))
      } catch { throw new RecallDrift() }
    },
    lookup(id) {
      if (consumed.has(id)) return consumed.get(id)!.entry
      const row = source.get(id)
      if (!row) return undefined
      const path = String(row.relative_path)
      try {
        const entry = verifySource(project.root,project.binding.project_id,path,String(row.digest))
        if (entry.record.id!==id) throw new RecallDrift()
        consumed.set(id,{entry,review:String(row.review)})
        return entry
      } catch { throw new RecallDrift() }
    },
    review(record) { return consumed.get(record.id)!.review }
  }
}

function openIndex(binding:Binding,trace?:Timing) {
  let reader: Project|undefined
  try {
    const open = () => new Project(binding,true)
    const opened = reader = trace ? trace.measure('open',open) : open()
    const probe = () => {
      // Map at most 32 MiB of the read-only index for the duration of this request.
      opened.db.exec('PRAGMA busy_timeout=2000; PRAGMA mmap_size=33554432; BEGIN')
      if (opened.db.prepare('PRAGMA user_version').get()?.user_version!==1) throw new RecallDrift()
      return !currentSearchFormat(opened.db) || changedFolders(opened.db,opened.root).length>0
    }
    if (trace ? trace.measure('reconcile',probe) : probe()) return 'dirty'
    reader = undefined
    return opened
  } catch { return 'strict' }
  finally { reader?.close() }
}

// Ordinary, bounded changes update only affected derived rows. A full reconcile
// still owns repair, large batches, corruption and ambiguous replacements.
function reconcileDelta<T>(binding: Binding, action: (p: RecallView)=>T, trace?: Timing) {
  let writer: Project|undefined
  const run = () => {
    const project = writer = new Project(binding)
    project.beginWrite()
    const {added,removed,marks} = pathDelta(project.db,project.root)
    if (!currentSearchFormat(project.db)) {
      requireCoverage(project.db)
      upgradeRecallIndex(project.db)
    }
    const reads = added.map(path=>verifySource(project.root,binding.project_id,path))
    project.applyRecallDelta(removed,reads)
    saveMarks(project.db,marks)
  }
  try {
    try {
      if (trace) trace.measure('reconcile',run)
      else run()
    } catch { return {mode:'strict'} as const }
    try {
      const execute = () => action(view(writer!))
      const result = trace ? trace.measure('service',execute) : execute()
      const commit = () => writer!.db.exec('COMMIT')
      if (trace) trace.measure('commit',commit)
      else commit()
      return {mode:'cache',result} as const
    } catch(e) {
      if(e instanceof RecallDrift) return {mode:'strict'} as const
      throw e
    }
  } finally { writer?.close() }
}

function recover<T>(mode:'dirty'|'strict', binding:Binding, action:(p:RecallView)=>T, trace?:Timing):T {
  if (mode==='dirty') {
    const next = reconcileDelta(binding,action,trace)
    if (next.mode==='cache') return next.result
  }
  return withProject(binding,action,'verify',trace)
}

export function withQuery<T>(binding: Binding, action: (p: RecallView)=>T, trace?: Timing): T {
  if (process.env.MOONSHOT_MEMORY_STRICT_RECALL==='1') return withProject(binding,action,'verify',trace)
  const reader = openIndex(binding,trace)
  if (typeof reader==='string') return recover(reader,binding,action,trace)
  try {
    const execute = () => action(view(reader))
    return trace ? trace.measure('service',execute) : execute()
  } catch (e) {
    if (!(e instanceof RecallDrift)) throw e
  } finally { reader.close() }
  return withProject(binding,action,'verify',trace)
}

export async function withBatchQuery<T>(binding:Binding, prepare:(p:BatchView)=>Promise<void>, action:(p:RecallView)=>T, trace?:Timing):Promise<T> {
  if (process.env.MOONSHOT_MEMORY_STRICT_RECALL==='1') return withProject(binding,action,'verify',trace)
  const reader = openIndex(binding,trace)
  if (typeof reader==='string') return recover(reader,binding,action,trace)
  try {
    const execute = async () => {
      const p = view(reader)
      await prepare(p)
      return action(p)
    }
    return await (trace ? trace.measureAsync('service',execute) : execute())
  } catch (e) {
    if (!(e instanceof RecallDrift)) throw e
  } finally { reader.close() }
  return withProject(binding,action,'verify',trace)
}
