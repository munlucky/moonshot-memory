import { DatabaseSync } from 'node:sqlite'
import { join, posix } from 'node:path'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, lstatSync, unlinkSync } from 'node:fs'
import { Fault, hash, inputDigest, requireThat, schema, type RecordV1 } from '../domain/records.js'
import { home, type Binding } from './bindings.js'
import { stage } from './files.js'

const ddl = readFileSync(new URL('../../docs/sot/index.sql', import.meta.url), 'utf8')
const folders = {evidence:'evidence', handoff:'handoffs', closure:'closures', note:'notes', wiki:'wiki',relay_snapshot:'relay'}
const extension = (folder: string) => folder === 'wiki' ? '.md' : '.json'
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
type Entry = {record: RecordV1, digest: string}

export class Project {
  readonly root: string
  readonly db: DatabaseSync
  readonly entries = new Map<string, Entry>()
  readonly diagnostics: string[] = []
  readonly superseded = new Set<string>()
  published?: string

  constructor(readonly binding: Binding) {
    this.root = join(home(), 'projects', binding.project_id)
    for (const dir of [join(home(), 'projects'), this.root,
      ...Object.values(folders).map(f => join(this.root, f))]) {
      if (!existsSync(dir)) mkdirSync(dir, {recursive: true, mode: 0o700})
      requireThat(lstatSync(dir).isDirectory(), 'INVALID_STORE', 4)
    }
    const path = join(this.root, 'index.sqlite')
    if (existsSync(path)) requireThat(lstatSync(path).isFile(), 'INVALID_STORE', 4)
    this.db = new DatabaseSync(path)
  }

  sync(rebuild: boolean) {
    const db = this.db
    db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON')
    // Concurrent first opens can fail the WAL lock upgrade immediately, bypassing busy_timeout.
    const deadline = performance.now() + 2000
    for (;;) {
      try {
        db.exec('PRAGMA journal_mode=WAL')
        break
      } catch (error) {
        const remaining = Math.floor(deadline - performance.now())
        if ((error as {errcode?:number}).errcode !== 5 || remaining <= 0) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(10,remaining))
        db.exec('PRAGMA busy_timeout=' + remaining)
      }
    }
    db.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE')
    const version = db.prepare('PRAGMA user_version').get()!.user_version
    requireThat(version === 0 || version === 1, 'VERSION_CONFLICT', 3)
    if (version === 0) db.exec(ddl)
    this.scan(rebuild)
  }

  private scan(rebuild: boolean) {
    const db = this.db
    this.entries.clear()
    this.superseded.clear()
    this.diagnostics.length = 0
    const rows = db.prepare('SELECT id,digest,relative_path,rid FROM docs').all()
    const old = new Map(rows.map(r => [r.id, r.digest]))
    for (const folder of Object.values(folders)) {
      for (const file of readdirSync(join(this.root, folder), {withFileTypes: true})) {
        if (!file.name.endsWith(extension(folder))) continue
        const path = posix.join(folder, file.name)
        let entry: Entry
        try {
          requireThat(file.isFile())
          const bytes = readFileSync(join(this.root, path))
          const record = decode(folder, new TextDecoder('utf8', {fatal: true}).decode(bytes))
          const digest = hash(bytes)
          requireThat(pathOf(record) === path && record.project_id === this.binding.project_id)
          requireThat(!old.has(record.id) || old.get(record.id) === digest)
          entry = {record, digest}
        } catch {
          this.diagnostics.push(path)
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
        if (!this.diagnostics.includes(String(row.relative_path))) remove.run(row.rid!)
      }
      for (const entry of this.entries.values()) this.index(entry)
    }
  }

  deleteRecord(id: string, confirm?: string) {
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

  private index({record: r, digest}: Entry) {
    const result = this.db.prepare(`INSERT INTO docs
      (id,kind,task_id,run_id,session_id,recorded_at,digest,relative_path,review)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(r.id, r.kind, r.task_id, 'run_id' in r ? r.run_id : null,
        r.session_id ?? null, r.recorded_at, digest, pathOf(r), this.review(r))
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
        (r.kind === 'wiki' ? r.body : r.summary).normalize())
  }

  save(record: RecordV1) {
    schema.parse(record)
    requireThat(record.project_id === this.binding.project_id)
    const path = join(this.root, pathOf(record))
    requireThat(!existsSync(path), 'CONFLICT', 3)
    const data = encode(record)
    renameSync(stage(path, data), path)
    this.published = record.id
    const entry = {record, digest: hash(data)}
    this.index(entry)
    this.entries.set(record.id, entry)
  }
}

export function withProject<T>(binding: Binding, action: (p: Project) => T, rebuild = false,
  trace?: import('../diagnostics/timing.js').Timing): T {
  let project: Project | undefined
  try {
    const open = () => new Project(binding)
    const opened = project = trace ? trace.measure('open', open) : open()
    const sync = () => opened.sync(rebuild)
    if (trace) trace.measure('reconcile', sync)
    else sync()
    const result = trace ? trace.measure('service', () => action(opened)) : action(opened)
    const commit = () => opened.db.exec('COMMIT')
    if (trace) trace.measure('commit', commit)
    else commit()
    return result
  } catch (error) {
    if (project?.published) throw new Fault('INDEX_PENDING', 4, project.published)
    if (error instanceof Fault) throw error
    if ((error as {errcode?: number}).errcode === 5) throw new Fault('BUSY', 4)
    throw new Fault('STORE_ERROR', 4)
  } finally {
    project?.db.close()
  }
}
