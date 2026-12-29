import { DatabaseSync } from 'node:sqlite'
import { hash } from '../domain/records.js'
import { cachedStmt, docsizeTokens, isIndexSealed, readLayerStats } from '../store/index-seal.js'

type Scope = {task_id?:string, run_id?:string, include_superseded?:boolean, limit?:number}
type Hit = {id:string, exact:number, recorded_at:string, score:number}

const K1 = 1.2
const B = 0.75
const scale = 2 ** 20

// FTS5 v1 stores two column token counts in docsize. The averages record
// (data row 1) prefixes the two totals with the row count. Both use SQLite varints.
function sizes(blob: Uint8Array) {
  const values: number[] = []
  let value = 0
  for (let i = 0; i < blob.length; i++) {
    const byte = blob[i]!
    value = value * 128 + (byte & 127)
    if (byte < 128) {
      values.push(value)
      value = 0
    }
  }
  return values
}

function population(groups: Array<Record<string,unknown>>) {
  let rows = 0, tokens = 0
  for (const group of groups) {
    const n = Number(group.n)
    rows += n
    tokens += n * docsizeTokens(group.sz as Uint8Array)
  }
  return {rows,average:tokens/rows}
}

function prep(db: DatabaseSync, sql: string, cache = false) {
  return cache && db instanceof DatabaseSync ? cachedStmt(db, sql) : (db as DatabaseSync).prepare(sql)
}

function nativePopulation(db:DatabaseSync, cache = false) {
  // A delta or rebuild can be queried before commit. FTS5 already scores
  // with its pending totals, but search_data still contains the old block.
  if (db.isTransaction && prep(db, 'SELECT total_changes() AS n', cache).all()[0]!.n) {
    const groups = prep(db, 'SELECT sz,count(*) AS n FROM search_docsize GROUP BY sz', cache).all()
    if (!groups.length) return { rows: 0, average: 0 }
    return population(groups)
  }
  const totals = prep(db, 'SELECT block FROM search_data WHERE id=1', cache).all()[0]
  if (!totals?.block) return { rows: 0, average: 0 }
  const counts = sizes(totals.block as Uint8Array)
  if (!counts[0]) return { rows: 0, average: 0 }
  return {rows:counts[0]!,average:(counts[1]! + counts[2]!) / counts[0]!}
}

function idf(rows:number, matches:number) {
  const value = Math.log((rows - matches + 0.5) / (matches + 0.5))
  return value <= 0 ? 1e-6 : value
}

function penalty(length:number, average:number) {
  return K1 * (1 - B + B * length / average)
}

// For one phrase FTS5 returns -idf * (K1+1) * f/(f+penalty).
// Use small binary-exact weights so even long repeated phrases stay away
// from saturation. Undo global normalization and recover the integer 4*T+B.
// Unlike highlight(), this counts overlapping occurrences without text markers.
function frequency(native:number, globalIdf:number, globalPenalty:number) {
  const ratio = -native / ((K1 + 1) * globalIdf)
  return Math.round(scale * globalPenalty * ratio / (1 - ratio))
}

function compareHits(a: Hit, b: Hit) {
  return b.exact - a.exact || a.score - b.score ||
    (a.recorded_at < b.recorded_at ? 1 : a.recorded_at > b.recorded_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function insertTopK(top: Hit[], cand: Hit, k: number) {
  if (top.length < k) {
    let i = top.length
    top.push(cand)
    while (i > 0 && compareHits(cand, top[i - 1]!) < 0) {
      top[i] = top[i - 1]!
      i--
    }
    top[i] = cand
    return
  }
  if (compareHits(cand, top[k - 1]!) >= 0) return
  let i = k - 1
  while (i > 0 && compareHits(cand, top[i - 1]!) < 0) {
    top[i] = top[i - 1]!
    i--
  }
  top[i] = cand
}

function localPop(db: DatabaseSync, kind: 'wiki'|'evidence', input: Scope, sealed?: boolean) {
  const layer = input.task_id === undefined && input.run_id === undefined
    ? (kind === 'evidence' ? 'evidence' : input.include_superseded ? 'wiki_all' : 'wiki_approved')
    : undefined
  const useSeal = db instanceof DatabaseSync && (sealed !== undefined ? sealed : isIndexSealed(db))
  const inTxChange = db.isTransaction && Number(prep(db, 'SELECT total_changes() AS n', useSeal).get()!.n) > 0
  const cachedLocal = layer && !inTxChange && useSeal ? readLayerStats(db, layer) : undefined
  if (cachedLocal) return cachedLocal
  const filters = ['docs.kind=?']
  const params: string[] = [kind]
  if (kind === 'wiki') filters.push(input.include_superseded
    ? "docs.review IN ('approved','superseded')" : "docs.review='approved'")
  for (const key of ['task_id','run_id'] as const) {
    if (input[key] !== undefined) {
      filters.push(`docs.${key}=?`)
      params.push(input[key])
    }
  }
  const groups = prep(db, `SELECT sz,count(*) AS n FROM docs
    CROSS JOIN search_docsize s ON s.id=docs.rid WHERE ${filters.join(' AND ')} GROUP BY sz`, useSeal).all(...params)
  return population(groups)
}

function exactTitleRids(db: DatabaseSync, title: string): Set<number> | undefined {
  if (!title.length) return undefined
  const rows = cachedStmt(db, 'SELECT rid FROM record_meta WHERE title_hash=?').all(hash(title)) as Array<{ rid: number }>
  if (!rows.length) return undefined
  const check = cachedStmt(db, 'SELECT title FROM search WHERE rowid=?')
  let set: Set<number> | undefined
  for (let i = 0; i < rows.length; i++) {
    const rid = Number(rows[i]!.rid)
    const s = check.get(rid) as { title?: string } | undefined
    if (s?.title === title) {
      set ??= new Set()
      set.add(rid)
    }
  }
  return set
}

// SQLite joined the materialized hits with the totals again for each layer and evaluated the score twice per row.
// One scan, one logarithm query and one pass here give the same doubles in the same order. The logarithms stay in
// SQLite because another math library may differ in the last digit. An undefined score is left to the SQL below.
type Scored = [kind: string, review: string, id: string, recorded_at: string, native: number, tok: number | null]
function scoreInProcess(db: DatabaseSync, term: string, includeSup: boolean, topK: number,
    gRows: number, gAvg: number, wRows: number, wAvg: number, eRows: number, eAvg: number) {
  const scan = cachedStmt(db, `SELECT docs.kind, docs.review, docs.id, docs.recorded_at, bm25(search, ?, ?), m.doc_tokens
    FROM search JOIN docs ON docs.rid=search.rowid LEFT JOIN record_meta m ON m.rid=docs.rid WHERE search MATCH ?`)
  scan.setReturnArrays(true)
  const hits = scan.all(4 / scale, 1 / scale, term) as unknown as Scored[]
  const isWiki = (h: Scored) => h[0] === 'wiki' && (h[1] === 'approved' || (includeSup && h[1] === 'superseded'))
  let wn = 0, en = 0
  for (const h of hits) {
    if (h[5] === null) continue
    if (h[0] === 'evidence') en++
    else if (isWiki(h)) wn++
  }
  const wiki: Hit[] = [], evidence: Hit[] = []
  if (!wn && !en) return { wiki, evidence }
  const idfOf = (rows: number, n: number) => (rows - n + 0.5) / (n + 0.5)
  const args = [idfOf(gRows, hits.length), idfOf(wRows, wn), idfOf(eRows, en)]
  const logs = cachedStmt(db, 'SELECT ln(?) AS g, ln(?) AS w, ln(?) AS e').get(...args) as { g: number | null, w: number | null, e: number | null }
  const positive = (v: number | null) => v === null || v <= 0 ? 1e-6 : v
  const gidf = positive(logs.g), wlidf = positive(logs.w), elidf = positive(logs.e)
  for (const h of hits) {
    const tok = h[5]
    if (tok === null) continue
    const inWiki = h[0] !== 'evidence'
    if (inWiki && !isWiki(h)) continue
    const ratio = -h[4] / (2.2 * gidf)
    const f = Math.floor(1048576.0 * (1.2 * (0.25 + 0.75 * tok / gAvg)) * ratio / (1.0 - ratio) + 0.5)
    const score = -((inWiki ? wlidf : elidf) * ((f * 2.2) / (f + (1.2 * (0.25 + 0.75 * tok / (inWiki ? wAvg : eAvg))))))
    if (!Number.isFinite(score) || f < 0) return
    insertTopK(inWiki ? wiki : evidence, { id: h[2], exact: 0, recorded_at: h[3], score }, topK)
  }
  return { wiki, evidence }
}

// Single-pass FTS5 scan for both wiki and evidence layers on a verified sealed index.
// Eliminates 3 of 4 FTS5 scans (wiki search, evidence search, and 2x global count(*))
// and avoids touching search_content via record_meta.title_hash for exact-title detection.
export function scopedSearchBoth(
  db: DatabaseSync,
  input: Scope,
  title: string,
  terms: string[],
  topK?: number
): { wiki: Hit[], evidence: Hit[] } {
  const taskId = input.task_id
  const runId = input.run_id
  const scoped = taskId !== undefined || runId !== undefined
  const hitsStmt = scoped
    ? cachedStmt(db, `SELECT docs.rid, docs.kind, docs.review, docs.task_id, docs.run_id, docs.id, docs.recorded_at,
        s.sz, bm25(search,?,?) AS native
      FROM search JOIN docs ON docs.rid=search.rowid LEFT JOIN search_docsize s ON s.id=docs.rid
      WHERE search MATCH ?`)
    : cachedStmt(db, `SELECT docs.rid, docs.kind, docs.review, docs.id, docs.recorded_at,
        s.sz, bm25(search,?,?) AS native
      FROM search JOIN docs ON docs.rid=search.rowid LEFT JOIN search_docsize s ON s.id=docs.rid
      WHERE search MATCH ?`)
  const includeSup = !!input.include_superseded
  const exactSet = exactTitleRids(db, title)
  let global: { rows: number, average: number } | undefined
  let localWiki: { rows: number, average: number } | undefined
  let localEv: { rows: number, average: number } | undefined

  if (terms.length === 1 && topK !== undefined && !scoped && exactSet === undefined) {
    const inTxChange = db.isTransaction && Number(cachedStmt(db, 'SELECT total_changes() AS n').get()!.n) > 0
    if (!inTxChange) {
      const gPop = nativePopulation(db, true)
      if (!gPop.rows) return { wiki: [], evidence: [] }
      const wPop = readLayerStats(db, includeSup ? 'wiki_all' : 'wiki_approved')
      const ePop = readLayerStats(db, 'evidence')
      const gAvg = gPop.average || 1
      const wRows = wPop?.rows ?? 0
      const wAvg = wPop?.average || 1
      const eRows = ePop?.rows ?? 0
      const eAvg = ePop?.average || 1
      const scored = scoreInProcess(db, terms[0]!, includeSup, topK, gPop.rows, gAvg, wRows, wAvg, eRows, eAvg)
      if (scored) return scored
      const wikiWhere = includeSup ? "kind='wiki' AND review IN ('approved','superseded')" : "kind='wiki' AND review='approved'"
      const wikiWhereH = includeSup ? "h.kind='wiki' AND h.review IN ('approved','superseded')" : "h.kind='wiki' AND h.review='approved'"
      const sql = `
        WITH hits AS MATERIALIZED (
          SELECT docs.kind, docs.review, docs.id, docs.recorded_at,
            bm25(search, ?, ?) AS native,
            m.doc_tokens AS tok
          FROM search JOIN docs ON docs.rid=search.rowid LEFT JOIN record_meta m ON m.rid=docs.rid
          WHERE search MATCH ?
        ),
        g AS (
          SELECT
            CASE WHEN (? - count(*) + 0.5) <= 0 OR ln((? - count(*) + 0.5) / (count(*) + 0.5)) <= 0 THEN 1e-6
                 ELSE ln((? - count(*) + 0.5) / (count(*) + 0.5)) END AS gidf,
            COALESCE(SUM(CASE WHEN ${wikiWhere} AND tok IS NOT NULL THEN 1 ELSE 0 END), 0) AS wn,
            COALESCE(SUM(CASE WHEN kind='evidence' AND tok IS NOT NULL THEN 1 ELSE 0 END), 0) AS en
          FROM hits
        ),
        l AS (
          SELECT gidf,
            CASE WHEN (? - wn + 0.5) <= 0 OR ln((? - wn + 0.5) / (wn + 0.5)) <= 0 THEN 1e-6
                 ELSE ln((? - wn + 0.5) / (wn + 0.5)) END AS wlidf,
            CASE WHEN (? - en + 0.5) <= 0 OR ln((? - en + 0.5) / (en + 0.5)) <= 0 THEN 1e-6
                 ELSE ln((? - en + 0.5) / (en + 0.5)) END AS elidf
          FROM g
        ),
        wiki_top AS (
          SELECT 'wiki' AS layer, id, recorded_at
          FROM (
            SELECT h.id, h.recorded_at, h.tok, l.wlidf AS lidf,
              round(1048576.0 * (1.2 * (0.25 + 0.75 * h.tok / ?)) * (-h.native / (2.2 * l.gidf)) / (1.0 - (-h.native / (2.2 * l.gidf)))) AS f
            FROM hits h, l
            WHERE ${wikiWhereH} AND h.tok IS NOT NULL
          )
          ORDER BY -(lidf * ((f * 2.2) / (f + (1.2 * (0.25 + 0.75 * tok / ?))))) ASC, recorded_at DESC, id ASC
          LIMIT ?
        ),
        ev_top AS (
          SELECT 'evidence' AS layer, id, recorded_at
          FROM (
            SELECT h.id, h.recorded_at, h.tok, l.elidf AS lidf,
              round(1048576.0 * (1.2 * (0.25 + 0.75 * h.tok / ?)) * (-h.native / (2.2 * l.gidf)) / (1.0 - (-h.native / (2.2 * l.gidf)))) AS f
            FROM hits h, l
            WHERE h.kind='evidence' AND h.tok IS NOT NULL
          )
          ORDER BY -(lidf * ((f * 2.2) / (f + (1.2 * (0.25 + 0.75 * tok / ?))))) ASC, recorded_at DESC, id ASC
          LIMIT ?
        )
        SELECT layer, id, recorded_at FROM wiki_top
        UNION ALL
        SELECT layer, id, recorded_at FROM ev_top`
      const rows = cachedStmt(db, sql).all(
        4 / scale, 1 / scale, terms[0]!,
        gPop.rows, gPop.rows, gPop.rows,
        wRows, wRows, wRows,
        eRows, eRows, eRows,
        gAvg, wAvg, topK,
        gAvg, eAvg, topK
      ) as Array<{ layer: string, id: string, recorded_at: string }>
      const wiki: Hit[] = []
      const evidence: Hit[] = []
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!
        const hit = { id: r.id, exact: 0, recorded_at: r.recorded_at, score: 0 }
        if (r.layer === 'wiki') wiki.push(hit)
        else evidence.push(hit)
      }
      return { wiki, evidence }
    }
  }

  if (terms.length === 1 && topK !== undefined) {
    const found = hitsStmt.all(4 / scale, 1 / scale, terms[0]!) as Array<{
      rid: number, kind: string, review: string, task_id?: string | null, run_id?: string | null,
      id: string, recorded_at: string, sz: Uint8Array, native: number
    }>
    if (!found.length) return { wiki: [], evidence: [] }
    const wikiMatched: typeof found = []
    const evMatched: typeof found = []
    for (let i = 0; i < found.length; i++) {
      const row = found[i]!
      if (scoped) {
        if (taskId !== undefined && row.task_id !== taskId) continue
        if (runId !== undefined && row.run_id !== runId) continue
      }
      if (row.kind === 'evidence') {
        evMatched.push(row)
      } else if (row.kind === 'wiki' && (row.review === 'approved' || (includeSup && row.review === 'superseded'))) {
        wikiMatched.push(row)
      }
    }
    if (!wikiMatched.length && !evMatched.length) return { wiki: [], evidence: [] }
    global = nativePopulation(db)
    const globalIdf = idf(global.rows, found.length)
    const scoreTop = (matched: typeof found, kind: 'wiki'|'evidence'): Hit[] => {
      if (!matched.length) return []
      const local = localPop(db, kind, input, true)
      const localIdf = idf(local.rows, matched.length)
      const top: Hit[] = []
      const gAvg = global!.average
      const lAvg = local.average
      for (let i = 0; i < matched.length; i++) {
        const row = matched[i]!
        const length = docsizeTokens(row.sz)
        const freq = frequency(Number(row.native), globalIdf, penalty(length, gAvg))
        const score = -localIdf * ((freq * (K1 + 1)) / (freq + penalty(length, lAvg)))
        const exact = exactSet !== undefined && exactSet.has(Number(row.rid)) ? 1 : 0
        insertTopK(top, { id: row.id, exact, recorded_at: row.recorded_at, score }, topK)
      }
      return top
    }
    return { wiki: scoreTop(wikiMatched, 'wiki'), evidence: scoreTop(evMatched, 'evidence') }
  }

  const wikiResult = new Map<string, Hit>()
  const evResult = new Map<string, Hit>()
  for (const term of terms) {
    const found = hitsStmt.all(4 / scale, 1 / scale, term) as Array<{
      rid: number, kind: string, review: string, task_id?: string | null, run_id?: string | null,
      id: string, recorded_at: string, sz: Uint8Array, native: number
    }>
    if (!found.length) continue
    const wikiMatched: typeof found = []
    const evMatched: typeof found = []
    for (let i = 0; i < found.length; i++) {
      const row = found[i]!
      if (scoped) {
        if (taskId !== undefined && row.task_id !== taskId) continue
        if (runId !== undefined && row.run_id !== runId) continue
      }
      if (row.kind === 'evidence') {
        evMatched.push(row)
      } else if (row.kind === 'wiki' && (row.review === 'approved' || (includeSup && row.review === 'superseded'))) {
        wikiMatched.push(row)
      }
    }
    if (!wikiMatched.length && !evMatched.length) continue
    global ??= nativePopulation(db)
    const globalIdf = idf(global.rows, found.length)
    const gAvg = global.average
    if (wikiMatched.length) {
      localWiki ??= localPop(db, 'wiki', input, true)
      const localIdf = idf(localWiki.rows, wikiMatched.length)
      const lAvg = localWiki.average
      for (let i = 0; i < wikiMatched.length; i++) {
        const row = wikiMatched[i]!
        const length = docsizeTokens(row.sz)
        const freq = frequency(Number(row.native), globalIdf, penalty(length, gAvg))
        let hit = wikiResult.get(row.id)
        if (!hit) {
          const exact = exactSet !== undefined && exactSet.has(Number(row.rid)) ? 1 : 0
          hit = { id: row.id, exact, recorded_at: row.recorded_at, score: 0 }
          wikiResult.set(row.id, hit)
        }
        hit.score -= localIdf * ((freq * (K1 + 1)) / (freq + penalty(length, lAvg)))
      }
    }
    if (evMatched.length) {
      localEv ??= localPop(db, 'evidence', input, true)
      const localIdf = idf(localEv.rows, evMatched.length)
      const lAvg = localEv.average
      for (let i = 0; i < evMatched.length; i++) {
        const row = evMatched[i]!
        const length = docsizeTokens(row.sz)
        const freq = frequency(Number(row.native), globalIdf, penalty(length, gAvg))
        let hit = evResult.get(row.id)
        if (!hit) {
          const exact = exactSet !== undefined && exactSet.has(Number(row.rid)) ? 1 : 0
          hit = { id: row.id, exact, recorded_at: row.recorded_at, score: 0 }
          evResult.set(row.id, hit)
        }
        hit.score -= localIdf * ((freq * (K1 + 1)) / (freq + penalty(length, lAvg)))
      }
    }
  }
  return {
    wiki: [...wikiResult.values()].sort(compareHits),
    evidence: [...evResult.values()].sort(compareHits)
  }
}

export function scopedSearch(db:DatabaseSync, kind:'wiki'|'evidence', input:Scope, title:string, terms:string[]|'literal', sealed?: boolean): Array<{id:string}> {
  const filters = ['docs.kind=?']
  const params:string[] = [kind]
  if (kind === 'wiki') filters.push(input.include_superseded
    ? "docs.review IN ('approved','superseded')" : "docs.review='approved'")
  for (const key of ['task_id','run_id'] as const) {
    if (input[key] !== undefined) {
      filters.push(`docs.${key}=?`)
      params.push(input[key])
    }
  }
  const useCache = sealed === true
  const where = filters.join(' AND ')
  if (terms === 'literal') {
    return prep(db, `SELECT docs.id FROM docs CROSS JOIN search ON search.rowid=docs.rid
      WHERE ${where} AND (instr(search.title,?)>0 OR instr(search.body,?)>0)
      ORDER BY (search.title=?) DESC, docs.recorded_at DESC, docs.id ASC LIMIT ?`, useCache)
      .all(...params,title,title,title,input.limit ?? 3).map(row=>({id:String(row.id)}))
  }
  // A missing size must reach native bm25 and raise a SQLite error, not hide the match.
  const hits = prep(db, `SELECT docs.id, docs.recorded_at, title=? AS exact, sz,
      bm25(search,?,?) AS native
    FROM search JOIN docs ON docs.rid=search.rowid LEFT JOIN search_docsize s ON s.id=docs.rid
    WHERE search MATCH ? AND ${where}`, useCache)
  const count = prep(db, 'SELECT count(*) AS n FROM search WHERE search MATCH ?', useCache)
  const result = new Map<string,Hit>()
  let local, global
  for (const term of terms) {
    const found = hits.all(title,4/scale,1/scale,term,...params)
    if (!found.length) continue
    if (!local || !global) {
      local = localPop(db, kind, input, sealed)
      global = nativePopulation(db, useCache)
    }
    const all = count.all(term)[0]!
    const globalIdf = idf(global.rows,Number(all.n))
    const localIdf = idf(local.rows,found.length)
    for (const row of found) {
      const length = docsizeTokens(row.sz as Uint8Array)
      const freq = frequency(Number(row.native),globalIdf,penalty(length,global.average))
      const id = String(row.id)
      const hit = result.get(id) ?? {id,exact:Number(row.exact),recorded_at:String(row.recorded_at),score:0}
      hit.score -= localIdf * ((freq * (K1 + 1)) / (freq + penalty(length,local.average)))
      result.set(id,hit)
    }
  }
  return [...result.values()].sort(compareHits)
}
