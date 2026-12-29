import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { claimTokens, normalizeClaim, reviewTerms } from '../domain/claim-text.js'
import { hash, type RecordV1 } from '../domain/records.js'
import { safeText } from '../domain/screen.js'

const SEAL_FORMAT = 6
const HANGUL = /[ㄱ-ㆎ가-힣]/

const stmtCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>()
export function cachedStmt(db: DatabaseSync, sql: string): StatementSync {
  let map = stmtCache.get(db)
  if (!map) {
    map = new Map()
    stmtCache.set(db, map)
  }
  let s = map.get(sql)
  if (!s) {
    s = db.prepare(sql)
    map.set(sql, s)
  }
  return s
}

export function clearStmtCache(db: DatabaseSync) {
  stmtCache.delete(db)
}

const GUARD_TRIGGERS = [
  ['trg_seal_docs_i', 'AFTER INSERT ON docs'],
  ['trg_seal_docs_u', 'AFTER UPDATE ON docs'],
  ['trg_seal_docs_d', 'AFTER DELETE ON docs'],
  ['trg_seal_refs_i', 'AFTER INSERT ON refs'],
  ['trg_seal_refs_u', 'AFTER UPDATE ON refs'],
  ['trg_seal_refs_d', 'AFTER DELETE ON refs'],
  ['trg_seal_sdirs_i', 'AFTER INSERT ON source_dirs'],
  ['trg_seal_sdirs_u', 'AFTER UPDATE ON source_dirs'],
  ['trg_seal_sdirs_d', 'AFTER DELETE ON source_dirs'],
  ['trg_seal_wclaim_i', 'AFTER INSERT ON wiki_claims'],
  ['trg_seal_wclaim_u', 'AFTER UPDATE ON wiki_claims'],
  ['trg_seal_wclaim_d', 'AFTER DELETE ON wiki_claims'],
  ['trg_seal_nmeta_i', 'AFTER INSERT ON note_meta'],
  ['trg_seal_nmeta_u', 'AFTER UPDATE ON note_meta'],
  ['trg_seal_nmeta_d', 'AFTER DELETE ON note_meta'],
  ['trg_seal_rmeta_i', 'AFTER INSERT ON record_meta'],
  ['trg_seal_rmeta_u', 'AFTER UPDATE ON record_meta'],
  ['trg_seal_rmeta_d', 'AFTER DELETE ON record_meta'],
  ['trg_seal_emeta_i', 'AFTER INSERT ON evidence_meta'],
  ['trg_seal_emeta_u', 'AFTER UPDATE ON evidence_meta'],
  ['trg_seal_emeta_d', 'AFTER DELETE ON evidence_meta'],
  ['trg_seal_rtok_i', 'AFTER INSERT ON review_tokens'],
  ['trg_seal_rtok_u', 'AFTER UPDATE ON review_tokens'],
  ['trg_seal_rtok_d', 'AFTER DELETE ON review_tokens'],
  ['trg_seal_ctok_i', 'AFTER INSERT ON claim_tokens'],
  ['trg_seal_ctok_u', 'AFTER UPDATE ON claim_tokens'],
  ['trg_seal_ctok_d', 'AFTER DELETE ON claim_tokens'],
  ['trg_seal_lstats_i', 'AFTER INSERT ON layer_stats'],
  ['trg_seal_lstats_u', 'AFTER UPDATE ON layer_stats'],
  ['trg_seal_lstats_d', 'AFTER DELETE ON layer_stats'],
  ['trg_seal_fmarks_i', 'AFTER INSERT ON file_marks'],
  ['trg_seal_fmarks_u', 'AFTER UPDATE ON file_marks'],
  ['trg_seal_fmarks_d', 'AFTER DELETE ON file_marks']
] as const

const GUARD_TRIGGER_SQL = `SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN (${GUARD_TRIGGERS.map(([name]) => `'${name}'`).join(',')})`

const DROP_DERIVED_TABLES_DDL = `
DROP TABLE IF EXISTS index_seal;
DROP TABLE IF EXISTS wiki_claims;
DROP TABLE IF EXISTS note_meta;
DROP TABLE IF EXISTS record_meta;
DROP TABLE IF EXISTS evidence_meta;
DROP TABLE IF EXISTS review_tokens;
DROP TABLE IF EXISTS claim_tokens;
DROP TABLE IF EXISTS layer_stats;
DROP TABLE IF EXISTS file_marks;
`

const TABLES_DDL = `
CREATE TABLE IF NOT EXISTS source_dirs(folder TEXT PRIMARY KEY,mark TEXT NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS index_seal (
  id INTEGER PRIMARY KEY CHECK(id=1),
  sealed INTEGER NOT NULL,
  format INTEGER NOT NULL,
  search_avg BLOB NOT NULL,
  sealed_at_ns TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS wiki_claims (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  claim_hash TEXT NOT NULL,
  is_stated INTEGER NOT NULL,
  supersedes_id TEXT,
  recorded_at TEXT NOT NULL,
  body TEXT NOT NULL,
  safe_text TEXT NOT NULL,
  proposal_id TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS note_meta (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  category TEXT NOT NULL,
  basis TEXT NOT NULL,
  claim_hash TEXT NOT NULL,
  target_id TEXT,
  recorded_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS record_meta (
  rid INTEGER PRIMARY KEY,
  summary TEXT NOT NULL,
  has_ko INTEGER NOT NULL,
  title_hash TEXT,
  doc_tokens INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS evidence_meta (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  observed TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  env_digest TEXT,
  watched_json TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS review_tokens (
  token TEXT NOT NULL,
  rid INTEGER NOT NULL,
  PRIMARY KEY(token, rid)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS claim_tokens (
  token TEXT NOT NULL,
  rid INTEGER NOT NULL,
  PRIMARY KEY(token, rid)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS layer_stats (
  layer TEXT PRIMARY KEY,
  rows INTEGER NOT NULL,
  tokens INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS file_marks (
  id TEXT PRIMARY KEY,
  mark TEXT NOT NULL
) STRICT;
`

const SECONDARY_INDEXES_DDL = `
CREATE INDEX IF NOT EXISTS wiki_claims_hash ON wiki_claims(claim_hash);
CREATE INDEX IF NOT EXISTS wiki_claims_task ON wiki_claims(task_id, claim_hash);
CREATE INDEX IF NOT EXISTS wiki_claims_stated ON wiki_claims(is_stated, recorded_at DESC, id);
CREATE INDEX IF NOT EXISTS wiki_claims_type ON wiki_claims(type, recorded_at DESC, id);
CREATE INDEX IF NOT EXISTS wiki_claims_proposal ON wiki_claims(proposal_id) WHERE proposal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS note_meta_task ON note_meta(task_id, claim_hash);
CREATE INDEX IF NOT EXISTS review_tokens_rid ON review_tokens(rid);
CREATE INDEX IF NOT EXISTS claim_tokens_rid ON claim_tokens(rid);
CREATE INDEX IF NOT EXISTS record_meta_title_hash ON record_meta(title_hash) WHERE title_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS docs_kind_review ON docs(kind, review, recorded_at DESC, id);
CREATE INDEX IF NOT EXISTS docs_visible_recent ON docs(recorded_at DESC, id DESC) WHERE kind='evidence' OR (kind='wiki' AND review='approved');
`

const CORE_SECONDARY_DROP_DDL = `
DROP INDEX IF EXISTS check_history;
DROP INDEX IF EXISTS task_scope;
DROP INDEX IF EXISTS event_window;
DROP INDEX IF EXISTS incoming;
DROP INDEX IF EXISTS by_kind_run;
DROP INDEX IF EXISTS docs_kind_review;
DROP INDEX IF EXISTS docs_visible_recent;
`

const CORE_SECONDARY_CREATE_DDL = `
CREATE INDEX IF NOT EXISTS check_history ON docs(task_id,check_label_hash,recorded_at DESC) WHERE check_label_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_scope ON docs(task_id,run_id,kind);
CREATE INDEX IF NOT EXISTS event_window ON docs(session_id,recorded_at,id);
CREATE INDEX IF NOT EXISTS incoming ON refs(dst,relation);
CREATE INDEX IF NOT EXISTS by_kind_run ON docs(kind,run_id,recorded_at);
`

const CREATE_TRIGGERS_DDL = GUARD_TRIGGERS.map(([name, evt]) =>
  `CREATE TRIGGER IF NOT EXISTS ${name} ${evt} WHEN EXISTS(SELECT 1 FROM index_seal WHERE id=1 AND sealed=1) BEGIN UPDATE index_seal SET sealed=0 WHERE id=1; END;`
).join('\n')

const DROP_TRIGGERS_DDL = GUARD_TRIGGERS.map(([name]) =>
  `DROP TRIGGER IF EXISTS ${name};`
).join('\n')

export function beginBulkDerivedRebuild(db: DatabaseSync) {
  db.exec(DROP_TRIGGERS_DDL)
  db.exec(DROP_DERIVED_TABLES_DDL)
  db.exec(CORE_SECONDARY_DROP_DDL)
  db.exec(TABLES_DDL)
  clearStmtCache(db)
}

export function finishBulkDerivedRebuild(db: DatabaseSync, stmts: BulkDerivedStatements) {
  populateDocTokensAndLayerStats(db, stmts.insertRecordMeta)
  for (const s of Object.values(stmts)) if (s instanceof BulkInsert) s.flush()
  db.exec(CORE_SECONDARY_CREATE_DDL)
  db.exec(SECONDARY_INDEXES_DDL)
  db.exec(CREATE_TRIGGERS_DDL)
  clearStmtCache(db)
}

// Prepare one statement for many rows. A row costs only its bindings and b-tree insert.
// Rows stay in run() order, so contents are the same as with one statement per row.
export class BulkInsert {
  readonly rows: SQLInputValue[][] = []
  constructor(private readonly db: DatabaseSync, private readonly into: string, private readonly width: number) {}
  run(...row: SQLInputValue[]) { this.rows.push(row) }
  flush() {
    const { rows, width } = this
    const tuple = '(' + Array(width).fill('?').join(',') + ')'
    const prepare = (n: number) => this.db.prepare('INSERT INTO ' + this.into + ' VALUES ' + Array(n).fill(tuple).join(','))
    const chunk = Math.max(1, Math.floor(BULK_PARAMETERS / width))
    let stmt: StatementSync | undefined
    for (let i = 0; i < rows.length; i += chunk) {
      const part = rows.slice(i, i + chunk)
      if (part.length === chunk) (stmt ??= prepare(chunk)).run(...part.flat())
      else prepare(part.length).run(...part.flat())
    }
    rows.length = 0
  }
}
const BULK_PARAMETERS = 400

// Every body has its final topics before it is inserted, so each length is read once
// and record_meta is written once.
function populateDocTokensAndLayerStats(db: DatabaseSync, meta: BulkInsert) {
  db.exec('DELETE FROM layer_stats')
  const rows = db.prepare(`SELECT d.rid, d.kind, d.review, s.sz
    FROM docs d CROSS JOIN search_docsize s ON s.id=d.rid
    WHERE d.kind IN ('evidence','wiki','note')`).all() as
    Array<{ rid: number, kind: string, review: string, sz: Uint8Array }>
  const metaOf = new Map(meta.rows.map(row => [row[0], row]))
  const stats = {
    evidence: { rows: 0, tokens: 0 },
    wiki_approved: { rows: 0, tokens: 0 },
    wiki_all: { rows: 0, tokens: 0 }
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const tok = docsizeTokens(row.sz)
    const target = metaOf.get(row.rid)
    if (target) target[4] = tok
    if (row.kind === 'evidence') {
      stats.evidence.rows++
      stats.evidence.tokens += tok
    } else if (row.kind === 'wiki' && (row.review === 'approved' || row.review === 'superseded')) {
      stats.wiki_all.rows++
      stats.wiki_all.tokens += tok
      if (row.review === 'approved') {
        stats.wiki_approved.rows++
        stats.wiki_approved.tokens += tok
      }
    }
  }
  const ins = db.prepare('INSERT INTO layer_stats(layer, rows, tokens) VALUES (?,?,?)')
  ins.run('evidence', stats.evidence.rows, stats.evidence.tokens)
  ins.run('wiki_approved', stats.wiki_approved.rows, stats.wiki_approved.tokens)
  ins.run('wiki_all', stats.wiki_all.rows, stats.wiki_all.tokens)
}

export function docsizeTokens(blob: Uint8Array): number {
  let sum = 0
  let value = 0
  for (let i = 0; i < blob.length; i++) {
    const byte = blob[i]!
    value = value * 128 + (byte & 127)
    if (byte < 128) {
      sum += value
      value = 0
    }
  }
  return sum
}

function searchAvgBlob(db: DatabaseSync): Uint8Array {
  const row = cachedStmt(db, 'SELECT block FROM search_data WHERE id=1').get() as { block?: Uint8Array } | undefined
  return row?.block ? new Uint8Array(row.block) : new Uint8Array(0)
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function hasAllGuardTriggers(db: DatabaseSync): boolean {
  const row = cachedStmt(db, GUARD_TRIGGER_SQL).get() as { n?: number } | undefined
  return Number(row?.n ?? 0) === GUARD_TRIGGERS.length
}

export type SealState = { sealed: true, sealedAtNs: bigint } | { sealed: false }

export function readSealState(db: DatabaseSync): SealState {
  try {
    const row = cachedStmt(db, 'SELECT sealed, format, search_avg, sealed_at_ns FROM index_seal WHERE id=1').get() as
      { sealed?: number, format?: number, search_avg?: Uint8Array, sealed_at_ns?: string } | undefined
    if (!row || row.sealed !== 1 || row.format !== SEAL_FORMAT || !(row.search_avg instanceof Uint8Array) || typeof row.sealed_at_ns !== 'string') {
      return { sealed: false }
    }
    if (!hasAllGuardTriggers(db)) return { sealed: false }
    const hasRefs = cachedStmt(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='refs'").get()
    if (!hasRefs) return { sealed: false }
    const liveAvg = searchAvgBlob(db)
    if (!bytesEqual(row.search_avg, liveAvg)) return { sealed: false }
    return { sealed: true, sealedAtNs: BigInt(row.sealed_at_ns) }
  } catch {
    return { sealed: false }
  }
}

export function isIndexSealed(db: DatabaseSync): boolean {
  return readSealState(db).sealed
}

export function sealIndex(db: DatabaseSync) {
  if (!cachedStmt(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='refs'").get()) return
  if (!hasAllGuardTriggers(db)) return
  const avg = searchAvgBlob(db)
  const nowNs = String(BigInt(Date.now()) * 1_000_000n)
  cachedStmt(db, 'INSERT OR REPLACE INTO index_seal(id, sealed, format, search_avg, sealed_at_ns) VALUES (1, 1, ?, ?, ?)')
    .run(SEAL_FORMAT, avg, nowNs)
}

// Fast re-seal after a controlled p.save() inside an already-verified sealed transaction.
// Guard triggers stay active so any subsequent direct SQL tamper clears sealed back to 0.
export function refreshSealFast(db: DatabaseSync) {
  const avg = searchAvgBlob(db)
  const nowNs = String(BigInt(Date.now()) * 1_000_000n)
  cachedStmt(db, 'UPDATE index_seal SET sealed=1, search_avg=?, sealed_at_ns=? WHERE id=1 AND format=?')
    .run(avg, nowNs, SEAL_FORMAT)
}

export function unsealIndex(db: DatabaseSync) {
  if (!cachedStmt(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='index_seal'").get()) return
  cachedStmt(db, 'UPDATE index_seal SET sealed=0 WHERE id=1').run()
}

export function rebuildLayerStats(db: DatabaseSync) {
  db.exec('DELETE FROM layer_stats')
  const rows = db.prepare(`SELECT d.kind, d.review, s.sz, count(*) AS n
    FROM docs d CROSS JOIN search_docsize s ON s.id=d.rid
    WHERE d.kind='evidence' OR (d.kind='wiki' AND d.review IN ('approved','superseded'))
    GROUP BY d.kind, d.review, s.sz`).all() as Array<{ kind: string, review: string, sz: Uint8Array, n: number }>
  const stats = {
    evidence: { rows: 0, tokens: 0 },
    wiki_approved: { rows: 0, tokens: 0 },
    wiki_all: { rows: 0, tokens: 0 }
  }
  for (const row of rows) {
    const n = Number(row.n)
    const tok = n * docsizeTokens(row.sz)
    if (row.kind === 'evidence') {
      stats.evidence.rows += n
      stats.evidence.tokens += tok
    } else if (row.kind === 'wiki') {
      stats.wiki_all.rows += n
      stats.wiki_all.tokens += tok
      if (row.review === 'approved') {
        stats.wiki_approved.rows += n
        stats.wiki_approved.tokens += tok
      }
    }
  }
  const ins = db.prepare('INSERT INTO layer_stats(layer, rows, tokens) VALUES (?,?,?)')
  ins.run('evidence', stats.evidence.rows, stats.evidence.tokens)
  ins.run('wiki_approved', stats.wiki_approved.rows, stats.wiki_approved.tokens)
  ins.run('wiki_all', stats.wiki_all.rows, stats.wiki_all.tokens)
}

export function adjustEvidenceLayerTokens(db: DatabaseSync, tokenDelta: number) {
  if (!tokenDelta) return
  const changes = Number(cachedStmt(db, "UPDATE layer_stats SET tokens=tokens+? WHERE layer='evidence'").run(tokenDelta).changes)
  if (changes === 0) rebuildLayerStats(db)
}

export function adjustLayerStatsForSave(db: DatabaseSync, rid: number | bigint, r: RecordV1, newlySupersededIds: readonly string[] = []) {
  if (r.kind !== 'evidence' && r.kind !== 'wiki') return
  const szRow = cachedStmt(db, 'SELECT sz FROM search_docsize WHERE id=?').get(rid) as { sz?: Uint8Array } | undefined
  if (!szRow?.sz) { rebuildLayerStats(db); return }
  const tok = docsizeTokens(szRow.sz)
  const bump = cachedStmt(db, 'UPDATE layer_stats SET rows=rows+?, tokens=tokens+? WHERE layer=?')
  if (r.kind === 'evidence') {
    if (Number(bump.run(1, tok, 'evidence').changes) === 0) rebuildLayerStats(db)
  } else {
    const rev = cachedStmt(db, 'SELECT review FROM docs WHERE rid=?').get(rid) as { review?: string } | undefined
    if (rev?.review !== 'approved' && rev?.review !== 'superseded') return
    if (Number(bump.run(1, tok, 'wiki_all').changes) === 0) { rebuildLayerStats(db); return }
    if (rev.review === 'approved') {
      if (Number(bump.run(1, tok, 'wiki_approved').changes) === 0) { rebuildLayerStats(db); return }
    }
    if (newlySupersededIds.length) {
      const oldStmt = cachedStmt(db, `SELECT s.sz FROM docs d JOIN search_docsize s ON s.id=d.rid
        WHERE d.id=? AND d.kind='wiki'`)
      for (const supersededId of newlySupersededIds) {
        const old = oldStmt.get(supersededId) as { sz?: Uint8Array } | undefined
        if (!old?.sz) { rebuildLayerStats(db); return }
        if (Number(bump.run(-1, -docsizeTokens(old.sz), 'wiki_approved').changes) === 0) { rebuildLayerStats(db); return }
      }
    }
  }
}

export function readLayerStats(db: DatabaseSync, layer: 'evidence' | 'wiki_approved' | 'wiki_all') {
  const row = cachedStmt(db, 'SELECT rows, tokens FROM layer_stats WHERE layer=?').get(layer) as { rows?: number, tokens?: number } | undefined
  if (!row || !Number(row.rows)) return undefined
  const r = Number(row.rows)
  return { rows: r, average: Number(row.tokens) / r }
}

export type DerivedStatements = {
  insertWikiClaim: StatementSync
  insertNoteMeta: StatementSync
  insertRecordMeta: StatementSync
  insertEvidenceMeta: StatementSync
  insertReviewTok: StatementSync
  insertClaimTok: StatementSync
  insertFileMark: StatementSync
  deleteWikiClaim: StatementSync
  deleteNoteMeta: StatementSync
  deleteRecordMeta: StatementSync
  deleteEvidenceMeta: StatementSync
  deleteReviewTok: StatementSync
  deleteClaimTok: StatementSync
  deleteFileMark: StatementSync
}

type DerivedInserts = 'insertWikiClaim' | 'insertNoteMeta' | 'insertRecordMeta' | 'insertEvidenceMeta' |
  'insertReviewTok' | 'insertClaimTok' | 'insertFileMark'
export type BulkDerivedStatements = Record<DerivedInserts, BulkInsert>
export function bulkDerivedStatements(db: DatabaseSync): BulkDerivedStatements {
  return {
    insertWikiClaim: new BulkInsert(db, 'wiki_claims(id, task_id, type, claim_hash, is_stated, supersedes_id, recorded_at, body, safe_text, proposal_id)', 10),
    insertNoteMeta: new BulkInsert(db, 'note_meta(id, task_id, category, basis, claim_hash, target_id, recorded_at)', 7),
    insertRecordMeta: new BulkInsert(db, 'record_meta(rid, summary, has_ko, title_hash, doc_tokens)', 5),
    insertEvidenceMeta: new BulkInsert(db, 'evidence_meta(id, source, observed, observed_at, env_digest, watched_json)', 6),
    insertReviewTok: new BulkInsert(db, 'review_tokens(token, rid)', 2),
    insertClaimTok: new BulkInsert(db, 'claim_tokens(token, rid)', 2),
    insertFileMark: new BulkInsert(db, 'file_marks(id, mark)', 2)
  }
}

// A record needs only the few statements of its kind. Each is prepared when it is first used.
export function derivedStatements(db: DatabaseSync): DerivedStatements {
  const get = (sql: string) => cachedStmt(db, sql)
  return {
    get insertWikiClaim() { return get(`INSERT OR REPLACE INTO wiki_claims
      (id, task_id, type, claim_hash, is_stated, supersedes_id, recorded_at, body, safe_text, proposal_id) VALUES (?,?,?,?,?,?,?,?,?,?)`) },
    get insertNoteMeta() { return get(`INSERT OR REPLACE INTO note_meta
      (id, task_id, category, basis, claim_hash, target_id, recorded_at) VALUES (?,?,?,?,?,?,?)`) },
    get insertRecordMeta() { return get(`INSERT OR REPLACE INTO record_meta(rid, summary, has_ko, title_hash, doc_tokens) VALUES (?,?,?,?,?)`) },
    get insertEvidenceMeta() { return get(`INSERT OR REPLACE INTO evidence_meta
      (id, source, observed, observed_at, env_digest, watched_json) VALUES (?,?,?,?,?,?)`) },
    get insertReviewTok() { return get(`INSERT OR IGNORE INTO review_tokens(token, rid) VALUES (?,?)`) },
    get insertClaimTok() { return get(`INSERT OR IGNORE INTO claim_tokens(token, rid) VALUES (?,?)`) },
    get insertFileMark() { return get(`INSERT OR REPLACE INTO file_marks(id, mark) VALUES (?,?)`) },
    get deleteWikiClaim() { return get('DELETE FROM wiki_claims WHERE id=?') },
    get deleteNoteMeta() { return get('DELETE FROM note_meta WHERE id=?') },
    get deleteRecordMeta() { return get('DELETE FROM record_meta WHERE rid=?') },
    get deleteEvidenceMeta() { return get('DELETE FROM evidence_meta WHERE id=?') },
    get deleteReviewTok() { return get('DELETE FROM review_tokens WHERE rid=?') },
    get deleteClaimTok() { return get('DELETE FROM claim_tokens WHERE rid=?') },
    get deleteFileMark() { return get('DELETE FROM file_marks WHERE id=?') }
  }
}

export function indexDerivedRecord(
  rid: number | bigint,
  r: RecordV1,
  searchTitle: string,
  searchBodyText: string,
  docTokens: number,
  stmts: Pick<DerivedStatements, DerivedInserts> | BulkDerivedStatements,
  proposalBasis?: (noteId: string, expectedDigest?: string) => string | undefined,
  fileMark?: string
) {
  if (fileMark !== undefined) stmts.insertFileMark.run(r.id, fileMark)
  if (r.kind === 'wiki' || r.kind === 'note' || r.kind === 'evidence') {
    const hasKo = r.kind === 'wiki'
      ? (HANGUL.test(searchTitle) || HANGUL.test(searchBodyText) ? 1 : 0)
      : r.kind === 'evidence'
        ? (HANGUL.test(searchTitle) ? 1 : 0)
        : 0
    const titleHash = (r.kind === 'wiki' || r.kind === 'evidence') && searchTitle.length ? hash(searchTitle) : null
    stmts.insertRecordMeta.run(rid, r.summary, hasKo, titleHash, docTokens)
    const terms = reviewTerms(r.summary, 'topics' in r ? r.topics : undefined)
    for (const t of terms) stmts.insertReviewTok.run(t, rid)
  }
  if (r.kind === 'evidence') {
    const watchedJson = r.source === 'check' && r.watched.length ? JSON.stringify(r.watched) : '[]'
    stmts.insertEvidenceMeta.run(
      r.id,
      r.source,
      r.observed,
      r.observed_at,
      r.source === 'check' ? (r.environment_digest ?? null) : null,
      watchedJson
    )
  } else if (r.kind === 'wiki') {
    const norm = normalizeClaim(r.body)
    const claimHash = hash(norm)
    let isStated = 0
    let proposalId: string | null = null
    if (r.type !== 'lesson') {
      if (r.basis !== undefined) isStated = r.basis === 'user_statement' ? 1 : 0
      else {
        const prop = r.refs.find(ref => ref.relation === 'proposal')
        proposalId = prop?.dst ?? null
        const b = prop && proposalBasis ? proposalBasis(prop.dst, prop.expected_digest) : undefined
        isStated = b === undefined ? 2 : b === 'user_statement' ? 1 : 0
      }
    }
    const sup = r.refs.find(ref => ref.relation === 'supersedes')?.dst ?? null
    stmts.insertWikiClaim.run(r.id, r.task_id, r.type, claimHash, isStated, sup, r.recorded_at, r.body, safeText(norm), proposalId)
    for (const t of claimTokens(norm)) stmts.insertClaimTok.run(t, rid)
  } else if (r.kind === 'note') {
    const norm = normalizeClaim(r.claim)
    const claimHash = hash(norm)
    stmts.insertNoteMeta.run(r.id, r.task_id, r.category, r.basis, claimHash, r.target_id ?? null, r.recorded_at)
    for (const t of claimTokens(norm)) stmts.insertClaimTok.run(t, rid)
  }
}

export function deleteDerivedRecord(id: string, rid: number | bigint, stmts: DerivedStatements) {
  stmts.deleteWikiClaim.run(id)
  stmts.deleteNoteMeta.run(id)
  stmts.deleteRecordMeta.run(rid)
  stmts.deleteEvidenceMeta.run(id)
  stmts.deleteReviewTok.run(rid)
  stmts.deleteClaimTok.run(rid)
  stmts.deleteFileMark.run(id)
}

export function refreshWikiProposalStates(db: DatabaseSync, noteIds: Iterable<string>) {
  const unique = new Set(noteIds)
  if (!unique.size) return
  const findWikis = cachedStmt(db, "SELECT id FROM wiki_claims WHERE proposal_id=? AND type<>'lesson'")
  const noteRowStmt = cachedStmt(db, 'SELECT n.basis, d.digest FROM note_meta n JOIN docs d ON d.id=n.id WHERE n.id=?')
  const refStmt = cachedStmt(db, "SELECT expected_digest FROM refs WHERE src=? AND dst=? AND relation='proposal'")
  const updateStmt = cachedStmt(db, 'UPDATE wiki_claims SET is_stated=? WHERE id=? AND is_stated<>?')
  for (const noteId of unique) {
    const wikis = findWikis.all(noteId) as Array<{ id: string }>
    if (!wikis.length) continue
    const noteRow = noteRowStmt.get(noteId) as { basis?: string, digest?: string } | undefined
    for (const w of wikis) {
      const ref = refStmt.get(w.id, noteId) as { expected_digest?: string | null } | undefined
      const isStated = noteRow && ref && (!ref.expected_digest || noteRow.digest === ref.expected_digest) && noteRow.basis === 'user_statement'
        ? 1 : 0
      updateStmt.run(isStated, w.id, isStated)
    }
  }
}

export function claimHashOf(text: string): string {
  return hash(normalizeClaim(text))
}
