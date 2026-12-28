import type { DatabaseSync } from 'node:sqlite'
import type { Timing } from '../diagnostics/timing.js'
import { type RecordV1 } from '../domain/records.js'
import type { Binding } from './bindings.js'
import { changedFolders, pathDelta, RecallDrift, saveMarks } from './recall-catalog.js'
import { currentSearchFormat, upgradeRecallIndex, Project, verifySource, withProject, withReadOnlyProject, type Entry, type IndexHealth, type ReadOnlyProjectResult } from './project.js'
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

function view(project: Project): RecallView {
  const db = project.db
  const source = db.prepare('SELECT relative_path,digest,review FROM docs WHERE id=?')
  const consumed = new Map<string,{entry:Entry,review:string}>()
  return {
    binding: project.binding,
    db,
    checkSearch: () => requireCoverage(db),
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

function indexed<T>(binding: Binding, action: (p: RecallView)=>T, trace?: Timing) {
  let reader: Project|undefined
  let dirty: boolean
  try {
    try {
      const open = () => new Project(binding,true)
      reader = trace ? trace.measure('open',open) : open()
      const opened = reader
      const probe = () => {
        opened.db.exec('PRAGMA busy_timeout=2000; BEGIN')
        if (opened.db.prepare('PRAGMA user_version').get()?.user_version!==1) throw new RecallDrift()
        return !currentSearchFormat(opened.db) || changedFolders(opened.db,opened.root).length>0
      }
      dirty = trace ? trace.measure('reconcile',probe) : probe()
    } catch {
      return {mode:'strict'} as const
    }
    if (dirty) return {mode:'dirty'} as const
    try {
      const execute = () => action(view(reader!))
      const result = trace ? trace.measure('service',execute) : execute()
      return {mode:'cache',result} as const
    } catch (e) {
      if (e instanceof RecallDrift) return {mode:'strict'} as const
      throw e
    }
  } finally { reader?.db.close() }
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
  } finally { writer?.db.close() }
}

export function withQuery<T>(binding: Binding, action: (p: RecallView)=>T, trace?: Timing): T {
  if (process.env.MOONSHOT_MEMORY_STRICT_RECALL==='1') return withProject(binding,action,'verify',trace)
  const first = indexed(binding,action,trace)
  if (first.mode==='cache') return first.result
  if (first.mode==='dirty') {
    const next = reconcileDelta(binding,action,trace)
    if (next.mode==='cache') return next.result
  }
  return withProject(binding,action,'verify',trace)
}
