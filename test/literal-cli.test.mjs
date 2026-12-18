import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { propose, approve, review } from '../dist/domain/knowledge.js'
import { scopedSearch } from '../dist/retrieval/scoped-search.js'
import { recallCurrent } from '../dist/retrieval/query.js'

const entry = resolve('dist/cli/main.js')
const current = ['recall','--current']
const literal = [...current,'--literal']
const environment = 'a'.repeat(64)
const ids = rows => rows.map(row=>row.id)

function fixture(t) {
  const root = mkdtempSync(resolve('literal-'))
  const cwd = join(root,'repo')
  mkdirSync(cwd)
  const old = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(root,'home')
  t.after(()=>{
    if (old===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  const binding = bind(cwd)
  const env = {...process.env,HOME:root,USERPROFILE:root,MOONSHOT_MEMORY_BINDING:binding.binding_id}
  delete env.MOONSHOT_MEMORY_STRICT_RECALL
  delete env.MOONSHOT_MEMORY_TRACE
  function cli(args,data,status=0) {
    const r = spawnSync(process.execPath,[entry,...args],{cwd,env,
      input:JSON.stringify(data),encoding:'utf8',timeout:15000})
    assert.equal(r.status,status,r.stdout+r.stderr)
    return r.stdout ? JSON.parse(r.stdout) : undefined
  }
  let seq = 0
  const add = (claim,options={},pending=false)=>withProject(binding,p=>{
    const {proposal_id} = propose(p,{task_id:'T',request_id:'literal-'+(++seq),kind:'decision',
      basis:'user_statement',claim,evidence_ids:[],...options})
    if (!pending) return approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
  })
  const write = value=>writeFileSync(join(cwd,'watch'),value)
  write('before')
  const check = label=>cli(['check','--task','T','--watch','watch','--label',label,
    '--topic','sample','--environment',environment,'--',process.execPath,'-e',
    'process.exit(process.argv[1]==="--literal" && process.argv[2]==="--literal=x" ? 0 : 1)',
    '--','--literal','--literal=x']).evidence_id
  const find = (query,options={})=>cli([...literal,'--environment',environment],{query,...options})
  return {cli,add,check,find,write,binding,home,cwd}
}

test('literal CLI matches contiguous NFC text in each layer, including punctuation alone',t=>{
  const {cli,add,check,find} = fixture(t)
  const label = 'check => C++ --dry-run  한글 % "a" \\ Case'
  const wiki = add(label)
  const evidence = check(label)
  const other = 'check -> C# dry_run 한글 case'
  const alt = add(other)
  const altCheck = check(other)
  for (const query of ['=>','C++','--dry-run','%','"a"','\\','Case','한글'.normalize('NFD')+' %','run  한글']) {
    const page = find(query)
    assert.equal(page.coverage,'both_searched')
    assert.deepEqual(ids(page.wiki),[wiki])
    assert.deepEqual(ids(page.evidence),[evidence])
    assert.equal(page.evidence[0].observed,'passed')
  }
  for (const query of ['C#','_','dry_run','case']) {
    const page = find(query)
    assert.deepEqual(ids(page.wiki),[alt])
    assert.deepEqual(ids(page.evidence),[altCheck])
  }
  for (const query of [' \t ','C++  --',' =>  ','  Case ','" OR 1=1 --','*']) {
    const page = find(query)
    assert.deepEqual([...page.wiki,...page.evidence],[])
  }
  assert.deepEqual(ids(find('Case passed sample').evidence),[evidence])
  const plain = cli(['recall'],{query:'=>'})
  assert.deepEqual([...plain.wiki,...plain.evidence],[])
  assert.deepEqual(cli(current,{query:'=>'}),{...plain,selection:'applied',withheld:[]})
  assert.deepEqual(new Set(ids(cli(current,{query:'C++'}).wiki)),new Set([wiki,alt]))
})

test('filter before limit, exact title first, approved current scope only',t=>{
  const {add,find,cli,check} = fixture(t)
  const exact = add('C++')
  const old = add('old C++')
  add('replacement',{kind:'correction',target_id:old,evidence_ids:[check('replacement')]})
  add('pending C++',{},true)
  add('foreign C++',{task_id:'other'})
  for (let i=0;i<7;i++) add('similar C# '+i)
  const options = {task_id:'T',limit:6}
  assert.deepEqual(ids(find('C++',options).wiki),[exact])
  assert.ok(ids(cli(['recall'],{query:'old',include_superseded:true}).wiki).includes(old))
  const partials = Array.from({length:7},(_,i)=>add('new C++ '+i))
  const page = find('C++',options)
  assert.equal(page.wiki.length,6)
  assert.equal(page.wiki[0].id,exact)
  assert.ok(page.wiki.slice(1).every(row=>partials.includes(row.id)))
  assert.deepEqual(find('C++',{task_id:'T'}).wiki,page.wiki.slice(0,3))
  assert.deepEqual(find('C++',{...options,run_id:'absent'}).wiki,[])
})

test('bound scope, separate columns and stable ties',t=>{
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("CREATE TABLE docs(rid INTEGER PRIMARY KEY,id,kind,review,task_id,run_id,recorded_at);"+
    "CREATE VIRTUAL TABLE search USING fts5(title,body)")
  function add(id,at,title,body,task='T',run='R') {
    const row = db.prepare("INSERT INTO docs VALUES(NULL,?,'wiki','approved',?,?,?)").run(id,task,run,at)
    db.prepare('INSERT INTO search(rowid,title,body) VALUES(?,?,?)').run(row.lastInsertRowid,title,body)
  }
  add('Z',1,'=>','')
  add('B',2,'x=>','')
  add('A',2,'','=>')
  add('C',3,'','=>')
  add('D',4,'=','>')
  add('E',5,'=>','','T','X')
  add('F',5,'=>','','X')
  assert.deepEqual(ids(scopedSearch(db,'wiki',{task_id:'T',run_id:'R',limit:6},'=>','literal')),['Z','C','A','B'])
})

test('shared check comparison, no refill, partial search and source validation',t=>{
  const {add,check,find,write,binding,home} = fixture(t)
  const id = check('=>')
  check('other =>')
  const observed = add('=>',{basis:'observed',evidence_ids:[id]})
  const user = add('rule =>',{evidence_ids:[id]})
  const before = find('=>')
  assert.equal(before.wiki[0].comparison,'matched')
  assert.deepEqual(ids(before.wiki),[observed,user])
  assert.equal(before.evidence.length,2)
  write('after')
  const after = find('=>',{limit:1})
  assert.deepEqual(after.withheld,[{id:observed,kind:'wiki',reason:'changed_observation'},
    {id,kind:'evidence',reason:'changed_check'}])
  assert.deepEqual([...after.wiki,...after.evidence],[])
  assert.deepEqual(ids(find('=>').wiki),[user])
  withQuery(binding,p=>{
    const db = {prepare(sql){
      if (sql.includes('docs.review')) throw Object.assign(new Error(),{code:'ERR_SQLITE_ERROR'})
      return p.db.prepare(sql)
    }}
    const page = recallCurrent({...p,db},{query:'=>'},environment,'literal')
    assert.equal(page.coverage,'evidence_only')
    assert.equal(page.selection,'partial_search')
  })
  writeFileSync(join(home,'projects',binding.project_id,'wiki',user+'.md'),'broken')
  assert.ok(!ids(find('=>').wiki).includes(user))
})

test('literal is exclusive to local current recall and never a JSON option',async t=>{
  const {cli,binding,cwd,home} = fixture(t)
  const input = {query:'=>'}
  for (const args of [['recall','--literal'],[...literal,'--korean'],[...current,'--literal=false'],
    ['read','--literal'],['context','--literal'],['status','--literal'],['launch','codex','--literal'],
    ['launch','codex','--literal=x','--'],['check','--literal','--','x']])
    assert.equal(cli(args,input,2).code,'INVALID_INPUT')
  for (const invalid of [{literal:true},{include_superseded:true},{limit:7},{limit:0}])
    assert.equal(cli(literal,{...input,...invalid},2).code,'INVALID_INPUT')
  for (const flag of ['--literal','--literal=x']) assert.equal(cli(['serve',flag],undefined,2),undefined)
  const client = new Client({name:'literal-test',version:'1'})
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[entry,'serve','--v1-only',binding.binding_id],cwd,env:{MOONSHOT_MEMORY_HOME:home}}))
    const call = data=>client.callTool({name:'memory_recall',arguments:data})
    assert.equal((await call({...input,literal:true})).isError,true)
    assert.deepEqual((await call(input)).structuredContent,cli(['recall'],input))
  } finally {await client.close()}
})
