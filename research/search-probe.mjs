// Synthetic retrieval experiment. No repository or session data is read.
import { DatabaseSync } from 'node:sqlite'
import { strict as assert } from 'node:assert'

const db = new DatabaseSync(':memory:')
console.log(process.version, db.prepare('SELECT sqlite_version() AS sqlite').get().sqlite)
const docs = [
  '메모리를 동기화한다', '검색은 로컬에서 수행', '토큰을 절약한다',
  '재검색하기', 'memory_search failed', '인덱스를 재구축했다',
  '결제 토큰화 처리', 'Git worktree 복구', 'push 실패 후 재시도'
]
const tests = [
  ['메모리', [1]], ['동기화', [1]], ['검색', [2,4]], ['토큰', [3]],
  ['memory_search', [5]], ['인덱스', [6]], ['worktree', [8]],
  ['재시도', [9]], ['색인', [6]], ['복구', [8]]
]
for (const name of ['unicode61','trigram']) {
  db.exec(`CREATE VIRTUAL TABLE ${name} USING fts5(body, tokenize='${name}')`)
  const insert = db.prepare(`INSERT INTO ${name}(body) VALUES (?)`)
  for (const doc of docs) insert.run(doc)
}
function find(mode, q) {
  const phrase = '"' + q.replaceAll('"','""') + '"'
  const search = (table, expr) => db.prepare(
    `SELECT rowid FROM ${table} WHERE ${table} MATCH ? ORDER BY rank, rowid`
  ).all(expr).map(row => row.rowid)
  if (mode === 'prefix') return search('unicode61', phrase + '*')
  if (mode === 'mixed') return [...q].length < 3
    ? db.prepare('SELECT rowid FROM unicode61 WHERE instr(body, ?) > 0 ORDER BY rowid').all(q).map(r => r.rowid)
    : search('trigram', phrase)
  return search(mode, phrase)
}
for (const mode of ['unicode61','prefix','trigram','mixed']) {
  let tp = 0, total = 0, relevant = 0
  const misses = [], extras = []
  for (const [q, expected] of tests) {
    const hits = find(mode, q)
    total += hits.length
    relevant += expected.length
    tp += hits.filter(id => expected.includes(id)).length
    if (expected.some(id => !hits.includes(id))) misses.push(q)
    if (hits.some(id => !expected.includes(id))) extras.push(q)
  }
  console.log(mode, {tp,total,relevant,misses,extras})
}
assert.deepEqual(find('trigram','검색'), [])
assert.deepEqual(find('mixed','검색'), [2,4])
assert.deepEqual(find('mixed','토큰'), [3,7])
db.close()
