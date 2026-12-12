import type { DatabaseSync } from 'node:sqlite'
import type { Timing } from '../diagnostics/timing.js'
import { type RecordV1 } from '../domain/records.js'
import type { Binding } from './bindings.js'
import { inventory, readCatalogue, RecallDrift, updateCatalogue } from './recall-catalog.js'
import { Project, verifySource, withProject, type Entry } from './project.js'

export type RecallView = {
  readonly binding: Binding
  readonly db: DatabaseSync
  lookup(id: string): Entry|undefined
  review(record: RecordV1): string
}

function requireCoverage(db: DatabaseSync, count: number) {
  const result = db.prepare('SELECT (SELECT COUNT(*) FROM docs) AS docs, (SELECT COUNT(*) FROM docs JOIN search ON docs.rid=search.rowid) AS searchable').get()
  if (result?.docs!==count || result.searchable!==count) throw new RecallDrift()
}

function changes(files: Map<string,string>, cached: Map<string,string>) {
  const removed = [...cached.keys()].filter(path=>!files.has(path))
  const changed = new Map([...files].filter(([path,mark])=>cached.get(path)!==mark))
  return {removed,changed}
}

function view(project: Project, files: Map<string,string>): RecallView {
  const db = project.db
  const source = db.prepare('SELECT relative_path,digest,review FROM docs WHERE id=?')
  const consumed = new Map<string,{entry:Entry,review:string}>()
  return {
    binding: project.binding,
    db,
    lookup(id) {
      if (consumed.has(id)) return consumed.get(id)!.entry
      const row = source.get(id)
      if (!row) return undefined
      const path = String(row.relative_path)
      const mark = files.get(path)
      if (!mark) throw new RecallDrift()
      try {
        const entry = verifySource(project.root,project.binding.project_id,path,mark,String(row.digest))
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
  let files: Map<string,string>
  let dirty = false
  try {
    try {
      const open = () => new Project(binding,true)
      reader = trace ? trace.measure('open',open) : open()
      const opened = reader
      const probe = () => {
        opened.db.exec('PRAGMA busy_timeout=2000; BEGIN')
        if (opened.db.prepare('PRAGMA user_version').get()?.user_version!==1) throw new RecallDrift()
        const cached = readCatalogue(opened.db)
        requireCoverage(opened.db,cached.size)
        const actual = inventory(opened.root)
        const delta = changes(actual,cached)
        dirty = delta.changed.size+delta.removed.length>0
        return actual
      }
      files = trace ? trace.measure('reconcile',probe) : probe()
    } catch {
      return {mode:'strict'} as const
    }
    if (dirty) return {mode:'dirty'} as const
    try {
      const execute = () => action(view(reader!,files))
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
    const cached = readCatalogue(project.db)
    const actual = inventory(project.root)
    const delta = changes(actual,cached)
    if (delta.changed.size+delta.removed.length>128) throw new RecallDrift()
    const known = project.db.prepare('SELECT digest FROM docs WHERE relative_path=?')
    const reads = [...delta.changed].map(([path,mark])=>({
      path, entry:verifySource(project.root,binding.project_id,path,mark,known.get(path)?.digest as string|undefined)
    }))
    project.applyRecallDelta(delta.removed,reads)
    requireCoverage(project.db,actual.size)
    updateCatalogue(project.db,delta.removed,delta.changed)
    return actual
  }
  try {
    let files: Map<string,string>
    try { files = trace ? trace.measure('reconcile',run) : run() }
    catch { return {mode:'strict'} as const }
    try {
      const execute = () => action(view(writer!,files))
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

export function withRecall<T>(binding: Binding, action: (p: RecallView)=>T, trace?: Timing): T {
  if (process.env.MOONSHOT_MEMORY_STRICT_RECALL==='1') return withProject(binding,action,false,trace)
  const first = indexed(binding,action,trace)
  if (first.mode==='cache') return first.result
  if (first.mode==='dirty') {
    const next = reconcileDelta(binding,action,trace)
    if (next.mode==='cache') return next.result
  }
  return withProject(binding,action,false,trace,true)
}
