import { DatabaseSync } from 'node:sqlite'
import { join, posix } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, lstatSync, unlinkSync, open, openSync, closeSync, fstatSync, constants } from 'node:fs'
import { type Context, sessionKey, Fault, hash, inputDigest, requireThat, schema, type RecordV1 } from '../domain/records.js'
import { home, type Binding } from './bindings.js'
import { replaceFile, stage } from './files.js'
import { keepDeletion } from './remote-config.js'
import { folders, extension, stamp, fingerprint, directoryMark, directoryMarks, saveMarks, changedFolders, RecallDrift } from './recall-catalog.js'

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
export function decode(folder: string, data: string) {
  if (folder !== 'wiki') return schema.parse(JSON.parse(data))
  const parts = /^---\n([^\n]+)\n---\n([\s\S]+)\n$/.exec(data)
  requireThat(parts)
  return schema.parse({...JSON.parse(parts[1]!),body:parts[2]})
}
export type Entry = {record: RecordV1, digest: string}

// SQL rows are derived data. Only a canonical record path and a regular file may
// be hydrated; the same open file supplies both the checksum and decoded body.
function sourceFile(root: string, relativePath: string) {
  const [folder,file,...rest] = relativePath.split('/')
  if (!folder || !file || rest.length || !Object.values(folders).some(x=>x===folder) ||
      !/^[0-9a-f-]{36}\.(json|md)$/.test(file) || !file.endsWith(extension(folder))) throw new RecallDrift()
  const dir = join(root,folder)
  if (!lstatSync(dir).isDirectory()) throw new RecallDrift()
  const path = join(dir,file)
  const mark = stamp(path)
  const extra = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0)|(constants.O_NONBLOCK ?? 0)
  return {path,folder,mark,flags:constants.O_RDONLY|extra}
}

export function verifySource(root: string, projectId: string, relativePath: string, expected?: string): Entry {
  const file = sourceFile(root, relativePath)
  return verifyOpen(file,openSync(file.path,file.flags),projectId,relativePath,expected)
}

function verifyOpen({path,folder,mark}:ReturnType<typeof sourceFile>, fd:number, projectId:string, relativePath:string, expected?:string):Entry {
  try {
    const bytes = readFileSync(fd)
    // The opened file is the one that was looked at, and it did not change while it was read.
    const now = fstatSync(fd,{bigint:true})
    if (!now.isFile() || fingerprint(now)!==mark) throw new RecallDrift()
    const digest = hash(bytes)
    if (expected!==undefined && digest!==expected) throw new RecallDrift()
    const record = decode(folder,new TextDecoder('utf8',{fatal:true}).decode(bytes))
    if (pathOf(record)!==relativePath || record.project_id!==projectId) throw new RecallDrift()
    return {record,digest}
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

export class Project {
  readonly root: string
  readonly db: DatabaseSync
  readonly entries = new Entries()
  readonly superseded = new Superseded()
  private readonly problems: string[] = []
  // Only a full scan knows every damaged file.
  get diagnostics() {
    this.entries.source?.all()
    return this.problems
  }
  published?: string

  constructor(readonly binding: Binding, readOnly = false) {
    this.root = join(home(), 'projects', binding.project_id)
    this.checkFolders(readOnly)
    const path = join(this.root, 'index.sqlite')
    if (existsSync(path)) requireThat(lstatSync(path).isFile(), 'INVALID_STORE', 4)
    this.key = (readOnly ? 'r' : 'w')+path
    const kept = idle.get(this.key)
    idle.delete(this.key)
    if (kept && kept.file===identityOf(path)) this.db = kept.db
    else {
      kept?.db.close()
      this.db = new DatabaseSync(path,{readOnly})
    }
  }

  checkFolders(readOnly = true) {
    for (const dir of [join(home(), 'projects'), this.root,
      ...Object.values(folders).map(f => join(this.root, f))]) {
      if (!readOnly && !existsSync(dir)) mkdirSync(dir, {recursive: true, mode: 0o700})
      requireThat(lstatSync(dir).isDirectory(), 'INVALID_STORE', 4)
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
    db.exec(`PRAGMA busy_timeout=${timeout}; PRAGMA foreign_keys=ON`)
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
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_dirs'").get() || !currentSearchFormat(db)) return false
      // One row per indexed text, without reading the texts.
      const coverage = db.prepare('SELECT (SELECT count(*) FROM docs) AS docs, (SELECT count(*) FROM search_docsize) AS searchable').get()!
      if (coverage.docs !== coverage.searchable) return false
      const marks = directoryMarks(this.root)
      if (changedFolders(db, this.root).length) return false
      this.marks = marks
    } catch (error) {
      if (error instanceof RecallDrift) return false
      throw error
    }
    db.exec('DROP TABLE IF EXISTS recall_files_v1')
    const doc = db.prepare('SELECT relative_path, digest FROM docs WHERE id=?')
    const replaced = db.prepare("SELECT 1 FROM refs WHERE relation='supersedes' AND dst=?")
    const all = () => this.scan(false)
    this.entries.source = {all, find: id => {
      const row = doc.get(id)
      if (!row) return undefined
      try {
        const entry = verifySource(this.root, this.binding.project_id, String(row.relative_path), String(row.digest))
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

  private scan(rebuild: boolean) {
    const db = this.db
    // Upgrade the disposable index in the same transaction as the source rebuild.
    if (!currentSearchFormat(db)) {
      ensureCheckHistory(db)
      rebuild = true
    }
    this.entries.source = this.superseded.source = undefined
    this.entries.clear()
    this.superseded.clear()
    this.problems.length = 0
    const marks = directoryMarks(this.root)
    const rows = db.prepare('SELECT id,digest,relative_path,rid FROM docs').all()
    const old = new Map(rows.map(r => [r.id, r.digest]))
    for (const folder of Object.values(folders)) {
      for (const file of readdirSync(join(this.root, folder), {withFileTypes: true})) {
        if (!file.name.endsWith(extension(folder))) continue
        const path = posix.join(folder, file.name)
        let entry: Entry
        try {
          requireThat(file.isFile())
          const absolute = join(this.root,path)
          const bytes = readFileSync(absolute)
          const record = decode(folder, new TextDecoder('utf8', {fatal: true}).decode(bytes))
          const digest = hash(bytes)
          requireThat(pathOf(record) === path && record.project_id === this.binding.project_id)
          requireThat(!old.has(record.id) || old.get(record.id) === digest)
          entry = {record, digest}
        } catch {
          this.problems.push(path)
          continue
        }
        this.entries.set(entry.record.id, entry)
        if (entry.record.kind === 'wiki') {
          for (const ref of entry.record.refs) if (ref.relation === 'supersedes') this.superseded.add(ref.dst)
        }
      }
    }
    const indexed = db.prepare('SELECT count(*) n FROM docs JOIN search ON docs.rid=search.rowid').get()!.n
    if (rebuild || indexed !== this.entries.size || old.size !== this.entries.size ||
        [...this.entries.keys()].some(id => !old.has(id))) {
      db.exec('DELETE FROM search; DELETE FROM refs')
      // Preserve the last known digest for damaged files across restarts.
      // No body or outgoing reference from these rows remains searchable.
      const remove = db.prepare('DELETE FROM docs WHERE rid=?')
      for (const row of rows) {
        if (!this.problems.includes(String(row.relative_path))) remove.run(row.rid!)
      }
      const linked = new Set<string>()
      for (const entry of this.entries.values()) {
        this.index(entry)
        this.collectTopics(entry.record,linked)
      }
      this.refreshTopics(linked)
      saveSearchFormat(db)
    }
    db.exec('DROP TABLE IF EXISTS recall_files_v1')
    if (this.problems.length || [...marks].some(([folder,mark])=>directoryMark(this.root,folder)!==mark)) {
      db.exec('DROP TABLE IF EXISTS source_dirs')
      this.marks = undefined
    } else {
      this.marks = marks
    }
  }

  private marks?: Map<string,string>

  // True once every record was read. Rows chosen from the index before that may name a damaged record.
  get whole() { return !this.entries.source }

  commit() {
    if (this.marks) saveMarks(this.db,this.marks)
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
      for (const file of readdirSync(join(this.root,folder),{withFileTypes:true})) {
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

  applyRecallDelta(removed: string[], reads: Entry[]) {
    const db = this.db
    const lookup = db.prepare('SELECT id,rid FROM docs WHERE relative_path=?')
    const outgoing = db.prepare("SELECT dst FROM refs WHERE src=? AND relation='supersedes'")
    const deleteText = db.prepare('DELETE FROM search WHERE rowid=?')
    const deleteDoc = db.prepare('DELETE FROM docs WHERE rid=?')
    const affected = new Set<string>()
    const linked = new Set<string>()
    const evidence = db.prepare("SELECT dst FROM refs WHERE src=? AND relation='evidence'")
    for (const path of removed) {
      const row = lookup.get(path)
      if (!row) throw new RecallDrift()
      for (const ref of outgoing.all(String(row.id))) affected.add(String(ref.dst))
      for (const ref of evidence.all(String(row.id))) linked.add(String(ref.dst))
      deleteText.run(row.rid!)
      deleteDoc.run(row.rid!)
    }
    for (const entry of reads) {
      if (entry.record.kind==='wiki') {
        affected.add(entry.record.id)
        for (const ref of entry.record.refs) if (ref.relation==='supersedes') affected.add(ref.dst)
      }
      this.index(entry)
      this.collectTopics(entry.record,linked)
      if (entry.record.kind==='evidence') linked.add(entry.record.id)
    }
    const refresh = db.prepare("UPDATE docs SET review=CASE WHEN EXISTS(SELECT 1 FROM refs WHERE relation='supersedes' AND dst=docs.id) THEN 'superseded' ELSE 'approved' END WHERE kind='wiki' AND id=?")
    for (const id of affected) {
      refresh.run(id)
      for (const ref of evidence.all(id)) linked.add(String(ref.dst))
    }
    this.refreshTopics(linked)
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

  private collectTopics(r:RecordV1, ids:Set<string>) {
    if (r.kind!=='wiki' && r.kind!=='handoff') return
    for (const ref of r.refs) {
      if (ref.relation==='evidence' && r.topics) ids.add(ref.dst)
      if (ref.relation==='supersedes') {
        for (const row of this.db.prepare("SELECT dst FROM refs WHERE src=? AND relation='evidence'").all(ref.dst))
          ids.add(String(row.dst))
      }
    }
  }

  // Delta reconciliation has no in-memory catalogue. Hydrate only affected sources.
  private refreshTopics(ids:Set<string>) {
    if (!ids.size) return
    const lazy = !this.whole
    const source = this.db.prepare("SELECT rid,id,relative_path,digest FROM docs WHERE id=? AND kind='evidence'")
    const contributors = this.db.prepare(`SELECT d.id,d.relative_path,d.digest FROM refs r JOIN docs d ON d.id=r.src
      WHERE r.dst=? AND r.relation='evidence' AND r.expected_digest=?
      AND (d.kind='handoff' OR (d.kind='wiki' AND d.review='approved')) ORDER BY d.id`)
    const update = this.db.prepare('UPDATE search SET body=? WHERE rowid=?')
    const load = (row:Record<string,unknown>) =>
      this.entries.get(String(row.id)) ?? (lazy && this.whole ? undefined : verifySource(this.root,this.binding.project_id,String(row.relative_path),String(row.digest)))
    for (const id of ids) {
      const row = source.get(id)
      if (!row || this.problems.includes(String(row.relative_path))) continue
      const record = load(row)?.record
      // A damaged source was found on the way. The full scan that followed has refreshed every topic.
      if (!record) return
      const terms = new Set('topics' in record ? record.topics : [])
      for (const link of contributors.all(id,row.digest!)) {
        const r = load(link)?.record
        if (!r) return
        if ('topics' in r) for (const topic of r.topics ?? []) terms.add(topic)
      }
      update.run(searchBody(record,[...terms]),row.rid!)
    }
  }

  private index({record: r, digest}: Entry) {
    const result = this.db.prepare(`INSERT INTO docs
      (id,kind,task_id,run_id,session_id,recorded_at,digest,relative_path,review,check_label_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(r.id, r.kind, r.task_id, 'run_id' in r ? r.run_id : null,
        sessionKey(r) ?? null, r.recorded_at, digest, pathOf(r), this.review(r),
        r.kind==='evidence' && r.source==='check' ? hash(r.label.normalize()) : null)
    for (const ref of r.refs) {
      this.db.prepare('INSERT INTO refs VALUES (?,?,?,?)')
        .run(r.id, ref.relation, ref.dst, ref.expected_digest ?? null)
      if (ref.relation === 'supersedes') {
        this.superseded.add(ref.dst)
        this.db.prepare("UPDATE docs SET review='superseded' WHERE id=? AND kind='wiki'").run(ref.dst)
      }
    }
    this.db.prepare('INSERT INTO search(rowid,title,body) VALUES (?,?,?)')
      .run(result.lastInsertRowid, (r.kind === 'evidence' ? r.label : r.kind === 'wiki' ? r.title : '').normalize(),
        searchBody(r,'topics' in r ? r.topics ?? [] : []))
  }

  requireFreshEvent({event}:Context, kind?: RecordV1['kind']) {
    if (event) {
      // Records of one event share the session in the index.
      const rows = this.db.prepare("SELECT id FROM docs WHERE session_id=? AND kind<>'wiki'").all(JSON.stringify([event.host,event.session_id]))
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
    replaceFile(stage(path, data), path)
    this.published = record.id
    const folder = folders[record.kind]
    this.marks?.set(folder,directoryMark(this.root,folder))
    const entry = {record, digest: hash(data)}
    this.index(entry)
    this.entries.set(record.id, entry)
    const linked = new Set<string>()
    this.collectTopics(record,linked)
    if (record.kind==='evidence' && this.db.prepare("SELECT 1 FROM refs WHERE dst=? AND relation='evidence'").get(record.id))
      linked.add(record.id)
    this.refreshTopics(linked)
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

  for (const folder of Object.values(folders)) {
    const stat = lstatSync(join(root, folder), { throwIfNoEntry: false })
    if (!stat || !stat.isDirectory()) return { index_state: 'stale' }
  }

  let reader: Project | undefined
  try {
    const open = () => new Project(binding, true)
    reader = trace ? trace.measure('open', open) : open()
    const opened = reader
    const probe = (): IndexHealth => {
      opened.db.exec('PRAGMA busy_timeout=2000; BEGIN')
      const version = opened.db.prepare('PRAGMA user_version').get()?.user_version
      if (version === 0) return hasAnySourceFiles(root) ? 'recovery_required' : 'empty'
      requireThat(version === 1, 'VERSION_CONFLICT', 3)

      const coverage = opened.db
        .prepare('SELECT (SELECT count(*) FROM docs) AS docs, (SELECT count(*) FROM search) AS searchable')
        .get()!
      if (coverage.docs !== coverage.searchable) return 'stale'
      if (Number(coverage.docs) > 0 && !currentSearchFormat(opened.db)) return 'stale'

      const hasTable = (name: string) =>
        !!opened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)

      if (hasTable('source_dirs')) {
        if (changedFolders(opened.db, opened.root).length > 0) return 'stale'
      } else if (Number(coverage.docs) > 0 || hasV1RecordFiles(root)) {
        return 'stale'
      }

      const segCount = hasTable('session_segments')
        ? Number(opened.db.prepare('SELECT count(*) n FROM session_segments').get()!.n)
        : 0
      if (segCount === 0 && hasSessionSegmentFiles(root)) return 'stale'

      const epCount = hasTable('episodes')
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

// Only opens overlap. Every descriptor is checked and closed even if another file fails.
// Consume results in catalogue order so the first error and the order of records stay the same.
export async function verifyRows(p:Project, rows:SourceRow[], accept:(row:SourceRow,entry:Entry)=>void) {
  for (let i=0; i<rows.length; i+=16) {
    const batch = rows.slice(i,i+16)
    const results = await Promise.allSettled(batch.map(row=>new Promise<Entry>((resolve,reject)=>{
      const path = String(row.relative_path)
      const file = sourceFile(p.root,path)
      open(file.path,file.flags,(error,fd)=>{
        if (error) return reject(error)
        try { resolve(verifyOpen(file,fd,p.binding.project_id,path,String(row.digest))) }
        catch (err) { reject(err) }
      })
    })))
    for (const [j,result] of results.entries()) {
      if (result.status==='rejected') throw result.reason
      const row = batch[j]!
      if (result.value.record.id!==row.id) throw new RecallDrift()
      accept(row,result.value)
    }
  }
}

export async function withSnapshot<T>(binding:Binding, action:(p:Project)=>T, trace?:Timing):Promise<ReadOnlyProjectResult<T>> {
  const p = openSnapshot(binding,trace)
  if (!(p instanceof Project)) return p
  const load = () => verifyRows(p,snapshotRows(p),(row,entry)=>include(p,row,entry))
  try {
    try {
      await (trace ? trace.measureAsync('reconcile',load) : load())
    } catch (error) { return unavailable(error) }
    return {index_state:'ready', result:trace ? trace.measure('service',()=>action(p)) : action(p)}
  } finally { p.close() }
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
