import { lstatSync, readdirSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export const folders = {evidence:'evidence',handoff:'handoffs',closure:'closures',note:'notes',wiki:'wiki',relay_snapshot:'relay'} as const
export const extension = (folder: string) => folder === 'wiki' ? '.md' : '.json'

type StatIdentity = {size:bigint,mtimeNs:bigint,ctimeNs:bigint,dev:bigint,ino:bigint}
export const fingerprint = (s: StatIdentity) => [s.size,s.mtimeNs,s.ctimeNs,s.dev,s.ino].join(':')
export class RecallDrift extends Error {}

export function stamp(path: string) {
  const s = lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (!s?.isFile()) throw new RecallDrift()
  return fingerprint(s)
}

export function inventory(root: string) {
  const files = new Map<string,string>()
  for (const folder of Object.values(folders)) {
    const dir = join(root,folder)
    if (!lstatSync(dir).isDirectory()) throw new RecallDrift()
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      if (!entry.name.endsWith(extension(folder))) continue
      if (!entry.isFile()) throw new RecallDrift()
      files.set(posix.join(folder,entry.name),stamp(join(dir,entry.name)))
    }
  }
  return files
}

const table = 'recall_files_v1'

export function readCatalogue(db: DatabaseSync) {
  if (!db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name=?").get(table)) throw new RecallDrift()
  return new Map(db.prepare('SELECT path,stamp FROM '+table).all().map(x=>[String(x.path),String(x.stamp)]))
}

export function replaceCatalogue(db: DatabaseSync, files: Map<string,string>|null) {
  if (!files) {
    db.exec('DROP TABLE IF EXISTS '+table)
    return
  }
  db.exec('CREATE TABLE IF NOT EXISTS '+table+' (path TEXT PRIMARY KEY, stamp TEXT NOT NULL) STRICT, WITHOUT ROWID')
  db.exec('DELETE FROM '+table)
  updateCatalogue(db,[],files)
}

export function updateCatalogue(db: DatabaseSync, removed: string[], changed: Map<string,string>) {
  const del = db.prepare('DELETE FROM '+table+' WHERE path=?')
  const up = db.prepare('INSERT INTO '+table+'(path,stamp) VALUES (?,?) ON CONFLICT(path) DO UPDATE SET stamp=excluded.stamp')
  for (const path of removed) del.run(path)
  for (const [path,mark] of changed) up.run(path,mark)
}
