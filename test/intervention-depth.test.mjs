import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { entry, fixture } from './fixtures/project.mjs'
import { base, hash } from '../dist/domain/records.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { interventionContext } from '../dist/retrieval/intervention.js'

const label = 'unit tests'
const common = {query:label,task_id:'build',limit:6}
const edit = {...common,trigger:'before_edit',path:'A.ts'}
const failure = {...common,trigger:'after_failure',failure:label}
const ids = result => result.items.map(i=>i.id)
const state = result => result.items.map(({id,comparison,detail})=>({id,comparison,detail:!!detail}))

function setup(t) {
  const {root,run,env} = fixture(t)
  const old = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = env.MOONSHOT_MEMORY_HOME
  t.after(()=>{
    if (old===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
  })
  for (const file of ['A.ts','B.ts']) writeFileSync(join(root,file),'original')
  const binding = bind(root)
  let n = 0
  function check(path='B.ts',observed='passed',name=label,task='build') {
    const row = base(binding.project_id,task,name+' '+observed)
    row.recorded_at = new Date(Date.UTC(2025,0,1,0,0,++n)).toISOString()
    withProject(binding,p=>p.save({...row,kind:'evidence',source:'check',label:name,observed,
      observed_at:row.recorded_at,exit_code:observed==='passed'?0:1,refs:[],
      watched:[{path,sha256:hash('original')}]}))
    return row.id
  }
  function wiki(evidence_ids,options={}) {
    const {proposal_id} = withProject(binding,p=>propose(p,{task_id:'build',request_id:'p'+ ++n,
      kind:'decision',basis:'observed',claim:'unit tests private',evidence_ids,...options}))
    const {digest} = withProject(binding,p=>review(p,proposal_id))
    return withProject(binding,p=>approve(p,proposal_id,digest)).wiki_id
  }
  const ask = (input,wrap=p=>p)=>withQuery(binding,p=>interventionContext(wrap(p),input))
  return {root,env,run,check,wiki,ask}
}

test('CLI keeps both layers past six newer successes only for edit and failure',t=>{
  const {root,env,run,wiki} = setup(t)
  const record = (file,exit)=>run(['check','--task','build','--watch',file,'--label',label,
    '--',process.execPath,'-e','process.exit('+exit+')'],undefined,exit).evidence_id
  const failed = record('A.ts',1)
  const rule = wiki([failed])
  const later = [],rules = []
  for (let i=0;i<6;i++) {
    later.unshift(record('B.ts',0))
    rules.unshift(wiki([later[0]]))
  }
  const context = input=>run(['context'],input)
  // --current has CLI-only fields outside the fixture's MCP recall schema.
  const current = spawnSync(process.execPath,[entry,'recall','--json','--current'],{
    cwd:root,env,input:JSON.stringify(common),encoding:'utf8',timeout:15000})
  assert.equal(current.status,0,current.stderr)
  const projected = JSON.parse(current.stdout)
  assert.equal(projected.selection,'applied')
  for (const page of [run(['recall'],common),projected]) {
    assert.deepEqual(page.wiki.map(r=>r.id),rules)
    assert.deepEqual(page.evidence.map(r=>r.id),later)
  }
  for (const trigger of ['explicit','session_start'])
    assert.deepEqual(ids(context({...common,trigger})),rules)
  for (const input of [edit,failure]) {
    const first = context(input)
    assert.deepEqual(ids(first),[rule,failed])
    assert.deepEqual(first.items[0].source_ids,[failed])
    assert.equal(context({...input,shown:state(first)}).reason,'already_shown')
    assert.equal(context({...input,query:'unrelated'}).present,false)
    assert.ok(!JSON.stringify(first).includes(root))
    assert.doesNotMatch(JSON.stringify(first),/private|A\.ts|B\.ts/)
  }
  const shown = state(context(failure))
  const upgraded = context({...failure,shown,repeated:1})
  assert.deepEqual(upgraded.items.map(i=>i.detail),[
    {tool:'memory_read',ids:[rule]}, {tool:'memory_episode_v1',record_ids:[failed]}])
  assert.equal(context({...failure,shown:state(upgraded),repeated:2}).reason,'already_shown')
  assert.deepEqual(context({...failure,shown:state(upgraded),detail:true}),upgraded)
  assert.doesNotMatch(JSON.stringify(upgraded),/private|A\.ts|B\.ts/)
})

test('direct evidence, task and label must match together, with recent and deep matches in order',t=>{
  const {check,wiki,ask} = setup(t)
  const first = check('A.ts','failed')
  const old = wiki([first])
  const second = check('A.ts','failed')
  const next = wiki([second])
  const foreign = check('B.ts','failed',label,'other')
  const wrong = check('B.ts','failed','unit tests lint')
  for (let i=0;i<9;i++) wiki([check(),wrong,foreign])
  const recent = check('A.ts','failed')
  const latest = wiki([recent])
  for (const input of [edit,failure]) {
    const result = ask(input)
    assert.deepEqual(ids(result),[latest,next,old,recent,second,first])
    assert.deepEqual(result.items.slice(0,3).map(i=>i.source_ids),[[recent],[second],[first]])
    const one = ask({...input,limit:1})
    assert.deepEqual([ids(one),one.reason,one.omitted],[[latest],'item_limit',5])
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=4096)
  }
  assert.equal(ask({...failure,failure:'unit'}).reason,'no_matching_failure')
})

test('stop at six qualifying checks before withholding and shown suppression',t=>{
  const {root,check,wiki,ask} = setup(t)
  const passed = Array.from({length:7},()=>check('A.ts')).reverse()
  const rule = wiki([passed[0]])
  for (let i=0;i<12;i++) wiki([check()])
  writeFileSync(join(root,'A.ts'),'changed')
  const result = ask({...edit,detail:true})
  assert.deepEqual(ids(result),[rule,...passed.slice(0,5)])
  assert.equal(result.omitted,1)
  for (const {id,kind,...item} of result.items) assert.deepEqual(item,{comparison:'changed',withheld:true})
  const rest = ask({...edit,shown:state(result)})
  assert.deepEqual(ids(rest),[passed[5]])
  assert.equal(ask({...edit,shown:[...state(result),...state(rest)]}).reason,'already_shown')
})

test('one lexical pass per layer and one comparison per selected check including shared links',t=>{
  const {check,wiki,ask} = setup(t)
  const target = check('A.ts','failed')
  const rule = wiki([target])
  const noise = Array.from({length:12},()=>check())
  for (const id of noise) wiki([id])
  const compared = new Map(), terms = [], looked = new Set()
  const wrap = p=>({
    binding:p.binding,review:r=>p.review(r),
    db:{get isTransaction(){return p.db.isTransaction},prepare(sql){
      const statement = p.db.prepare(sql)
      if (!sql.includes('bm25(search')) return statement
      return {all(...args){terms.push(args.slice(3,5));return statement.all(...args)}}
    }},
    lookup(id){
      looked.add(id)
      const entry = p.lookup(id)
      const r = entry.record
      if (r.kind!=='evidence') return entry
      // Only compare() reads the digest. Scope checks read the path.
      return {...entry,record:{...r,watched:r.watched.map(w=>({path:w.path,get sha256(){
        compared.set(id,(compared.get(id)??0)+1)
        return w.sha256
      }}))}}
    }
  })
  assert.deepEqual(ids(ask(failure,wrap)),[rule,target])
  assert.deepEqual(terms,['wiki','evidence'].flatMap(kind=>[['"unit"*',kind],['"tests"*',kind]]))
  assert.deepEqual(compared,new Map([target,...noise.slice(-6)].map(id=>[id,1])))
  looked.clear()
  assert.equal(ask({...edit,path:'../A.ts'},wrap).reason,'outside_watch_scope')
  assert.ok(!looked.has(target) && !looked.has(rule))
})

test('incomplete and conflicting sources fail closed even on unrelated hits beyond the first page',t=>{
  const {check,wiki,ask} = setup(t)
  const failed = check('A.ts','failed')
  const rule = wiki([failed])
  const extra = check('B.ts','passed','independent')
  wiki([extra])
  let top
  for (let i=0;i<6;i++) wiki([top=check()])
  const alter = (key,fn)=>p=>({binding:p.binding,db:p.db,review:r=>p.review(r),
    lookup:id=>id===key ? fn(p.lookup(id)) : p.lookup(id)})
  for (const id of [failed,rule,extra,top]) {
    const missing = ask(edit,alter(id,()=>undefined))
    assert.deepEqual([missing.items,missing.reason],[[],'selection_incomplete_source'])
  }
  for (const id of [failed,extra,top]) {
    const conflict = ask(failure,alter(id,e=>({...e,digest:'0'.repeat(64)})))
    assert.deepEqual([conflict.items,conflict.reason],[[],'selection_conflict'])
  }
  const partial = ask(edit,p=>({binding:p.binding,review:r=>p.review(r),lookup:id=>p.lookup(id),
    db:{get isTransaction(){return p.db.isTransaction},prepare(sql){
      if (sql.includes("docs.review='approved'")) return p.db.prepare('SELECT * FROM absent_table')
      return p.db.prepare(sql)
    }}}))
  assert.deepEqual([partial.items,partial.reason],[[],'selection_partial_search'])
})
