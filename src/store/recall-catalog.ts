import { lstatSync, readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export const folders = {evidence:'evidence',handoff:'handoffs',closure:'closures',note:'notes',wiki:'wiki',relay_snapshot:'relay'} as const
export const extension = (folder: string) => folder === 'wiki' ? '.md' : '.json'

type StatIdentity = {size:bigint,mtimeNs:bigint,ctimeNs:bigint,dev:bigint,ino:bigint}
export const fingerprint = (s: StatIdentity) => `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.dev}:${s.ino}`
export class RecallDrift extends Error {}

export function stamp(path: string) {
  const s = lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (!s?.isFile()) throw new RecallDrift()
  return fingerprint(s)
}

// Directory identity detects publications and removals without visiting every file.
export function directoryMark(root: string, folder: string) {
  const stat = lstatSync(join(root,folder),{bigint:true})
  if (!stat.isDirectory()) throw new RecallDrift()
  return fingerprint(stat)
}

export function directoryMarks(root: string) {
  return new Map<string,string>(Object.values(folders).map(folder=>[folder,directoryMark(root,folder)]))
}

export function changedFolders(db: DatabaseSync, root: string, marks?: Map<string,string>) {
  const saved = new Map(db.prepare('SELECT folder,mark FROM source_dirs').all().map(r=>[r.folder,r.mark]))
  const changed: string[] = []
  for (const [folder,mark] of marks ?? directoryMarks(root)) {
    if (!saved.has(folder)) throw new RecallDrift()
    if (saved.get(folder)!==mark) changed.push(folder)
  }
  return changed
}

export function saveMarks(db: DatabaseSync, marks: Map<string,string>) {
  db.exec('CREATE TABLE IF NOT EXISTS source_dirs(folder TEXT PRIMARY KEY,mark TEXT NOT NULL) STRICT, WITHOUT ROWID')
  db.exec('CREATE INDEX IF NOT EXISTS by_kind_run ON docs(kind,run_id,recorded_at)')
  const up = db.prepare('INSERT INTO source_dirs VALUES (?,?) ON CONFLICT(folder) DO UPDATE SET mark=excluded.mark WHERE mark<>excluded.mark')
  for (const [folder,mark] of marks) up.run(folder,mark)
}

export function updateDirtyMarks(db: DatabaseSync, marks: Map<string,string>, dirty: Iterable<string>) {
  const up = db.prepare('UPDATE source_dirs SET mark=? WHERE folder=? AND mark<>?')
  for (const folder of dirty) {
    const mark = marks.get(folder)
    if (mark !== undefined) up.run(mark, folder, mark)
  }
}

export function pathDelta(db: DatabaseSync, root: string) {
  const added: string[] = []
  const removed: string[] = []
  const marks = new Map<string,string>()
  const paths = db.prepare('SELECT relative_path FROM docs WHERE relative_path GLOB ?')
  for (const folder of changedFolders(db,root)) {
    const mark = directoryMark(root,folder)
    const known = new Set(paths.all(folder+'/*').map(row=>String(row.relative_path)))
    for (const file of readdirSync(join(root,folder),{withFileTypes:true})) {
      if (!file.name.endsWith(extension(folder))) continue
      if (!file.isFile()) throw new RecallDrift()
      const path = posix.join(folder,file.name)
      if (!known.delete(path)) added.push(path)
    }
    for (const path of known) removed.push(path)
    if (added.length+removed.length>128 || directoryMark(root,folder)!==mark) throw new RecallDrift()
    marks.set(folder,mark)
  }
  return {added,removed,marks}
}
