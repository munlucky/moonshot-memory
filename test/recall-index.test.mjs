import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { base, hash, reviewDigest } from '../dist/domain/records.js'
import { bind } from '../dist/store/bindings.js'
import { encode, withProject } from '../dist/store/project.js'
import { stamp } from '../dist/store/recall-catalog.js'
import { withRecall } from '../dist/store/recall-index.js'
import { recall } from '../dist/retrieval/query.js'

function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'moonmem-recall-index-'))
  const oldHome=process.env.MOONSHOT_MEMORY_HOME
  const oldStrict=process.env.MOONSHOT_MEMORY_STRICT_RECALL
  const envKey='MOONSHOT_MEMORY_STRICT_RECALL'
  delete process.env[envKey]
  const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,'home')
  t.after(()=>{
    if(oldHome===undefined)delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=oldHome
    if(oldStrict===undefined)delete process.env[envKey]
    else process.env[envKey]=oldStrict
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const root=join(temp,'한글 작업')
  mkdirSync(root)
  const binding=bind(root)
  const source=join(home,'projects',binding.project_id)
  const dbPath=join(source,'index.sqlite')
  return {binding,dbPath,source,root,home,
    fast:query=>withRecall(binding,v=>recall(v,query)),
    strict:query=>withProject(binding,v=>recall(v,query)),
    seed:(...rows)=>withProject(binding,p=>{for(const row of rows)p.save(row)})
  }
}

function checked(binding,label,task_id='task A') {
  const row=base(binding.project_id,task_id,label)
  return {...row,kind:'evidence',source:'check',label,observed:'passed',observed_at:row.recorded_at,
    exit_code:0,watched:[],refs:[]}
}
function wiki(binding,body,evidence,previous) {
  const row=base(binding.project_id,evidence.task_id,body)
  const refs=[
    {relation:'proposal',dst:randomUUID(),expected_digest:'0'.repeat(64)},
    {relation:'evidence',dst:evidence.id,expected_digest:hash(encode(evidence))}
  ]
  if(previous)refs.push({relation:'supersedes',dst:previous.id,expected_digest:hash(encode(previous))})
  return {...row,kind:'wiki',type:previous?'correction':'lesson',title:body,body,
    verified:[{by:'reviewer',at:row.recorded_at}],refs,review_digest:reviewDigest(refs,body)}
}

test('warm recall reads an indexed snapshot while another connection holds the write reservation',t=>{
  const f=fixture(t)
  const evidence=checked(f.binding,'캐시 검증')
  const other=checked(f.binding,'캐시 격리','task B')
  const record=wiki(f.binding,'캐시 위키',evidence)
  f.seed(evidence,other,record)
  const scoped={query:'캐시',task_id:'task A',limit:1}
  const expected=f.strict(scoped)
  assert.deepEqual(f.fast(scoped),expected) // bootstrap, also exercises old v1 stores
  const db=new DatabaseSync(f.dbPath)
  try {
    db.exec('BEGIN IMMEDIATE')
    const env={...process.env,MOONSHOT_MEMORY_HOME:f.home}
    const out=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'recall'],
      {cwd:f.root,env,input:JSON.stringify(scoped),encoding:'utf8',timeout:8000})
    assert.equal(out.status,0,out.stderr+out.stdout)
    assert.deepEqual(JSON.parse(out.stdout),expected)
    db.exec('ROLLBACK')
  }finally{db.close()}
  const empty={query:'검색되지않는고유어'}
  assert.deepEqual(f.fast(empty),f.strict(empty))
  const broad={query:'캐시'}
  assert.deepEqual(f.fast(broad),f.strict(broad))
})

test('delta reconciles a completed file publication and a correction without reindexing unchanged rows',t=>{
  const f=fixture(t)
  const evidence=checked(f.binding,'기존 캐시 근거')
  const original=wiki(f.binding,'캐시 이전 위키',evidence)
  f.seed(evidence,original)
  const q={query:'캐시'}
  assert.deepEqual(f.fast(q),f.strict(q))
  const db=new DatabaseSync(f.dbPath)
  try {
    // A full scan that rebuilds the FTS index would clear this unaffected row.
    db.exec("CREATE TRIGGER retain_evidence BEFORE DELETE ON docs WHEN OLD.id='"+evidence.id+"' BEGIN SELECT RAISE(ABORT,'unaffected record was rebuilt'); END")
    const newEvidence=checked(f.binding,'신규 캐시 근거')
    const correction=wiki(f.binding,'캐시 최신 위키',newEvidence,original)
    const ep=join(f.source,'evidence',newEvidence.id+'.json')
    const wp=join(f.source,'wiki',correction.id+'.md')
    // The files are already published, but their writer did not update SQLite.
    writeFileSync(ep,encode(newEvidence))
    writeFileSync(wp,encode(correction))
    const after=f.fast(q)
    assert.deepEqual(after.wiki.map(x=>x.id),[correction.id])
    assert.ok(after.evidence.some(x=>x.id===newEvidence.id))
    assert.deepEqual(after.missing_source_ids,[])
    assert.equal(f.fast({...q,include_superseded:true}).wiki.find(x=>x.id===original.id).review,'superseded')
    assert.deepEqual(f.fast(q),f.strict(q))
    rmSync(wp)
    rmSync(ep)
    const restored=f.fast(q)
    assert.deepEqual(restored.wiki.map(x=>x.id),[original.id])
    assert.ok(!restored.evidence.some(x=>x.id===newEvidence.id))
    assert.deepEqual(restored,f.strict(q))
  }finally{db.close()}
})

test('source digest checks still reject stale cache hits, including a misleading metadata signature',t=>{
  const f=fixture(t)
  const e=checked(f.binding,'hello original')
  const w=wiki(f.binding,'hello lesson',e)
  f.seed(e,w)
  const q={query:'hello'}
  const file=join(f.source,'evidence',e.id+'.json')
  const bytes=readFileSync(file,'utf8')
  const when=new Date('2025-06-01T00:00:00Z')
  utimesSync(file,when,when)
  const baseline=f.fast(q)
  const before=statSync(file)
  writeFileSync(file,bytes.replaceAll('original','modified'))
  utimesSync(file,when,when)
  const after=statSync(file)
  assert.equal(after.size,before.size)
  assert.equal(after.mtimeMs,before.mtimeMs)
  const db=new DatabaseSync(f.dbPath)
  try {
    // Simulate an already trusted timestamp. Candidate/source verification must
    // still check the content rather than returning stale indexed evidence.
    db.prepare('UPDATE recall_files_v1 SET stamp=? WHERE path=?').run(stamp(file),'evidence/'+e.id+'.json')
    const changed=f.fast(q)
    assert.deepEqual(changed.evidence,[])
    assert.deepEqual(changed.missing_source_ids,[e.id])
    assert.equal(changed.wiki[0].comparison,'unknown')
    assert.equal(db.prepare('SELECT digest FROM docs WHERE id=?').get(e.id).digest,hash(bytes))
    assert.match(readFileSync(file,'utf8'),/modified/)
    assert.deepEqual(changed,f.strict(q))
    writeFileSync(file,bytes)
    assert.deepEqual(f.fast(q),baseline)
  }finally{db.close()}
})

test('a foreign project record never enters the index through the delta path',t=>{
  const f=fixture(t)
  const own=checked(f.binding,'project-owned record')
  const foreign=checked({project_id:randomUUID()},'project-private incident')
  f.seed(own)
  f.fast({query:'project'})
  writeFileSync(join(f.source,'evidence',foreign.id+'.json'),encode(foreign))
  const result=f.fast({query:'project'})
  assert.deepEqual(result.evidence.map(x=>x.id),[own.id])
  assert.deepEqual(result,f.strict({query:'project'}))
})

test('missing and incomplete derived indexes recover on first recall without a manual rebuild',t=>{
  const f=fixture(t)
  const e=checked(f.binding,'복구 검증')
  const w=wiki(f.binding,'복구 위키',e)
  f.seed(e,w)
  const q={query:'복구'}
  const ready=f.fast(q)
  const damaged=new DatabaseSync(f.dbPath)
  try { damaged.prepare('DELETE FROM search WHERE rowid=(SELECT rid FROM docs WHERE id=?)').run(e.id) }
  finally { damaged.close() }
  assert.deepEqual(f.fast(q),ready)
  rmSync(f.dbPath)
  assert.deepEqual(f.fast(q),ready)
})
