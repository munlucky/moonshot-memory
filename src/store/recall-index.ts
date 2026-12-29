import type { DatabaseSync } from 'node:sqlite'
import type { Timing } from '../diagnostics/timing.js'
import { type RecordV1 } from '../domain/records.js'
import type { Binding } from './bindings.js'
import { changedFolders, pathDelta, RecallDrift, saveMarks } from './recall-catalog.js'
import { cachedStmt, readSealState, sealIndex } from './index-seal.js'
import { observeFiles } from './observe-files.js'
import { currentSearchFormat, upgradeRecallIndex, Project, verifyFileMarks, verifyRows, verifySource, verifySourceWithMark, withProject, withReadOnlyProject, type Entry, type IndexHealth, type ReadOnlyProjectResult } from './project.js'
export { withReadOnlyProject, type IndexHealth, type ReadOnlyProjectResult }

export type RecallView = {
  readonly binding: Binding
  readonly db: DatabaseSync
  readonly sealed?: boolean
  readonly sealedDb?: DatabaseSync
  sealedVerified?: boolean
  // Watched files already observed for this request.
  readonly observed?: Map<string,string>
  checkSearch?(): void
  lookup(id: string): Entry|undefined
  review(record: RecordV1): string
}

function requireCoverage(db: DatabaseSync) {
  const row = cachedStmt(db, 'SELECT (SELECT count(*) FROM docs) AS docs, (SELECT count(*) FROM search_docsize) AS searchable').get()!
  if (row.docs!==row.searchable) throw new RecallDrift()
}

export type MarkRow = { id: string, relative_path: string, mark: string, digest: string }
export type BatchView = RecallView & {
  prefetch(ids:string[]):Promise<void>
  verifyMarks?(ids:string[]):Promise<boolean>
  verifyMarkRows?(rows:MarkRow[]):Promise<boolean>
  observe?(paths:Iterable<string>):Promise<void>
}
function view(project: Project): BatchView {
  const db = project.db
  const seal = readSealState(db)
  const sealed = seal.sealed
  const source = cachedStmt(db, 'SELECT id,relative_path,digest,review FROM docs WHERE id=?')
  const consumed = new Map<string,{entry:Entry,review:string}>()
  const observed = new Map<string,string>()
  let searchChecked = false
  const v: BatchView = {
    binding: project.binding,
    db,
    sealed,
    sealedDb: sealed ? db : undefined,
    sealedVerified: false,
    observed,
    observe: paths => observeFiles(project.binding.root,paths,observed),
    checkSearch: () => {
      if (searchChecked) return
      requireCoverage(db)
      searchChecked = true
    },
    async prefetch(ids) {
      const rows = [...new Set(ids)].map(id=>consumed.has(id) ? undefined : source.get(id)).filter(row=>row!==undefined)
      try {
        await verifyRows(project,rows,(row,entry)=>consumed.set(entry.record.id,{entry,review:String(row.review)}), sealed)
      } catch { throw new RecallDrift() }
    },
    async verifyMarkRows(rows) {
      if (!seal.sealed) return false
      if (!rows.length) return true
      try {
        await verifyFileMarks(project, rows, seal.sealedAtNs)
      } catch { throw new RecallDrift() }
      return true
    },
    async verifyMarks(ids) {
      if (!seal.sealed) return false
      const unique = [...new Set(ids)]
      if (!unique.length) return true
      const markRows: Array<{ id: string, relative_path: string, mark: string, digest: string }> = []
      for (let i = 0; i < unique.length; i += 500) {
        const chunk = unique.slice(i, i + 500)
        const ph = chunk.map(() => '?').join(',')
        const rows = db.prepare(`SELECT d.id, d.relative_path, m.mark, d.digest FROM docs d LEFT JOIN file_marks m ON m.id=d.id WHERE d.id IN (${ph})`).all(...chunk) as
          Array<{ id: string, relative_path: string, mark: string | null, digest: string }>
        for (const r of rows) {
          if (r.mark === null) return false
          markRows.push({ id: r.id, relative_path: r.relative_path, mark: r.mark, digest: r.digest })
        }
      }
      try {
        await verifyFileMarks(project, markRows, seal.sealedAtNs)
      } catch { throw new RecallDrift() }
      return true
    },
    lookup(id) {
      if (consumed.has(id)) return consumed.get(id)!.entry
      const row = source.get(id)
      if (!row) return undefined
      const path = String(row.relative_path)
      try {
        const entry = verifySource(project.root,project.binding.project_id,path,String(row.digest),project.checkedDirs,sealed)
        if (entry.record.id!==id) throw new RecallDrift()
        consumed.set(id,{entry,review:String(row.review)})
        return entry
      } catch { throw new RecallDrift() }
    },
    review(record) { return consumed.get(record.id)!.review }
  }
  return v
}

const mmapReady = new WeakSet<DatabaseSync>()

function openIndex(binding:Binding,trace?:Timing) {
  let reader: Project|undefined
  try {
    const open = () => new Project(binding,true)
    const opened = reader = trace ? trace.measure('open',open) : open()
    const probe = () => {
      // Map at most 32 MiB of the read-only index for the duration of this request.
      if (mmapReady.has(opened.db)) {
        opened.db.exec('PRAGMA busy_timeout=2000; BEGIN')
      } else {
        opened.db.exec('PRAGMA busy_timeout=2000; PRAGMA mmap_size=33554432; BEGIN')
        mmapReady.add(opened.db)
      }
      if (cachedStmt(opened.db,'PRAGMA user_version').get()?.user_version!==1) throw new RecallDrift()
      return !currentSearchFormat(opened.db) || changedFolders(opened.db,opened.root,opened.initialMarks).length>0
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
    const reads = added.map(path=>verifySourceWithMark(project.root,binding.project_id,path))
    const keepSealed = project.applyRecallDelta(removed,reads)
    saveMarks(project.db,marks)
    if (keepSealed) sealIndex(project.db)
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
