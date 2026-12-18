import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { withQuery } from '../dist/store/recall-index.js'
import { propose, approve, review, reject } from '../dist/domain/knowledge.js'
import { recallCurrent } from '../dist/retrieval/query.js'

const entry = resolve('dist/cli/main.js')
const current = ['recall','--current']
const korean = [...current,'--korean']
const ids = page => page.wiki.map(row=>row.id)

function fixture(t) {
  const root = mkdtempSync(resolve('p1-ko-'))
  const home = join(root,'home')
  const cwd = join(root,'repo')
  mkdirSync(cwd)
  const old = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = home
  t.after(()=>{
    if (old===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  const binding = bind(cwd)
  const env = {...process.env,HOME:root,USERPROFILE:root,MOONSHOT_MEMORY_BINDING:binding.binding_id}
  delete env.MOONSHOT_MEMORY_STRICT_RECALL
  delete env.MOONSHOT_MEMORY_TRACE
  function cli(args,data,status=0,override={}) {
    const r = spawnSync(process.execPath,[entry,...args],{cwd,env:{...env,...override},
      input:JSON.stringify(data),encoding:'utf8',timeout:15000})
    assert.equal(r.status,status,r.stdout+r.stderr)
    return r.stdout ? JSON.parse(r.stdout) : undefined
  }
  let seq = 0
  const save = fn=>withProject(binding,p=>{
    function publish(claim,options={},action='approve') {
      const {proposal_id} = propose(p,{task_id:'T',request_id:'ko-'+(++seq),kind:'decision',
        basis:'user_statement',claim,evidence_ids:[],...options})
      if (action==='pending') return
      const {digest} = review(p,proposal_id)
      if (action==='reject') return reject(p,proposal_id,digest)
      return approve(p,proposal_id,digest).wiki_id
    }
    return fn(publish)
  })
  return {save,cli,binding,cwd,home}
}

function measuredRecall(p,input,korean,environment,failAt) {
  let searches = 0
  const db = new Proxy(p.db,{get(target,key){
    if (key==='prepare') return sql=>{
      if (sql.includes('AS native') && ++searches===failAt)
        throw Object.assign(new Error('search'),{code:'ERR_SQLITE_ERROR'})
      return target.prepare(sql)
    }
    return Reflect.get(target,key,target)
  }})
  const page = recallCurrent({...p,db},input,environment,korean)
  return {page,searches}
}

test('preserve lexical prefix, replace ranks four and five, scope both rankings and cap expansion',t=>{
  const {save,cli,binding} = fixture(t)
  const extras = save(add=>{
    for (let i=0;i<6;i++) add('기록 '+i)
    return ['검색','검색 정책'].map(s=>add(s))
  })
  const input = {query:'기록 검색을',task_id:'T',limit:6}
  const original = cli(current,input)
  assert.equal(original.wiki.length,6)
  const expected = [...ids(original).slice(0,3),...extras,ids(original)[3]]
  for (let limit=1;limit<=6;limit++)
    assert.deepEqual(ids(cli(korean,{...input,limit})),expected.slice(0,limit))
  assert.deepEqual(cli(korean,{query:input.query}),{...original,wiki:original.wiki.slice(0,3)})
  withQuery(binding,p=>{
    for (const limit of [undefined,1,2,3,4,5,6]) {
      const request = limit===undefined ? {query:input.query} : {...input,limit}
      const base = measuredRecall(p,request,false)
      const ko = measuredRecall(p,request,true)
      assert.equal(base.searches,2)
      assert.equal(ko.searches-base.searches,limit>3 ? 1 : 0)
      assert.deepEqual(ids(ko.page),expected.slice(0,limit ?? 3))
      if (!(limit>3)) assert.deepEqual(ko.page,base.page)
    }
  })
  save(add=>{
    for (let i=0;i<8;i++) add('검색 '+i,{task_id:'other'})
    add('검색 미승인',{},'pending')
    add('검색 거절',{},'reject')
  })
  assert.deepEqual(ids(cli(korean,input)),expected)
  assert.deepEqual(ids(cli(korean,{...input,run_id:'absent'})),[])
  assert.deepEqual(cli(current,input),original)
  withQuery(binding,p=>{
    const seen = new Set()
    const page = recallCurrent({...p,lookup(id){seen.add(id);return p.lookup(id)}},input,undefined,true)
    assert.deepEqual(seen,new Set(ids(page)))
  })
  save(add=>{
    add('검색 보충')
    add('검색 추가')
    add('검색 마지막')
  })
  assert.equal(cli(korean,{...input,query:'검색을'}).wiki.length,3)
})

test('literal terms, NFC exact title, no extra search without new terms, expansion failure',t=>{
  const {save,cli,binding} = fixture(t)
  const [exact,extra,only] = save(add=>['저장소에서는','저장소','자료집'].map(s=>add(s)))
  assert.deepEqual(ids(cli(korean,{query:'저장소에서는'.normalize('NFD')})),[exact,extra])
  assert.deepEqual(ids(cli(korean,{query:'" OR 1=1 -- 저장소에서는 저장소에서는'})),[exact,extra])
  const plain = {query:'저장소 저장소에서는 v2에서는 v1-을 foo'}
  assert.deepEqual(cli(korean,plain),cli(current,plain))
  withQuery(binding,p=>{
    for (const input of [{query:'자료집을',limit:1},{query:'저장소에서는',limit:2},{query:'저장소에서는'}]) {
      const base = measuredRecall(p,input,false)
      const ko = measuredRecall(p,input,true)
      assert.equal(ko.searches-base.searches,1)
      assert.deepEqual(ids(ko.page),input.limit===1 ? [only] : [exact,extra])
    }
    const {page:partial} = measuredRecall(p,{query:'저장소에서는'},true,undefined,2)
    assert.equal(partial.coverage,'evidence_only')
    assert.equal(partial.selection,'partial_search')
    assert.deepEqual(partial.wiki,[])
    const {page,searches} = measuredRecall(p,plain,true,undefined,2)
    assert.equal(page.coverage,'wiki_only')
    assert.equal(searches,2)
  })
})

test('same check shared by both layers, no backfill, no expansion of evidence, incomplete sources',t=>{
  const {save,cli,binding,cwd,home} = fixture(t)
  const file = join(cwd,'watch')
  writeFileSync(file,'first')
  const environment = 'a'.repeat(64)
  const check = label=>cli(['check','--task','T','--watch','watch','--label',label,
    '--environment',environment,'--',process.execPath,'-e','process.exit(0)','--','--korean']).evidence_id
  const id = check('색인에서는 검사')
  check('색인 별도')
  const evidence_ids = [id]
  const [observed,user,correction] = save(add=>{
    const target_id = add('색인 과거')
    return [add('색인',{basis:'observed',evidence_ids}),add('색인 규칙',{evidence_ids}),
      add('색인 정정 사항',{kind:'correction',target_id,evidence_ids})]
  })
  const input = {query:'색인에서는',limit:6}
  const args = [...korean,'--environment',environment]
  const before = cli(args,input)
  assert.deepEqual(ids(before),[observed,user,correction])
  assert.deepEqual(before.evidence,cli([...current,'--environment',environment],input).evidence)
  assert.equal(before.evidence.length,1)
  assert.equal(before.wiki[0].comparison,'matched')
  assert.equal(cli(korean,input).wiki[0].comparison,'unknown')
  writeFileSync(file,'second')
  const after = cli(args,input)
  assert.deepEqual(ids(after),[user,correction])
  assert.deepEqual(after.withheld,[{id:observed,kind:'wiki',reason:'changed_observation'},
    {id,kind:'evidence',reason:'changed_check'}])
  assert.deepEqual(ids(cli(args,{...input,limit:1})),[])
  const held = save(add=>{
    add('변경')
    return add('변경을',{basis:'observed',evidence_ids})
  })
  withQuery(binding,p=>{
    const request = {query:'변경을',limit:1}
    const base = measuredRecall(p,request,false,environment)
    assert.deepEqual(base.page.withheld,[{id:held,kind:'wiki',reason:'changed_observation'}])
    assert.deepEqual(base.page.wiki,[])
    assert.deepEqual(measuredRecall(p,request,true,environment),base)
    for (const [source,reason] of [[undefined,'incomplete_source'],[{...p.lookup(id),digest:'0'.repeat(64)},'conflict']]) {
      const page = recallCurrent({...p,lookup:key=>key===id?source:p.lookup(key)},
        {query:'색인을'},environment,true)
      assert.equal(page.selection,reason)
      assert.deepEqual(page.withheld,[])
    }
    let reads = 0
    const page = recallCurrent({...p,lookup(key){
      if (key===id && ++reads===2) writeFileSync(file,'first')
      return p.lookup(key)
    }},input,environment,true)
    assert.deepEqual(page,after)
  })
  writeFileSync(join(home,'projects',binding.project_id,'wiki',user+'.md'),'broken')
  assert.ok(!ids(cli(args,input)).includes(user))
})

test('CLI-only opt-in, permission and argument boundaries, unchanged MCP v1',async t=>{
  const {save,cli,binding,cwd,home} = fixture(t)
  save(add=>add('저장소'))
  const input = {query:'저장소에서는'}
  for (const args of [['recall','--korean'],['read','--korean'],['context','--korean'],
    ['status','--korean'],['launch','codex','--korean'],['launch','codex','--korean','--'],
    ['check','--korean','--','x'],[...current,'--korean=false']])
    assert.equal(cli(args,input,2).code,'INVALID_INPUT')
  for (const invalid of [{korean:true},{include_superseded:true},{limit:0},{limit:7}])
    assert.equal(cli(korean,{...input,...invalid},2).code,'INVALID_INPUT')
  assert.equal(cli(['serve','--korean'],undefined,2),undefined)
  assert.equal(cli(korean,input,3,{MOONSHOT_MEMORY_HOME:join(home,'empty')}).code,'UNBOUND')
  assert.equal(cli(['launch','codex','--','--korean'],undefined,3,
    {MOONSHOT_MEMORY_HOME:join(home,'empty')}).code,'UNBOUND')
  const plain = cli(['recall'],input)
  assert.deepEqual(plain.wiki,[])
  assert.equal(cli(korean,input).wiki.length,1)
  assert.deepEqual(cli(['recall'],input),plain)
  const client = new Client({name:'ko-test',version:'1'})
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[entry,'serve','--v1-only',binding.binding_id],cwd,env:{MOONSHOT_MEMORY_HOME:home}}))
    assert.equal((await client.listTools()).tools.length,5)
    const call = data=>client.callTool({name:'memory_recall',arguments:data})
    assert.deepEqual((await call(input)).structuredContent,plain)
    assert.equal((await call({...input,korean:true})).isError,true)
  } finally {await client.close()}
})
