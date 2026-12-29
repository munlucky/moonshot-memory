process.env.UV_THREADPOOL_SIZE ??= '32'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { join, posix, sep } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, readSync, lstatSync, unlinkSync, openSync, closeSync, fstatSync, constants } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { type Context, sessionKey, Fault, hash, inputDigest, parseRecordByFolder, requireThat, schema, type RecordV1 } from '../domain/records.js'
import { home, type Binding } from './bindings.js'
import { replaceFile, stage } from './files.js'
import { keepDeletion } from './remote-config.js'
import { folders, extension, stamp, fingerprint, directoryMark, directoryMarks, saveMarks, updateDirtyMarks, changedFolders, RecallDrift } from './recall-catalog.js'
import { adjustEvidenceLayerTokens, adjustLayerStatsForSave, beginBulkDerivedRebuild, cachedStmt, deleteDerivedRecord, derivedStatements, docsizeTokens, finishBulkDerivedRebuild, indexDerivedRecord, isIndexSealed, readSealState, rebuildLayerStats, refreshSealFast, refreshWikiProposalStates, sealIndex, unsealIndex, type DerivedStatements } from './index-seal.js'
import { loadRejectedIds } from './rejected.js'

const ddl = readFileSync(new URL('../../docs/sot/index.sql', import.meta.url), 'utf8')
export const sessionDDL = ddl.split('PRAGMA user_version=1;')[1]!

// Check summaries keep the observed status in English ("build failed"). The search
// body also carries Korean status words so Korean queries find checks. Stored records
// and tool outputs are unchanged. Bump SEARCH_FORMAT when derived search words change.
const SEARCH_FORMAT = 3
// Exactly one token per status keeps check lengths equal, so ranking for other queries is unchanged.
const statusWords: Record<string,string> = {passed:'통과', failed:'실패', timed_out:'시간초과', unsettled:'미확정'}
export function searchBody(r: RecordV1, terms: string[]) {
  const words = [r.summary, ...terms]
  if (r.kind === 'evidence' && statusWords[r.observed]) words.push(statusWords[r.observed]!)
  return words.join(' ').normalize()
}
function searchFormat(db: DatabaseSync) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search_format'").get()
  return table && db.prepare('SELECT version FROM search_format').get()?.version
}
export function currentSearchFormat(db: DatabaseSync) {
  return searchFormat(db) === SEARCH_FORMAT
}
function ensureCheckHistory(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('docs') WHERE name='check_label_hash'").get())
    db.exec('ALTER TABLE docs ADD COLUMN check_label_hash TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS check_history ON docs(task_id,check_label_hash,recorded_at DESC) WHERE check_label_hash IS NOT NULL')
}

// Format 2 already stores the normalized label in the FTS title. Reuse it only
// inside the delta transaction. Every returned record still passes verifySource.
export function upgradeRecallIndex(db: DatabaseSync) {
  const version = searchFormat(db)
  if (version === SEARCH_FORMAT) return
  if (version !== 2 || SEARCH_FORMAT !== 3) throw new RecallDrift()
  if (db.prepare('SELECT 1 FROM docs d LEFT JOIN search s ON s.rowid=d.rid WHERE s.rowid IS NULL LIMIT 1').get())
    throw new RecallDrift()
  ensureCheckHistory(db)
  db.function('check_label_digest',{directOnly:true,deterministic:true},title=>{
    if (typeof title!=='string' || !title.length) throw new RecallDrift()
    return hash(title.normalize())
  })
  db.exec(`UPDATE docs SET check_label_hash=(SELECT check_label_digest(title) FROM search WHERE rowid=docs.rid)
    WHERE kind='evidence' AND run_id IS NULL`)
  saveSearchFormat(db)
}
function saveSearchFormat(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS search_format(version INTEGER NOT NULL) STRICT;
    DELETE FROM search_format; INSERT INTO search_format VALUES (${SEARCH_FORMAT})`)
}
const pathOf = (r: RecordV1) => posix.join(folders[r.kind], r.id + extension(folders[r.kind]))

// A JSON flow mapping is a data-only subset of YAML 1.2.
export function encode(r: RecordV1) {
  if (r.kind !== 'wiki') return JSON.stringify(r) + '\n'
  const {body, ...metadata} = r
  return '---\n' + JSON.stringify(metadata) + '\n---\n' + body + '\n'
}
const utf8 = new TextDecoder('utf8', {fatal: true})
const folderSet = new Set<string>(Object.values(folders))
const openExtra = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const openReadFlags = constants.O_RDONLY | openExtra

export function decode(folder: string, data: string) {
  if (folder !== 'wiki') return parseRecordByFolder(folder, JSON.parse(data))
  const parts = /^---\n([^\n]+)\n---\n([\s\S]+)\n$/.exec(data)
  requireThat(parts)
  return parseRecordByFolder(folder, {...JSON.parse(parts[1]!),body:parts[2]})
}
export type Entry = {record: RecordV1, digest: string}

// SQL rows are derived data. Only a canonical record path and a regular file may
// be hydrated; the same open file supplies both the checksum and decoded body.
function parseCanonicalPath(root: string, relativePath: string, checkedDirs?: Set<string>) {
  const [folder,file,...rest] = relativePath.split('/')
  if (!folder || !file || rest.length || !folderSet.has(folder) ||
      !/^[0-9a-f-]{36}\.(json|md)$/.test(file) || !file.endsWith(extension(folder))) throw new RecallDrift()
  const dir = join(root,folder)
  if (!checkedDirs?.has(folder)) {
    if (!lstatSync(dir).isDirectory()) throw new RecallDrift()
    checkedDirs?.add(folder)
  }
  return {path: join(dir,file), folder, flags: openReadFlags}
}

function sourceFile(root: string, relativePath: string, checkedDirs?: Set<string>) {
  const {path,folder,flags} = parseCanonicalPath(root, relativePath, checkedDirs)
  const st = lstatSync(path, {bigint: true, throwIfNoEntry: false})
  if (!st?.isFile()) throw new RecallDrift()
  const mark = fingerprint(st)
  return {path,folder,mark,size:st.size,flags}
}

export function verifySource(root: string, projectId: string, relativePath: string, expected?: string, checkedDirs?: Set<string>, trusted = false): Entry {
  const file = sourceFile(root, relativePath, checkedDirs)
  return verifyOpen(file,openSync(file.path,file.flags),projectId,relativePath,expected,trusted)
}

export function verifySourceWithMark(root: string, projectId: string, relativePath: string, expected?: string, checkedDirs?: Set<string>, trusted = false): { entry: Entry, mark: string } {
  const file = sourceFile(root, relativePath, checkedDirs)
  const entry = verifyOpen(file,openSync(file.path,file.flags),projectId,relativePath,expected,trusted)
  return { entry, mark: file.mark }
}

export function decodeTrusted(folder: string, data: string): RecordV1 {
  if (folder !== 'wiki') return JSON.parse(data) as RecordV1
  const parts = /^---\n([^\n]+)\n---\n([\s\S]+)\n$/.exec(data)
  requireThat(parts)
  return {...JSON.parse(parts[1]!), body: parts[2]} as RecordV1
}

function readFdExact(fd: number, expectedSize: bigint): Buffer {
  const size = Number(expectedSize)
  if (size === 0) return Buffer.alloc(0)
  if (size <= 16_777_216) {
    const buf = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, offset)
      if (n === 0) throw new RecallDrift()
      offset += n
    }
    return buf
  }
  return readFileSync(fd)
}

async function readHandleExact(fh: fsp.FileHandle, expectedSize: bigint): Promise<Buffer> {
  const size = Number(expectedSize)
  if (size === 0) return Buffer.alloc(0)
  if (size <= 16_777_216) {
    const buf = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await fh.read(buf, offset, size - offset, offset)
      if (bytesRead === 0) throw new RecallDrift()
      offset += bytesRead
    }
    return buf
  }
  return await fh.readFile()
}

function verifyBytes(folder: string, bytes: Buffer, projectId: string, relativePath: string, expected?: string, trusted = false): Entry {
  const digest = hash(bytes)
  if (expected!==undefined && digest!==expected) throw new RecallDrift()
  const text = utf8.decode(bytes)
  const record = trusted && expected !== undefined ? decodeTrusted(folder, text) : decode(folder, text)
  if (pathOf(record)!==relativePath || record.project_id!==projectId) throw new RecallDrift()
  return {record,digest}
}

function verifyOpen({folder,mark}:ReturnType<typeof sourceFile>, fd:number, projectId:string, relativePath:string, expected?:string, trusted = false):Entry {
  try {
    const bytes = readFileSync(fd)
    // The opened file is the one that was looked at, and it did not change while it was read.
    const now = fstatSync(fd,{bigint:true})
    if (!now.isFile() || fingerprint(now)!==mark) throw new RecallDrift()
    return verifyBytes(folder, bytes, projectId, relativePath, expected, trusted)
  } finally { closeSync(fd) }
}

export function isSqliteBusy(error: unknown): boolean {
  const code = (error as { errcode?: number } | null | undefined)?.errcode
  return typeof code === 'number' && (code === 5 || (code & 0xff) === 5)
}

// Every record a write names is read from its own file and checked. The others stay unread
// until something walks all of them, and that walk is the full scan.
type Source<T> = {find(id: string): T | undefined, all(): void}
class Entries extends Map<string, Entry> {
  source?: Source<Entry>
  override get(id: string) {
    const known = super.get(id)
    if (known || !this.source) return known
    const found = this.source.find(id)
    if (found && this.source) super.set(id, found)
    return found
  }
  override has(id: string) { return !!this.get(id) }
  override get size() { this.source?.all(); return super.size }
  override keys() { this.source?.all(); return super.keys() }
  override values() { this.source?.all(); return super.values() }
  override entries() { this.source?.all(); return super.entries() }
  override [Symbol.iterator]() { return this.entries() }
  override forEach(...args: Parameters<Map<string, Entry>['forEach']>) { this.source?.all(); super.forEach(...args) }
}
class Superseded extends Set<string> {
  source?: Source<true>
  override has(id: string) { return super.has(id) || !!this.source?.find(id) }
  override get size() { this.source?.all(); return super.size }
  override keys() { this.source?.all(); return super.keys() }
  override values() { this.source?.all(); return super.values() }
  override entries() { this.source?.all(); return super.entries() }
  override [Symbol.iterator]() { return this.values() }
  override forEach(...args: Parameters<Set<string>['forEach']>) { this.source?.all(); super.forEach(...args) }
}

// 'verify' reads every file before the action runs. A search needs that once the index and a file disagree.
type Rescan = boolean | 'verify'

// Opening and closing the index costs more than most requests. A server keeps one connection of each kind for a burst
// of calls and lets go of it when the calls stop, so that the file is not held by an idle session.
const IDLE_MS = 30_000
const idle = new Map<string,{db:DatabaseSync, file:string}>()
const walReady = new WeakSet<DatabaseSync>()
let keeping = false, timer: NodeJS.Timeout|undefined
export const identityOf = (path: string) => {
  const s = lstatSync(path,{bigint:true,throwIfNoEntry:false})
  return s?.isFile() ? s.dev+':'+s.ino : ''
}
export function keepConnections(on = true) { keeping = on }
export function closeConnections() {
  for (const {db} of idle.values()) db.close()
  idle.clear()
}

function sortedFiles(dir: string) {
  return readdirSync(dir, {withFileTypes: true}).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

export class Project {
  readonly root: string
  readonly db: DatabaseSync
  readonly entries = new Entries()
  readonly superseded = new Superseded()
  readonly initialMarks = new Map<string, string>()
  readonly checkedDirs = new Set<string>()
  private readonly problems: string[] = []
  private readonly dirtyFolders = new Set<string>()
  private sealPending = false
  sealedSnapshot = false
  // Only a full scan knows every damaged file.
  get diagnostics() {
    if (this.sealedSnapshot) return this.problems
    this.entries.source?.all()
    return this.problems
  }
  published?: string

  constructor(readonly binding: Binding, readOnly = false, driftOnFolderError = false) {
    this.root = join(home(), 'projects', binding.project_id)
    this.checkFolders(readOnly, driftOnFolderError)
    const path = join(this.root, 'index.sqlite')
    const st = lstatSync(path, {bigint: true, throwIfNoEntry: false})
    if (st) requireThat(st.isFile(), 'INVALID_STORE', 4)
    const fileId = st ? st.dev + ':' + st.ino : ''
    this.key = (readOnly ? 'r' : 'w') + path
    const kept = idle.get(this.key)
    idle.delete(this.key)
    if (kept && kept.file === fileId) this.db = kept.db
    else {
      kept?.db.close()
      this.db = new DatabaseSync(path, {readOnly})
    }
  }

  checkFolders(readOnly = true, driftOnFolderError = false) {
    for (const dir of [join(home(), 'projects'), this.root]) {
      if (!readOnly && !existsSync(dir)) mkdirSync(dir, {recursive: true, mode: 0o700})
      requireThat(lstatSync(dir).isDirectory(), 'INVALID_STORE', 4)
    }
    this.initialMarks.clear()
    this.checkedDirs.clear()
    for (const folder of Object.values(folders)) {
      const dir = join(this.root, folder)
      if (!readOnly && !existsSync(dir)) mkdirSync(dir, {recursive: true, mode: 0o700})
      const stat = lstatSync(dir, {bigint: true, throwIfNoEntry: driftOnFolderError})
      if (driftOnFolderError) {
        if (!stat || !stat.isDirectory()) throw new RecallDrift()
      } else {
        requireThat(stat!.isDirectory(), 'INVALID_STORE', 4)
      }
      this.initialMarks.set(folder, fingerprint(stat!))
      this.checkedDirs.add(folder)
    }
  }

  private readonly key: string
  close() {
    const {db,key} = this
    if (!keeping || idle.has(key)) return db.close()
    try { if (db.isTransaction) db.exec('ROLLBACK') } catch { return db.close() }
    idle.set(key,{db,file:identityOf(key.slice(1))})
    clearTimeout(timer)
    timer = setTimeout(closeConnections,IDLE_MS).unref()
  }

  beginWrite(busyTimeoutMs = 2000) {
    const timeout = Math.max(0, Math.floor(busyTimeoutMs))
    const db = this.db
    db.exec(`PRAGMA busy_timeout=${timeout}; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL`)
    if (!walReady.has(db)) {
      const currentMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '').toLowerCase()
      if (currentMode !== 'wal') {
        // Concurrent first opens can fail the WAL lock upgrade immediately, bypassing busy_timeout.
        const deadline = performance.now() + timeout
        for (;;) {
          try {
            db.exec('PRAGMA journal_mode=WAL')
            break
          } catch (error) {
            const remaining = Math.floor(deadline - performance.now())
            if (!isSqliteBusy(error) || remaining <= 0) throw error
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, remaining))
            db.exec('PRAGMA busy_timeout=' + remaining)
          }
        }
      }
      walReady.add(db)
    }
    db.exec(`PRAGMA busy_timeout=${timeout}; BEGIN IMMEDIATE`)
    const version = db.prepare('PRAGMA user_version').get()!.user_version
    requireThat(version === 0 || version === 1, 'VERSION_CONFLICT', 3)
    if (version === 0) db.exec(ddl)
  }

  sync(rebuild: Rescan, busyTimeoutMs = 2000) {
    this.beginWrite(busyTimeoutMs)
    if (rebuild || !this.attach()) this.scan(rebuild === true)
  }

  // Hydrate only specific records when source_dirs is clean; fall back to full scan otherwise.
  syncFast(ids: Iterable<string>, busyTimeoutMs = 2000): boolean {
    this.beginWrite(busyTimeoutMs)
    if (this.attach()) {
      for (const id of new Set(ids)) this.entries.get(id)
      if (this.entries.source) return true
      return false
    }
    this.scan(false)
    return false
  }

  // Use the index as the catalogue while every folder still has its recorded mark. Anything unusual is for the scan.
  private attach(): boolean {
    const db = this.db
    let hasLegacyTable = false
    try {
      const tables = cachedStmt(db, "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('source_dirs','recall_files_v1')").all() as Array<{ name?: string }>
      let hasSourceDirs = false
      for (const t of tables) {
        if (t.name === 'source_dirs') hasSourceDirs = true
        else if (t.name === 'recall_files_v1') hasLegacyTable = true
      }
      if (!hasSourceDirs || !currentSearchFormat(db)) return false
      // One row per indexed text, without reading the texts.
      const coverage = cachedStmt(db, 'SELECT (SELECT count(*) FROM docs) AS docs, (SELECT count(*) FROM search_docsize) AS searchable').get()!
      if (coverage.docs !== coverage.searchable) return false
      const marks = new Map(this.initialMarks)
      if (changedFolders(db, this.root, marks).length) return false
      this.marks = marks
    } catch (error) {
      if (error instanceof RecallDrift) return false
      throw error
    }
    if (hasLegacyTable) db.exec('DROP TABLE IF EXISTS recall_files_v1')
    const doc = cachedStmt(db, 'SELECT relative_path, digest FROM docs WHERE id=?')
    const replaced = cachedStmt(db, "SELECT 1 FROM refs WHERE relation='supersedes' AND dst=?")
    const all = () => this.scan(false)
    this.entries.source = {all, find: id => {
      const row = doc.get(id)
      if (!row) return undefined
      try {
        const entry = verifySource(this.root, this.binding.project_id, String(row.relative_path), String(row.digest), this.checkedDirs, isIndexSealed(db))
        if (entry.record.id === id) return entry
      } catch { /* a changed or missing file: look at all of them */ }
      all()
      return this.entries.get(id)
    }}
    this.superseded.source = {all, find: id => replaced.get(id) ? true : undefined}
    return true
  }

  rescan(rebuild = false) {
    this.scan(rebuild)
  }

  applyPreloadedScan(rebuild: boolean, preloaded: PreloadedScan) {
    this.scan(rebuild, preloaded)
  }

  private scan(rebuild: boolean, preloaded?: PreloadedScan) {
    const db = this.db
    // Upgrade the disposable index in the same transaction as the source rebuild.
    if (!currentSearchFormat(db)) {
      ensureCheckHistory(db)
      rebuild = true
    }
    this.entries.source = this.superseded.source = undefined
    this.sealedSnapshot = false
    this.entries.clear()
    this.superseded.clear()
    this.problems.length = 0
    const marks = preloaded ? preloaded.marks : directoryMarks(this.root)
    const rows = db.prepare('SELECT id,digest,relative_path,rid FROM docs').all()
    const old = new Map(rows.map(r => [r.id, r.digest]))
    const fileMarks = new Map<string, string>()
    if (preloaded) {
      for (const item of preloaded.items) {
        if (!item.ok) {
          this.problems.push(item.path)
          continue
        }
        const { entry, fileMark } = item
        if (old.has(entry.record.id) && old.get(entry.record.id) !== entry.digest) {
          this.problems.push(item.path)
          continue
        }
        this.entries.set(entry.record.id, entry)
        fileMarks.set(entry.record.id, fileMark)
        if (entry.record.kind === 'wiki') {
          for (const ref of entry.record.refs) if (ref.relation === 'supersedes') this.superseded.add(ref.dst)
        }
      }
    } else {
      for (const folder of Object.values(folders)) {
        for (const file of sortedFiles(join(this.root, folder))) {
          if (!file.name.endsWith(extension(folder))) continue
          const path = posix.join(folder, file.name)
          let entry: Entry
          let fileMark: string
          try {
            requireThat(file.isFile())
            const absolute = join(this.root,path)
            const fd = openSync(absolute, openReadFlags)
            let bytes: Buffer
            try {
              const stBefore = fstatSync(fd, {bigint: true})
              requireThat(stBefore.isFile())
              bytes = readFdExact(fd, stBefore.size)
              const st = fstatSync(fd, {bigint: true})
              requireThat(st.isFile() && fingerprint(st) === fingerprint(stBefore))
              fileMark = fingerprint(st)
            } finally {
              closeSync(fd)
            }
            const record = decode(folder, utf8.decode(bytes))
            const digest = hash(bytes)
            requireThat(pathOf(record) === path && record.project_id === this.binding.project_id)
            requireThat(!old.has(record.id) || old.get(record.id) === digest)
            entry = {record, digest}
          } catch {
            this.problems.push(path)
            continue
          }
          this.entries.set(entry.record.id, entry)
          fileMarks.set(entry.record.id, fileMark)
          if (entry.record.kind === 'wiki') {
            for (const ref of entry.record.refs) if (ref.relation === 'supersedes') this.superseded.add(ref.dst)
          }
        }
      }
    }
    const indexed = db.prepare('SELECT count(*) n FROM docs JOIN search_docsize ON docs.rid=search_docsize.id').get()!.n
    const needsRebuild = rebuild || indexed !== this.entries.size || old.size !== this.entries.size ||
        [...this.entries.keys()].some(id => !old.has(id)) || (!this.problems.length && !isIndexSealed(db))
    const proposalBasis = (noteId: string, expectedDigest?: string) => {
      const e = this.entries.get(noteId)
      if (e?.record.kind === 'note' && (!expectedDigest || e.digest === expectedDigest)) return e.record.basis
      return undefined
    }
    if (needsRebuild) {
      db.exec('PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000')
      beginBulkDerivedRebuild(db)
      db.exec('DELETE FROM search; DELETE FROM refs')
      // Preserve the last known digest for damaged files across restarts.
      // No body or outgoing reference from these rows remains searchable.
      if (!this.problems.length) {
        db.exec('DELETE FROM docs')
      } else {
        const problemSet = new Set(this.problems)
        const remove = db.prepare('DELETE FROM docs WHERE rid=?')
        for (const row of rows) {
          if (!problemSet.has(String(row.relative_path))) remove.run(row.rid!)
        }
      }
      const linked = new Set<string>()
      const stmts = this.indexStatements(true)
      const dStmts = derivedStatements(db, true)
      const supEvidence = db.prepare("SELECT dst FROM refs WHERE src=? AND relation='evidence'")
      for (const entry of this.entries.values()) {
        this.index(entry, stmts, dStmts, proposalBasis, fileMarks.get(entry.record.id), true)
        this.collectTopics(entry.record, linked, supEvidence)
      }
      this.refreshTopics(linked, false)
      saveSearchFormat(db)
      finishBulkDerivedRebuild(db)
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recall_files_v1'").get()) {
      db.exec('DROP TABLE IF EXISTS recall_files_v1')
    }
    if (this.problems.length || [...marks].some(([folder,mark])=>directoryMark(this.root,folder)!==mark)) {
      db.exec('DROP TABLE IF EXISTS source_dirs')
      unsealIndex(db)
      this.marks = undefined
    } else {
      if (!needsRebuild && isIndexSealed(db)) {
        const existingMarks = new Map(
          (db.prepare('SELECT id, mark FROM file_marks').all() as Array<{ id: string, mark: string }>)
            .map(r => [r.id, r.mark])
        )
        let changed = existingMarks.size !== fileMarks.size
        if (!changed) {
          for (const [id, mark] of fileMarks) {
            if (existingMarks.get(id) !== mark) { changed = true; break }
          }
        }
        if (changed) {
          db.exec('DELETE FROM file_marks')
          const insMark = db.prepare('INSERT INTO file_marks(id, mark) VALUES (?,?)')
          for (const [id, mark] of fileMarks) insMark.run(id, mark)
        }
      }
      this.marks = marks
      saveMarks(db, marks)
      sealIndex(db)
    }
    this.dirtyFolders.clear()
    this.sealPending = false
  }

  private marks?: Map<string,string>

  // True once every record was read. Rows chosen from the index before that may name a damaged record.
  get whole() { return !this.entries.source }

  isSealed() { return this.sealedSnapshot || (!this.whole && isIndexSealed(this.db)) }

  commit() {
    if (this.dirtyFolders.size && this.marks) {
      const keepSealed = this.sealPending && isIndexSealed(this.db)
      updateDirtyMarks(this.db, this.marks, this.dirtyFolders)
      if (keepSealed) refreshSealFast(this.db)
      this.dirtyFolders.clear()
      this.sealPending = false
    }
    this.db.exec('COMMIT')
  }

  lookup(id: string) {
    return this.entries.get(id)
  }

  // Pending reviews need every proposal and wiki, including corrections from other tasks.
  // Iterate the actual directories in scan order. Referenced evidence still goes through lookup.
  reviewEntries(): Entry[] {
    if (this.whole) return [...this.entries.values()]
    const selected: Entry[] = []
    for (const folder of [folders.note,folders.wiki]) {
      const suffix = extension(folder)
      for (const file of sortedFiles(join(this.root,folder))) {
        if (!file.name.endsWith(suffix)) continue
        const entry = this.lookup(file.name.slice(0,-suffix.length))
        if (this.whole || !file.isFile() || !entry || pathOf(entry.record)!==folder+'/'+file.name)
          return [...this.entries.values()]
        selected.push(entry)
      }
    }
    // The directory marks cannot detect an index row whose ID was changed.
    // Resolve missing references by walking the originals before computing a review digest.
    for (const {record} of selected) if (record.kind==='note') {
      if (record.refs.some(ref=>!this.lookup(ref.dst)) || this.whole) return [...this.entries.values()]
    }
    this.superseded.clear()
    for (const {record} of selected) if (record.kind==='wiki') {
      for (const ref of record.refs) if (ref.relation==='supersedes') this.superseded.add(ref.dst)
    }
    this.superseded.source = undefined
    return selected
  }

  applyRecallDelta(removed: string[], reads: Array<{ entry: Entry, mark: string }>): boolean {
    const db = this.db
    const wasSealed = isIndexSealed(db)
    const dStmts = wasSealed ? derivedStatements(db) : undefined
    const proposalBasis = wasSealed ? (noteId: string, expectedDigest?: string) => {
      const row = cachedStmt(db, 'SELECT n.basis, d.digest FROM note_meta n JOIN docs d ON d.id=n.id WHERE n.id=?').get(noteId) as { basis?: string, digest?: string } | undefined
      if (row && (!expectedDigest || row.digest === expectedDigest)) return row.basis
      return undefined
    } : undefined
    const lookup = cachedStmt(db, 'SELECT id,rid,kind FROM docs WHERE relative_path=?')
    const outgoing = cachedStmt(db, "SELECT dst FROM refs WHERE src=? AND relation='supersedes'")
    const deleteText = cachedStmt(db, 'DELETE FROM search WHERE rowid=?')
    const deleteDoc = cachedStmt(db, 'DELETE FROM docs WHERE rid=?')
    const affected = new Set<string>()
    const linked = new Set<string>()
    const changedNoteIds = new Set<string>()
    const evidence = cachedStmt(db, "SELECT dst FROM refs WHERE src=? AND relation='evidence'")
    for (const path of removed) {
      const row = lookup.get(path)
      if (!row) throw new RecallDrift()
      if (row.kind === 'note') changedNoteIds.add(String(row.id))
      for (const ref of outgoing.all(String(row.id))) affected.add(String(ref.dst))
      for (const ref of evidence.all(String(row.id))) linked.add(String(ref.dst))
      if (dStmts) deleteDerivedRecord(String(row.id), row.rid as number | bigint, dStmts)
      deleteText.run(row.rid!)
      deleteDoc.run(row.rid!)
    }
    // Index notes before wikis so proposalBasis finds newly added notes in note_meta.
    const orderedReads = reads.length > 1
      ? [...reads].sort((a, b) => (a.entry.record.kind === 'note' ? 0 : 1) - (b.entry.record.kind === 'note' ? 0 : 1))
      : reads
    const stmts = this.indexStatements()
    for (const { entry, mark } of orderedReads) {
      if (entry.record.kind === 'note') changedNoteIds.add(entry.record.id)
      if (entry.record.kind==='wiki') {
        affected.add(entry.record.id)
        for (const ref of entry.record.refs) if (ref.relation==='supersedes') affected.add(ref.dst)
      }
      this.index(entry, stmts, dStmts, proposalBasis, mark)
      this.collectTopics(entry.record, linked, evidence)
      if (entry.record.kind==='evidence') linked.add(entry.record.id)
    }
    const refresh = cachedStmt(db, "UPDATE docs SET review=CASE WHEN EXISTS(SELECT 1 FROM refs WHERE relation='supersedes' AND dst=docs.id) THEN 'superseded' ELSE 'approved' END WHERE kind='wiki' AND id=?")
    for (const id of affected) {
      refresh.run(id)
      for (const ref of evidence.all(id)) linked.add(String(ref.dst))
    }
    if (wasSealed && changedNoteIds.size) refreshWikiProposalStates(db, changedNoteIds)
    this.refreshTopics(linked, wasSealed)
    if (wasSealed) {
      rebuildLayerStats(db)
      return true
    }
    return false
  }

  deleteRecord(id: string, confirm?: string, everywhere = true) {
    const entry = this.entries.get(id)
    requireThat(entry,'INVALID_REFERENCE')
    const r = entry.record
    const incoming = []
    for (const {record:source,digest} of this.entries.values()) {
      const relations: string[] = source.refs.filter(ref=>ref.dst===id).map(ref=>ref.relation)
      if (source.kind==='note' && source.target_id===id) relations.push('target_id')
      if (relations.length) incoming.push({id:source.id,kind:source.kind,digest,relations})
    }
    incoming.sort((a,b)=>a.id.localeCompare(b.id))
    const outgoing: {relation:string,dst:string}[] = r.refs.map(({relation,dst})=>({relation,dst}))
    if (r.kind==='note' && r.target_id) outgoing.push({relation:'target_id',dst:r.target_id})
    const warnings = ['로컬 원본 한 건만 삭제합니다. Git 이력, 원격 및 백업 사본은 남을 수 있습니다.']
    if (r.kind==='evidence' && incoming.length) {
      warnings.push('참조는 유지됩니다. 근거가 누락되어 비교나 승인이 제한될 수 있습니다.')
      if (r.source==='relay') warnings.push('연결된 Relay 사본 조회가 실패할 수 있습니다.')
    }
    if (r.kind==='handoff' || r.kind==='closure') warnings.push('이전 인계가 다시 열릴 수 있습니다.')
    if (r.kind==='wiki' && r.type==='correction') warnings.push('이전 위키가 기본 검색에 다시 나타날 수 있습니다.')
    if (r.kind==='relay_snapshot') warnings.push('이전 사본이 최신으로 표시될 수 있습니다. Relay 실행은 변경되지 않습니다.')
    if (this.diagnostics.length) warnings.push('진단 대상 파일은 참조 검사에서 제외됐습니다.')
    const impact = {project_id:r.project_id,binding_id:this.binding.binding_id,
      target:{id,kind:r.kind,task_id:r.task_id,summary:r.summary,sha256:entry.digest},
      incoming,outgoing,warnings,diagnostics:[...this.diagnostics].sort()}
    const digest = inputDigest('delete',impact)
    if (confirm===undefined) return {status:'confirmation_required',...impact,digest}
    requireThat(confirm===digest,'CONFLICT',3)
    const path = join(this.root,pathOf(r))
    requireThat(lstatSync(path).isFile() && hash(readFileSync(path))===entry.digest,'CONFLICT',3)
    if (everywhere) keepDeletion(r.project_id,id)
    unlinkSync(path)
    this.published = id
    this.scan(true)
    return {status:'deleted',...impact,records:this.entries.size}
  }

  review(r: RecordV1) {
    if (r.kind === 'note') return 'unreviewed'
    if (r.kind === 'wiki') return this.superseded.has(r.id) ? 'superseded' : 'approved'
    return 'not_applicable'
  }

  private collectTopics(r:RecordV1, ids:Set<string>, supEvidence?: StatementSync) {
    if (r.kind!=='wiki' && r.kind!=='handoff') return
    for (const ref of r.refs) {
      if (ref.relation==='evidence' && r.topics) ids.add(ref.dst)
      if (ref.relation==='supersedes') {
        const q = supEvidence ?? cachedStmt(this.db, "SELECT dst FROM refs WHERE src=? AND relation='evidence'")
        for (const row of q.all(ref.dst))
          ids.add(String(row.dst))
      }
    }
  }

  // Delta reconciliation has no in-memory catalogue. Hydrate only affected sources.
  // Returns token delta applied to 'evidence' layer_stats when trackDelta=true.
  private refreshTopics(ids:Set<string>, trackDelta = false, excludeDeltaId?: string): number {
    if (!ids.size) return 0
    const lazy = !this.whole
    const source = cachedStmt(this.db, "SELECT rid,id,relative_path,digest FROM docs WHERE id=? AND kind='evidence'")
    const contributors = cachedStmt(this.db, `SELECT d.id,d.relative_path,d.digest FROM refs r JOIN docs d ON d.id=r.src
      WHERE r.dst=? AND r.relation='evidence' AND r.expected_digest=?
      AND (d.kind='handoff' OR (d.kind='wiki' AND d.review='approved')) ORDER BY d.id`)
    const update = cachedStmt(this.db, 'UPDATE search SET body=? WHERE rowid=?')
    const getSz = trackDelta ? cachedStmt(this.db, 'SELECT sz FROM search_docsize WHERE id=?') : undefined
    const updateDocTokens = trackDelta ? cachedStmt(this.db, 'UPDATE record_meta SET doc_tokens=? WHERE rid=?') : undefined
    const load = (row:Record<string,unknown>) =>
      this.entries.get(String(row.id)) ?? (lazy && this.whole ? undefined : verifySource(this.root,this.binding.project_id,String(row.relative_path),String(row.digest)))
    let tokenDelta = 0
    for (const id of ids) {
      const row = source.get(id)
      if (!row || this.problems.includes(String(row.relative_path))) continue
      const record = load(row)?.record
      // A damaged source was found on the way. The full scan that followed has refreshed every topic.
      if (!record) return 0
      const terms = new Set('topics' in record ? record.topics : [])
      for (const link of contributors.all(id,row.digest!)) {
        const r = load(link)?.record
        if (!r) return 0
        if ('topics' in r) for (const topic of r.topics ?? []) terms.add(topic)
      }
      const oldTok = getSz ? docsizeTokens((getSz.get(row.rid!) as { sz: Uint8Array }).sz) : 0
      update.run(searchBody(record,[...terms]),row.rid!)
      if (getSz) {
        const newTok = docsizeTokens((getSz.get(row.rid!) as { sz: Uint8Array }).sz)
        updateDocTokens!.run(newTok, row.rid!)
        if (id !== excludeDeltaId) tokenDelta += newTok - oldTok
      }
    }
    return tokenDelta
  }

  private indexStatements(bulk = false) {
    const get = (sql: string) => bulk ? this.db.prepare(sql) : cachedStmt(this.db, sql)
    return {
      insertDoc: get(`INSERT INTO docs
        (id,kind,task_id,run_id,session_id,recorded_at,digest,relative_path,review,check_label_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?)`),
      insertRef: get('INSERT INTO refs VALUES (?,?,?,?)'),
      markSuperseded: get("UPDATE docs SET review='superseded' WHERE id=? AND kind='wiki' AND review='approved'"),
      insertSearch: get('INSERT INTO search(rowid,title,body) VALUES (?,?,?)'),
      getDocsize: get('SELECT sz FROM search_docsize WHERE id=?')
    }
  }

  private index({record: r, digest}: Entry, stmts?: {
    insertDoc: StatementSync, insertRef: StatementSync, markSuperseded: StatementSync, insertSearch: StatementSync, getDocsize: StatementSync
  }, dStmts?: DerivedStatements, proposalBasis?: (noteId: string, expectedDigest?: string) => string | undefined, fileMark?: string, deferDocTokens = false) {
    const s = stmts ?? this.indexStatements()
    const result = s.insertDoc
      .run(r.id, r.kind, r.task_id, 'run_id' in r ? r.run_id : null,
        sessionKey(r) ?? null, r.recorded_at, digest, pathOf(r), this.review(r),
        r.kind==='evidence' && r.source==='check' ? hash(r.label.normalize()) : null)
    const newlySuperseded: string[] = []
    for (const ref of r.refs) {
      s.insertRef.run(r.id, ref.relation, ref.dst, ref.expected_digest ?? null)
      if (ref.relation === 'supersedes') {
        this.superseded.add(ref.dst)
        if (Number(s.markSuperseded.run(ref.dst).changes) > 0) newlySuperseded.push(ref.dst)
      }
    }
    const title = (r.kind === 'evidence' ? r.label : r.kind === 'wiki' ? r.title : '').normalize()
    const body = searchBody(r, 'topics' in r ? r.topics ?? [] : [])
    s.insertSearch.run(result.lastInsertRowid, title, body)
    if (dStmts) {
      const docTokens = !deferDocTokens && (r.kind === 'wiki' || r.kind === 'note' || r.kind === 'evidence')
        ? docsizeTokens((s.getDocsize.get(result.lastInsertRowid) as { sz: Uint8Array }).sz)
        : 0
      indexDerivedRecord(result.lastInsertRowid, r, title, body, docTokens, dStmts, proposalBasis, fileMark)
    }
    return { rid: result.lastInsertRowid, newlySuperseded }
  }

  requireFreshEvent({event}:Context, kind?: RecordV1['kind']) {
    if (event) {
      // Records of one event share the session in the index.
      const rows = cachedStmt(this.db, "SELECT id FROM docs WHERE session_id=? AND kind<>'wiki'").all(JSON.stringify([event.host,event.session_id]))
      for (const {id} of rows) {
        const prior = this.entries.get(String(id))?.record
        if (!prior || prior.kind === 'wiki' || !('event' in prior) || !prior.event) continue
        if (kind === 'note' && prior.kind === 'note') continue
        requireThat(prior.event.host !== event.host || prior.event.session_id !== event.session_id ||
          prior.event.event_id !== event.event_id,'CONFLICT',3)
      }
    }
  }

  // A copy from another computer keeps its bytes, because references name their hash.
  save(record: RecordV1, data = encode(record)) {
    schema.parse(record)
    requireThat(record.project_id === this.binding.project_id)
    if ('event' in record && record.kind !== 'wiki') this.requireFreshEvent(record,record.kind)
    const path = join(this.root, pathOf(record))
    requireThat(!existsSync(path), 'CONFLICT', 3)
    const wasSealed = isIndexSealed(this.db)
    replaceFile(stage(path, data), path)
    this.published = record.id
    const folder = folders[record.kind]
    if (this.marks) {
      this.marks.set(folder, directoryMark(this.root, folder))
      this.dirtyFolders.add(folder)
    }
    const fileMark = wasSealed ? stamp(path) : undefined
    const entry = {record, digest: hash(data)}
    const dStmts = wasSealed ? derivedStatements(this.db) : undefined
    const proposalBasis = wasSealed ? (noteId: string, expectedDigest?: string) => {
      const e = Map.prototype.get.call(this.entries, noteId) as Entry | undefined
      if (e?.record.kind === 'note' && (!expectedDigest || e.digest === expectedDigest)) return e.record.basis
      const row = cachedStmt(this.db, 'SELECT n.basis, d.digest FROM note_meta n JOIN docs d ON d.id=n.id WHERE n.id=?').get(noteId) as { basis?: string, digest?: string } | undefined
      if (row && (!expectedDigest || row.digest === expectedDigest)) return row.basis
      return undefined
    } : undefined
    const { rid, newlySuperseded } = this.index(entry, undefined, dStmts, proposalBasis, fileMark)
    this.entries.set(record.id, entry)
    if (wasSealed && record.kind === 'note') refreshWikiProposalStates(this.db, [record.id])
    const linked = new Set<string>()
    this.collectTopics(record,linked)
    if (record.kind==='evidence' && cachedStmt(this.db, "SELECT 1 FROM refs WHERE dst=? AND relation='evidence'").get(record.id))
      linked.add(record.id)
    const wasWholeBefore = this.whole
    const tokenDelta = this.refreshTopics(linked, wasSealed, record.kind === 'evidence' ? record.id : undefined)
    if (wasSealed && !this.problems.length && this.marks) {
      if (!wasWholeBefore && this.whole) {
        // refreshTopics triggered a full scan which already rebuilt and sealed.
        this.dirtyFolders.clear()
        this.sealPending = false
      } else {
        adjustLayerStatsForSave(this.db, rid, record, newlySuperseded)
        if (tokenDelta !== 0) adjustEvidenceLayerTokens(this.db, tokenDelta)
        refreshSealFast(this.db)
        this.sealPending = true
      }
    }
  }
}

export type IndexHealth = 'empty' | 'ready' | 'stale' | 'recovery_required'
export type ReadOnlyProjectResult<T> =
  | { index_state: 'ready'; result: T }
  | { index_state: 'empty' | 'stale' | 'recovery_required'; result?: undefined }

function hasV1RecordFiles(root: string): boolean {
  for (const folder of Object.values(folders)) {
    const dir = join(root, folder)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isDirectory()) return true
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.endsWith(extension(folder))) return true
    }
  }
  return false
}

function hasSessionSegmentFiles(root: string): boolean {
  const dir = join(root, 'sessions')
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory()) return true
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.endsWith('.tmp')) continue
    if (!entry.isDirectory()) return true
    for (const file of readdirSync(join(dir, entry.name), { withFileTypes: true })) {
      if (file.name.endsWith('.jsonl')) return true
    }
  }
  return false
}

const COLLECTION_SCOPE_FILE = /^scope-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i

function isCollectionMeta(name: string): boolean {
  return (
    name === 'sync-state.json' ||
    name === 'rejected-proposals.json' ||
    name === 'alert-watermark.json' ||
    COLLECTION_SCOPE_FILE.test(name)
  )
}

function hasJsonFiles(dir: string, ignore?: (name: string) => boolean): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory()) return true
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.endsWith('.tmp') || ignore?.(entry.name)) continue
    if (entry.name.endsWith('.json')) return true
  }
  return false
}

function hasAnySourceFiles(root: string): boolean {
  return (
    hasV1RecordFiles(root) ||
    hasSessionSegmentFiles(root) ||
    hasJsonFiles(join(root, 'episodes')) ||
    hasJsonFiles(join(root, 'session-links')) ||
    hasJsonFiles(join(root, 'collection'), isCollectionMeta)
  )
}

type Timing = import('../diagnostics/timing.js').Timing
type Unavailable = {index_state:Exclude<IndexHealth,'ready'>}
function unavailable(error: unknown): Unavailable {
  if (error instanceof RecallDrift) return { index_state: 'stale' }
  if (error instanceof Fault) throw error
  if (isSqliteBusy(error)) throw new Fault('BUSY', 4)
  return { index_state: 'recovery_required' }
}

function openSnapshot(binding:Binding, trace?:Timing): Project | Unavailable {
  const root = join(home(), 'projects', binding.project_id)
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  if (!rootStat) return { index_state: 'empty' }
  requireThat(rootStat.isDirectory(), 'INVALID_STORE', 4)

  const dbPath = join(root, 'index.sqlite')
  const dbStat = lstatSync(dbPath, { throwIfNoEntry: false })
  if (!dbStat) {
    return { index_state: hasAnySourceFiles(root) ? 'recovery_required' : 'empty' }
  }
  if (!dbStat.isFile()) return { index_state: 'recovery_required' }

  let reader: Project | undefined
  try {
    const open = () => new Project(binding, true, true)
    reader = trace ? trace.measure('open', open) : open()
    const opened = reader
    const probe = (): IndexHealth => {
      opened.db.exec('PRAGMA busy_timeout=2000; BEGIN')
      const version = opened.db.prepare('PRAGMA user_version').get()?.user_version
      if (version === 0) return hasAnySourceFiles(root) ? 'recovery_required' : 'empty'
      requireThat(version === 1, 'VERSION_CONFLICT', 3)

      const tableRows = opened.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('search_docsize','source_dirs','session_segments','episodes')").all() as Array<{ name: string }>
      const tables = new Set(tableRows.map(r => r.name))

      const coverage = opened.db
        .prepare(`SELECT (SELECT count(*) FROM docs) AS docs, (SELECT count(*) FROM ${tables.has('search_docsize') ? 'search_docsize' : 'search'}) AS searchable`)
        .get()!
      if (coverage.docs !== coverage.searchable) return 'stale'
      if (Number(coverage.docs) > 0 && !currentSearchFormat(opened.db)) return 'stale'

      if (tables.has('source_dirs')) {
        if (changedFolders(opened.db, opened.root, opened.initialMarks).length > 0) return 'stale'
      } else if (Number(coverage.docs) > 0 || hasV1RecordFiles(root)) {
        return 'stale'
      }

      const segCount = tables.has('session_segments')
        ? Number(opened.db.prepare('SELECT count(*) n FROM session_segments').get()!.n)
        : 0
      if (segCount === 0 && hasSessionSegmentFiles(root)) return 'stale'

      const epCount = tables.has('episodes')
        ? Number(opened.db.prepare('SELECT count(*) n FROM episodes').get()!.n)
        : 0
      if (epCount === 0 && hasJsonFiles(join(root, 'episodes'))) return 'stale'

      return 'ready'
    }
    const state = trace ? trace.measure('reconcile', probe) : probe()
    if (state !== 'ready') return { index_state: state }
    reader = undefined // The caller owns the open snapshot.
    return opened
  } catch (error) {
    return unavailable(error)
  } finally {
    reader?.close()
  }
}

function snapshotRows(p:Project) {
  return p.db.prepare('SELECT id, relative_path, digest FROM docs').all()
}
type SourceRow = ReturnType<typeof snapshotRows>[number]
function include(p:Project,row:SourceRow,entry:Entry) {
  if (entry.record.id !== String(row.id)) throw new RecallDrift()
  p.entries.set(entry.record.id, entry)
  if (entry.record.kind === 'wiki') {
    for (const ref of entry.record.refs) if (ref.relation === 'supersedes') p.superseded.add(ref.dst)
  }
}

export function withReadOnlyProject<T>(
  binding: Binding,
  action: (p: Project) => T,
  trace?: import('../diagnostics/timing.js').Timing
): ReadOnlyProjectResult<T> {
  const p = openSnapshot(binding,trace)
  if (!(p instanceof Project)) return p
  try {
    const load = () => {
      for (const row of snapshotRows(p))
        include(p,row,verifySource(p.root,binding.project_id,String(row.relative_path),String(row.digest)))
    }
    try { trace ? trace.measure('reconcile',load) : load() } catch (error) { return unavailable(error) }
    return {index_state:'ready', result:trace ? trace.measure('service',()=>action(p)) : action(p)}
  } finally { p.close() }
}

function isDriftErrno(error: unknown): boolean {
  const code = (error as { code?: string } | null | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EISDIR'
}

// Overlap file stats, opens, reads and closes across the libuv pool.
// Every path is lstat-verified as a regular file before opening (never follows symlinks/pipes on Windows).
// Every descriptor is read strictly BEFORE post-read fstat (no read/stat race), and closed even on error.
// Consume results in catalogue order so the first error and the order of records stay the same.
export async function verifyRows(p:Project, rows:SourceRow[], accept:(row:SourceRow,entry:Entry)=>void, trusted = false) {
  if (!rows.length) return
  const checkedDirs = new Set<string>(p.checkedDirs)
  const parsed = rows.map(row => {
    const relativePath = String(row.relative_path)
    return { row, relativePath, expected: String(row.digest), ...parseCanonicalPath(p.root, relativePath, checkedDirs) }
  })
  const results = new Array<{ok:true, entry:Entry}|{ok:false, reason:unknown}>(parsed.length)
  const workers = Math.min(16, parsed.length)
  let next = 0
  await Promise.all(Array.from({length: workers}, async () => {
    while (next < parsed.length) {
      const i = next++
      const item = parsed[i]!
      try {
        let stBefore
        try {
          stBefore = await fsp.lstat(item.path, {bigint: true})
        } catch (err) {
          if (isDriftErrno(err)) throw new RecallDrift()
          throw err
        }
        if (!stBefore.isFile()) throw new RecallDrift()
        const mark = fingerprint(stBefore)
        let fh
        try {
          fh = await fsp.open(item.path, item.flags)
        } catch (err) {
          if (isDriftErrno(err)) throw new RecallDrift()
          throw err
        }
        try {
          const bytes = await readHandleExact(fh, stBefore.size)
          const stAfter = await fh.stat({bigint: true})
          if (!stAfter.isFile() || fingerprint(stAfter) !== mark) throw new RecallDrift()
          const entry = verifyBytes(item.folder, bytes, p.binding.project_id, item.relativePath, item.expected, trusted)
          if (entry.record.id !== item.row.id) throw new RecallDrift()
          results[i] = {ok: true, entry}
        } finally {
          await fh.close()
        }
      } catch (reason) {
        results[i] = {ok: false, reason}
      }
    }
  }))
  for (let i = 0; i < parsed.length; i++) {
    const r = results[i]!
    if (!r.ok) throw r.reason
    accept(parsed[i]!.row, r.entry)
  }
}

// Covers Windows 15.6ms NTFS tick and Linux 4ms coarse timer jiffies.
// Any file whose ctimeNs is within this window of sealedAtNs (or on backward clock skew)
// undergoes full SHA-256 content verification in addition to lstat identity checks.
const RACY_WINDOW_NS = 25_000_000n

function canonicalFullPath(
  root: string,
  relativePath: string,
  folderPrefixes: Map<string, string>,
  checkedDirs: Set<string>
): string {
  const slash = relativePath.indexOf('/')
  if (slash <= 0) throw new RecallDrift()
  const folder = relativePath.slice(0, slash)
  let prefix = folderPrefixes.get(folder)
  if (prefix === undefined) {
    if (!folderSet.has(folder)) throw new RecallDrift()
    const dir = join(root, folder)
    if (!checkedDirs.has(folder)) {
      if (!lstatSync(dir).isDirectory()) throw new RecallDrift()
      checkedDirs.add(folder)
    }
    prefix = dir + sep
    folderPrefixes.set(folder, prefix)
  }
  const ext = extension(folder)
  const start = slash + 1
  if (relativePath.length !== start + 36 + ext.length || !relativePath.endsWith(ext)) throw new RecallDrift()
  const end = start + 36
  for (let k = start; k < end; k++) {
    const c = relativePath.charCodeAt(k)
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || c === 45)) throw new RecallDrift()
  }
  return prefix + relativePath.slice(start)
}

export async function verifyFileMarks(
  p: Project,
  rows: Array<{ id: string, relative_path: string, mark: string, digest: string }>,
  sealedAtNs: bigint
) {
  const len = rows.length
  if (!len) return
  const checkedDirs = new Set<string>(p.checkedDirs)
  const folderPrefixes = new Map<string, string>()
  const paths = new Array<string>(len)
  for (let i = 0; i < len; i++) {
    paths[i] = canonicalFullPath(p.root, rows[i]!.relative_path, folderPrefixes, checkedDirs)
  }
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const clockSkew = sealedAtNs === 0n || nowNs < sealedAtNs
  const racyCutoff = sealedAtNs - RACY_WINDOW_NS
  let firstError: unknown
  let firstErrorIndex = len
  const workers = Math.min(16, len)
  let next = 0
  await Promise.all(Array.from({length: workers}, async () => {
    while (next < len) {
      const i = next++
      if (i > firstErrorIndex) break
      const row = rows[i]!
      const filePath = paths[i]!
      try {
        let st
        try {
          st = await fsp.lstat(filePath, {bigint: true})
        } catch (err) {
          if (isDriftErrno(err)) throw new RecallDrift()
          throw err
        }
        if (!st.isFile() || fingerprint(st) !== row.mark) throw new RecallDrift()
        if (clockSkew || st.ctimeNs >= racyCutoff) {
          let fh
          try {
            fh = await fsp.open(filePath, openReadFlags)
          } catch (err) {
            if (isDriftErrno(err)) throw new RecallDrift()
            throw err
          }
          try {
            const bytes = await readHandleExact(fh, st.size)
            const stAfter = await fh.stat({bigint: true})
            if (!stAfter.isFile() || fingerprint(stAfter) !== row.mark) throw new RecallDrift()
            if (hash(bytes) !== row.digest) throw new RecallDrift()
          } finally {
            await fh.close()
          }
        }
      } catch (reason) {
        if (i < firstErrorIndex) {
          firstErrorIndex = i
          firstError = reason
        }
      }
    }
  }))
  if (firstErrorIndex < len) throw firstError
}

export function verifyFileMarksSync(
  p: Project,
  rows: Array<{ id: string, relative_path: string, mark: string, digest: string }>,
  sealedAtNs: bigint
): boolean {
  const len = rows.length
  if (!len) return true
  const checkedDirs = new Set<string>(p.checkedDirs)
  const folderPrefixes = new Map<string, string>()
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const clockSkew = sealedAtNs === 0n || nowNs < sealedAtNs
  const racyCutoff = sealedAtNs - RACY_WINDOW_NS
  try {
    for (let i = 0; i < len; i++) {
      const row = rows[i]!
      const filePath = canonicalFullPath(p.root, row.relative_path, folderPrefixes, checkedDirs)
      const st = lstatSync(filePath, { bigint: true, throwIfNoEntry: false })
      if (!st?.isFile() || fingerprint(st) !== row.mark) return false
      if (clockSkew || st.ctimeNs >= racyCutoff) {
        const fd = openSync(filePath, openReadFlags)
        try {
          const bytes = readFdExact(fd, st.size)
          const stAfter = fstatSync(fd, { bigint: true })
          if (!stAfter.isFile() || fingerprint(stAfter) !== row.mark) return false
          if (hash(bytes) !== row.digest) return false
        } finally {
          closeSync(fd)
        }
      }
    }
    return true
  } catch {
    return false
  }
}

function pendingClusterIds(p: Project): string[] {
  const rejected = loadRejectedIds(p.root, p.binding.project_id)
  const unapproved = p.db.prepare(`SELECT n.id, n.task_id, n.claim_hash FROM note_meta n
    JOIN docs d ON d.id=n.id
    WHERE NOT EXISTS (SELECT 1 FROM refs r WHERE r.dst=n.id AND r.relation='proposal' AND r.expected_digest=d.digest)`).all() as
    Array<{ id: string, task_id: string, claim_hash: string }>
  const active = unapproved.filter(r => !rejected.has(r.id))
  if (!active.length) return []
  const activePairs = new Set<string>()
  const ids = new Set<string>()
  for (const r of active) {
    ids.add(r.id)
    activePairs.add(r.task_id + '\0' + r.claim_hash)
  }
  const clusterRows = p.db.prepare(`
    WITH unapproved AS (
      SELECT DISTINCT n.task_id, n.claim_hash FROM note_meta n
      JOIN docs d ON d.id=n.id
      WHERE NOT EXISTS (SELECT 1 FROM refs r WHERE r.dst=n.id AND r.relation='proposal' AND r.expected_digest=d.digest)
    ),
    cluster_notes AS (
      SELECT n.id, n.task_id, n.claim_hash FROM note_meta n
      JOIN unapproved u ON u.task_id=n.task_id AND u.claim_hash=n.claim_hash
    )
    SELECT cn.id AS id, cn.task_id AS task_id, cn.claim_hash AS claim_hash FROM cluster_notes cn
    UNION ALL
    SELECT r.src AS id, cn.task_id AS task_id, cn.claim_hash AS claim_hash
      FROM refs r JOIN cluster_notes cn ON cn.id=r.dst WHERE r.relation='proposal'
    UNION ALL
    SELECT r.dst AS id, cn.task_id AS task_id, cn.claim_hash AS claim_hash
      FROM refs r JOIN cluster_notes cn ON cn.id=r.src WHERE r.relation='evidence'
  `).all() as Array<{ id: string, task_id: string, claim_hash: string }>
  for (const row of clusterRows) {
    if (activePairs.has(row.task_id + '\0' + row.claim_hash)) ids.add(row.id)
  }
  return [...ids]
}

function fetchDocRows(p: Project, ids: string[]): SourceRow[] {
  if (!ids.length) return []
  const rows: SourceRow[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const ph = chunk.map(() => '?').join(',')
    for (const row of p.db.prepare(`SELECT id, relative_path, digest FROM docs WHERE id IN (${ph})`).all(...chunk)) {
      rows.push(row)
    }
  }
  return rows
}

export async function withSnapshot<T>(binding:Binding, action:(p:Project)=>T, trace?:Timing):Promise<ReadOnlyProjectResult<T>> {
  const p = openSnapshot(binding,trace)
  if (!(p instanceof Project)) return p
  try {
    const seal = readSealState(p.db)
    if (seal.sealed) {
      const docCount = Number((p.db.prepare('SELECT count(*) AS n FROM docs').get() as { n: number }).n)
      const markRows = p.db.prepare('SELECT d.id, d.relative_path, m.mark, d.digest FROM docs d JOIN file_marks m ON m.id=d.id').all() as
        Array<{ id: string, relative_path: string, mark: string, digest: string }>
      if (markRows.length === docCount) {
        const prefetched = new Map<string, Entry>()
        const loadSealed = async () => {
          await verifyFileMarks(p, markRows, seal.sealedAtNs)
          const pendingIds = pendingClusterIds(p)
          if (pendingIds.length) {
            await verifyRows(p, fetchDocRows(p, pendingIds), (_row, entry) => { prefetched.set(entry.record.id, entry) }, true)
          }
        }
        try {
          await (trace ? trace.measureAsync('reconcile', loadSealed) : loadSealed())
        } catch (error) { return unavailable(error) }
        const docStmt = cachedStmt(p.db, 'SELECT relative_path, digest FROM docs WHERE id=?')
        const replacedStmt = cachedStmt(p.db, "SELECT 1 FROM refs WHERE relation='supersedes' AND dst=?")
        const hydrateAll = () => {
          p.entries.source = p.superseded.source = undefined
          p.sealedSnapshot = false
          p.entries.clear()
          p.superseded.clear()
          for (const row of snapshotRows(p)) {
            const id = String(row.id)
            const entry = prefetched.get(id) ?? verifySource(p.root, binding.project_id, String(row.relative_path), String(row.digest), p.checkedDirs, true)
            include(p, row, entry)
          }
        }
        p.entries.source = {
          all: hydrateAll,
          find: id => {
            const cached = prefetched.get(id)
            if (cached) return cached
            const row = docStmt.get(id)
            if (!row) return undefined
            const entry = verifySource(p.root, binding.project_id, String(row.relative_path), String(row.digest), p.checkedDirs, true)
            if (entry.record.id !== id) throw new RecallDrift()
            prefetched.set(id, entry)
            return entry
          }
        }
        p.superseded.source = { all: hydrateAll, find: id => replacedStmt.get(id) ? true : undefined }
        p.sealedSnapshot = true
        try {
          return { index_state: 'ready', result: trace ? trace.measure('service', () => action(p)) : action(p) }
        } catch (error) { return unavailable(error) }
      }
    }
    const load = () => verifyRows(p,snapshotRows(p),(row,entry)=>include(p,row,entry), seal.sealed)
    try {
      await (trace ? trace.measureAsync('reconcile',load) : load())
    } catch (error) { return unavailable(error) }
    return {index_state:'ready', result:trace ? trace.measure('service',()=>action(p)) : action(p)}
  } finally { p.close() }
}

// Fast read-only snapshot for status --summary / alert when the index is sealed.
// Checks full index health, refs table existence, racy-safe lstat identity (size/mtime/ctime/dev/ino) of every
// indexed source file against sealed file_marks, and full SHA-256 verification of every pending note,
// same-group note/wiki, and referenced evidence. Falls back to full withSnapshot if unsealed.
export async function withSummarySnapshot<T>(
  binding: Binding,
  action: (p: Project) => T,
  trace?: Timing
): Promise<ReadOnlyProjectResult<T>> {
  const p = openSnapshot(binding, trace)
  if (!(p instanceof Project)) return p
  try {
    const hasRefs = !!p.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='refs'").get()
    if (!hasRefs) throw new Fault('STORE_ERROR', 4)
    const runFull = async () => {
      const load = () => verifyRows(p, snapshotRows(p), (row, entry) => include(p, row, entry))
      try {
        await (trace ? trace.measureAsync('reconcile', load) : load())
      } catch (error) { return unavailable(error) }
      return { index_state: 'ready' as const, result: trace ? trace.measure('service', () => action(p)) : action(p) }
    }
    const seal = readSealState(p.db)
    if (!seal.sealed) return await runFull()
    const docCount = Number((p.db.prepare('SELECT count(*) AS n FROM docs').get() as { n: number }).n)
    const markRows = p.db.prepare('SELECT d.id, d.relative_path, m.mark, d.digest FROM docs d JOIN file_marks m ON m.id=d.id').all() as
      Array<{ id: string, relative_path: string, mark: string, digest: string }>
    if (markRows.length !== docCount) return await runFull()
    const loadSelected = async () => {
      await verifyFileMarks(p, markRows, seal.sealedAtNs)
      const ids = pendingClusterIds(p)
      if (!ids.length) return
      await verifyRows(p, fetchDocRows(p, ids), (row, entry) => include(p, row, entry), true)
    }
    try {
      await (trace ? trace.measureAsync('reconcile', loadSelected) : loadSelected())
    } catch (error) { return unavailable(error) }
    return { index_state: 'ready', result: trace ? trace.measure('service', () => action(p)) : action(p) }
  } finally { p.close() }
}

type PreloadedScan = {
  marks: Map<string, string>
  items: Array<{ ok: true, path: string, entry: Entry, fileMark: string } | { ok: false, path: string }>
}

async function preloadRecords(root: string, projectId: string): Promise<PreloadedScan> {
  const marks = directoryMarks(root)
  const queue: Array<{ folder: string, path: string, absolute: string, isFile: boolean }> = []
  for (const folder of Object.values(folders)) {
    const dir = join(root, folder)
    const suffix = extension(folder)
    for (const file of sortedFiles(dir)) {
      if (!file.name.endsWith(suffix)) continue
      queue.push({ folder, path: posix.join(folder, file.name), absolute: join(dir, file.name), isFile: file.isFile() })
    }
  }
  const items = new Array<PreloadedScan['items'][number]>(queue.length)
  const workers = Math.min(16, queue.length)
  let next = 0
  await Promise.all(Array.from({length: workers}, async () => {
    while (next < queue.length) {
      const i = next++
      const item = queue[i]!
      try {
        requireThat(item.isFile)
        const stBefore = await fsp.lstat(item.absolute, {bigint: true})
        requireThat(stBefore.isFile())
        const markBefore = fingerprint(stBefore)
        const fh = await fsp.open(item.absolute, openReadFlags)
        let bytes: Buffer
        let fileMark: string
        try {
          bytes = await readHandleExact(fh, stBefore.size)
          const stAfter = await fh.stat({bigint: true})
          requireThat(stAfter.isFile())
          fileMark = fingerprint(stAfter)
          requireThat(fileMark === markBefore)
        } finally {
          await fh.close()
        }
        const record = decode(item.folder, utf8.decode(bytes))
        const digest = hash(bytes)
        requireThat(pathOf(record) === item.path && record.project_id === projectId)
        items[i] = { ok: true, path: item.path, entry: { record, digest }, fileMark }
      } catch {
        items[i] = { ok: false, path: item.path }
      }
    }
  }))
  return { marks, items }
}

// Parallel file reading + full atomic SQLite rebuild for async callers (CLI reindex).
export async function withReindexAsync<T>(
  binding: Binding,
  action: (p: Project) => T,
  trace?: Timing,
  busyTimeoutMs = 2000
): Promise<T> {
  let project: Project | undefined
  try {
    const open = () => new Project(binding)
    const opened = project = trace ? trace.measure('open', open) : open()
    const sync = async () => {
      const preloaded = await preloadRecords(opened.root, binding.project_id)
      opened.beginWrite(busyTimeoutMs)
      // Verify no folder changed while reading asynchronously; fall back to sync scan inside tx if so.
      if ([...preloaded.marks].some(([folder, mark]) => directoryMark(opened.root, folder) !== mark)) {
        opened.rescan(true)
      } else {
        opened.applyPreloadedScan(true, preloaded)
      }
    }
    if (trace) await trace.measureAsync('reconcile', sync)
    else await sync()
    const result = trace ? trace.measure('service', () => action(opened)) : action(opened)
    const commit = () => opened.commit()
    if (trace) trace.measure('commit', commit)
    else commit()
    return result
  } catch (error) {
    if (project?.published) throw new Fault('INDEX_PENDING', 4, project.published)
    if (error instanceof Fault) throw error
    if (isSqliteBusy(error)) throw new Fault('BUSY', 4)
    throw new Fault('STORE_ERROR', 4)
  } finally {
    project?.close()
  }
}

export function withProject<T>(binding: Binding, action: (p: Project) => T, rebuild: Rescan = false,
  trace?: import('../diagnostics/timing.js').Timing, busyTimeoutMs = 2000): T {
  let project: Project | undefined
  try {
    const open = () => new Project(binding)
    const opened = project = trace ? trace.measure('open', open) : open()
    const sync = () => opened.sync(rebuild, busyTimeoutMs)
    if (trace) trace.measure('reconcile', sync)
    else sync()
    const result = trace ? trace.measure('service', () => action(opened)) : action(opened)
    const commit = () => opened.commit()
    if (trace) trace.measure('commit', commit)
    else commit()
    return result
  } catch (error) {
    if (project?.published) throw new Fault('INDEX_PENDING', 4, project.published)
    if (error instanceof Fault) throw error
    if (isSqliteBusy(error)) throw new Fault('BUSY', 4)
    throw new Fault('STORE_ERROR', 4)
  } finally {
    project?.close()
  }
}
