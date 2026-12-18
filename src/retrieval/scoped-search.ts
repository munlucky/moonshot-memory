import type { DatabaseSync } from 'node:sqlite'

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
  for (const byte of blob) {
    value = value * 128 + (byte & 127)
    if (byte < 128) {
      values.push(value)
      value = 0
    }
  }
  return values
}

function lengthOf(blob: Uint8Array) {
  const counts = sizes(blob)
  return counts[0]! + counts[1]!
}

function population(groups: Array<Record<string,unknown>>) {
  let rows = 0, tokens = 0
  for (const group of groups) {
    rows += Number(group.n)
    tokens += Number(group.n) * lengthOf(group.sz as Uint8Array)
  }
  return {rows,average:tokens/rows}
}

function nativePopulation(db:DatabaseSync) {
  // A delta or rebuild can be queried before commit. FTS5 already scores
  // with its pending totals, but search_data still contains the old block.
  if (db.isTransaction && db.prepare('SELECT total_changes() AS n').all()[0]!.n) {
    return population(db.prepare('SELECT sz,count(*) AS n FROM search_docsize GROUP BY sz').all())
  }
  const totals = db.prepare('SELECT block FROM search_data WHERE id=1').all()[0]!
  const counts = sizes(totals.block as Uint8Array)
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

export function scopedSearch(db:DatabaseSync, kind:'wiki'|'evidence', input:Scope, title:string, terms:string[]|'literal') {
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
  const where = filters.join(' AND ')
  if (terms === 'literal') {
    return db.prepare(`SELECT docs.id FROM docs CROSS JOIN search ON search.rowid=docs.rid
      WHERE ${where} AND (instr(search.title,?)>0 OR instr(search.body,?)>0)
      ORDER BY (search.title=?) DESC, docs.recorded_at DESC, docs.id ASC LIMIT ?`)
      .all(...params,title,title,title,input.limit ?? 3).map(row=>({id:String(row.id)}))
  }
  // A missing size must reach native bm25 and raise a SQLite error, not hide the match.
  const hits = db.prepare(`SELECT docs.id, docs.recorded_at, title=? AS exact, sz,
      bm25(search,?,?) AS native
    FROM search JOIN docs ON docs.rid=search.rowid LEFT JOIN search_docsize s ON s.id=docs.rid
    WHERE search MATCH ? AND ${where}`)
  const count = db.prepare('SELECT count(*) AS n FROM search WHERE search MATCH ?')
  const result = new Map<string,Hit>()
  let local, global
  for (const term of terms) {
    const found = hits.all(title,4/scale,1/scale,term,...params)
    if (!found.length) continue
    if (!local || !global) {
      // Read compact lengths once per matching layer, including non-hits.
      const groups = db.prepare(`SELECT sz,count(*) AS n FROM docs
        CROSS JOIN search_docsize s ON s.id=docs.rid WHERE ${where} GROUP BY sz`).all(...params)
      local = population(groups)
      global = nativePopulation(db)
    }
    const all = count.all(term)[0]!
    const globalIdf = idf(global.rows,Number(all.n))
    const localIdf = idf(local.rows,found.length)
    for (const row of found) {
      const length = lengthOf(row.sz as Uint8Array)
      const freq = frequency(Number(row.native),globalIdf,penalty(length,global.average))
      const id = String(row.id)
      const hit = result.get(id) ?? {id,exact:Number(row.exact),recorded_at:String(row.recorded_at),score:0}
      hit.score -= localIdf * ((freq * (K1 + 1)) / (freq + penalty(length,local.average)))
      result.set(id,hit)
    }
  }
  return [...result.values()].sort((a,b) => b.exact - a.exact || a.score - b.score ||
    (a.recorded_at < b.recorded_at ? 1 : a.recorded_at > b.recorded_at ? -1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
