import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { recall, recallCurrent } from '../dist/retrieval/query.js'
import { scopedSearch } from '../dist/retrieval/scoped-search.js'

test('unreviewed and approved decisions outside X cannot change its first result', t => {
  const dir = mkdtempSync(join(tmpdir(),'rank-'))
  const old = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = join(dir,'home')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  const root = join(dir,'repo')
  mkdirSync(root)
  const binding = bind(root)
  const offer = (task_id,claim,request_id=claim) => withProject(binding,p =>
    propose(p,{task_id,claim,request_id,kind:'decision',basis:'user_statement',evidence_ids:[]}).proposal_id)
  const accept = id => withProject(binding,p => approve(p,id,review(p,id).digest).wiki_id)
  const ids = 'oak elm fir ash yew birch pine beech'.split(' ').map(word => accept(offer('X',word)))
  const first = () => withQuery(binding,p => [recall,recallCurrent].map(fn =>
    fn(p,{task_id:'X',query:'oak elm',limit:1}).wiki[0].id))
  const before = first()
  assert.deepEqual(before,[ids[1],ids[1]])
  const pending = offer('Y','elm','second')
  assert.deepEqual(first(),before)
  accept(pending)
  assert.deepEqual(first(),before)
  const same = offer('X','elm','third')
  assert.deepEqual(first(),before)
  accept(same)
  assert.deepEqual(first(),[ids[0],ids[0]])
})

function index(t,options={}) {
  const db = new DatabaseSync(':memory:',options)
  t.after(() => db.close())
  db.exec(`CREATE TABLE docs(rid INTEGER PRIMARY KEY,id TEXT,kind TEXT,review TEXT,
      task_id TEXT,run_id TEXT,recorded_at TEXT);
    CREATE TABLE refs(src TEXT,dst TEXT,relation TEXT,expected_digest TEXT);
    CREATE VIRTUAL TABLE search USING fts5(title,body,tokenize='unicode61',prefix='2 3')`)
  return db
}

function insert(db,rows) {
  const docs = db.prepare('INSERT INTO docs VALUES (?,?,?,?,?,?,?)')
  const search = db.prepare('INSERT INTO search(rowid,title,body) VALUES (?,?,?)')
  for (const {rid,title,body,kind='wiki',review='approved',task='X',run='A',date='2026-01-01'} of rows) {
    docs.run(rid,'d'+rid,kind,review,task,run,date)
    search.run(rid,title,body)
  }
}

// Rebuild only the test oracle. The product uses the mixed index throughout.
function compareIndex(t,db,eligible,queries,scope={},kind='wiki') {
  const oracle = index(t)
  insert(oracle,eligible)
  const ranked = oracle.prepare(`SELECT docs.id,bm25(search,4,1) score
    FROM search JOIN docs ON docs.rid=search.rowid WHERE search MATCH ?
    ORDER BY (title=?) DESC,score,recorded_at DESC,docs.id ASC`)
  const metadata = db.prepare('SELECT id,kind,review FROM docs WHERE id=?')
  const view = {db,review:r=>r.review,lookup:id=>({record:{...metadata.get(id),refs:[],watched:[]}}),
    binding:{root:'.'}}
  for (const query of queries) {
    const title = query.normalize()
    const terms = title.split(/\s+/).filter(Boolean).map(word => '"'+word.replaceAll('"','""')+'"*')
    const expected = ranked.all(terms.join(' OR '),title)
    const actual = scopedSearch(db,kind,scope,title,terms)
    assert.deepEqual(actual.map(r=>r.id),expected.map(r=>r.id),query)
    const page = recall(view,{query,...scope,limit:6})
    assert.equal(page.coverage,'both_searched')
    assert.deepEqual(page[kind].map(r=>r.id),expected.slice(0,6).map(r=>r.id),query)
    for (const [i,row] of actual.entries()) {
      const score = expected[i].score
      assert.ok(Math.abs(row.score-score) <= Math.abs(score)*1e-12,
        query+' '+row.id+' '+row.score+' vs '+score)
    }
  }
}

test('a damaged matching docsize reports a partial search instead of zero hits', t => {
  const db = index(t,{defensive:false})
  insert(db,[{rid:1,title:'elm',body:'elm'}])
  db.exec('DELETE FROM search_docsize WHERE id=1')
  assert.equal(recall({db},{query:'elm'}).coverage,'evidence_only')
})

test('overlapping phrases, private use text and zero token columns match native FTS5', t => {
  for (const [title,text,query] of [
    ['same','go go go','go-go'],['same','oak \uE000','oak'],['','alpha','alpha'],
    ['!!!','alpha','alpha'],['go go go','go go go go','go-go'],
    ['!!!','go '.repeat(17000),'go-go-go'],['go '.repeat(130),'','go-go']
  ]) {
    const db = index(t)
    const rows = [text,'elm','pine','ash','birch','yew','oak elm'].map((body,i)=>({title,body,rid:i+1}))
    insert(db,rows)
    compareIndex(t,db,rows,[query])
  }
})

test('both filters constrain every layer and its statistics, including history and non-hits', t => {
  const db = index(t)
  const rows = 'oak elm fir ash yew birch pine beech'.split(' ').map((body,i)=>({rid:i+1,title:body,body}))
  const extra = [
    {task:'Y'},{run:'B'},{task:'Y',run:'B'},{review:'superseded'},{review:'unreviewed'},
    {kind:'note'},{kind:'handoff'},{kind:'evidence',review:'not_applicable'},
    {kind:'evidence',review:'not_applicable',run:'B'}
  ].map((other,i)=>({rid:10+i,title:'elm',body:'elm '.repeat(130+i),...other}))
  insert(db,[...rows,...extra])
  const queries = ['oak elm','elm','oak oak elm','nothing']
  const both = {task_id:'X',run_id:'A'}
  compareIndex(t,db,rows,queries,both)
  compareIndex(t,db,[...rows,extra[0]],queries,{run_id:'A'})
  compareIndex(t,db,[...rows,extra[1]],queries,{task_id:'X'})
  compareIndex(t,db,[...rows,...extra.slice(0,3)],queries)
  compareIndex(t,db,[...rows,extra[3]],queries,{...both,include_superseded:true})
  compareIndex(t,db,[extra[7]],queries,both,'evidence')
  compareIndex(t,db,[],queries,{task_id:"X' OR 1=1 --"})
})

test('native OR ranking with NFC, prefixes, punctuation, duplicate phrases and ties', t => {
  const db = index(t)
  let seed = 17
  const words = ['oak','oaken','elm','검색','검색어','순위','rank-order','Élan','λ','𐐀','東','go','go','"','---']
  const phrase = n => Array.from({length:n},()=>{
    seed = (Math.imul(seed,1664525)+1013904223) >>> 0
    return words[seed%words.length]
  }).join(' ')
  const rows = Array.from({length:90},(_,i)=>({rid:i+1,title:phrase(i%5),body:phrase(i%8?i%14:128+i)}))
  for (const date of ['2026-02-01','2026-03-01','2026-02-01'])
    rows.push({rid:rows.length+1,title:'Élan',body:'elm',date})
  insert(db,rows)
  const queries = ['oak elm','검색 순위','rank-order 파일','E\u0301lan','elan λ','oak oak elm',
    '𐐀 東','go-go go','oak"elm','---','"','*','OR AND','검색어','oak --- elm','oak\tgo-go']
  compareIndex(t,db,rows,queries)
  insert(db,Array.from({length:120},(_,i)=>({rid:200+i,title:'elm',body:phrase(100),kind:'note'})))
  compareIndex(t,db,rows,queries)
})

test('uncommitted replacements change FTS5 lengths even with a constant row count', t => {
  const db = index(t)
  const rows = ['oak','elm elm','ash','fir','pine'].map((body,i)=>({rid:i+1,title:'!',body}))
  insert(db,[...rows,{rid:6,title:'!',body:'elm',kind:'note'}])
  db.exec('BEGIN')
  db.prepare('UPDATE search SET body=? WHERE rowid=6').run('elm '.repeat(200))
  compareIndex(t,db,rows,['oak elm','elm'])
  db.exec('COMMIT')
  compareIndex(t,db,rows,['oak elm','elm'])
})
