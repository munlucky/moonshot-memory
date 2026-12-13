// Opt-in P6 rehearsal. Only v1 records are read from registered projects.
// Neither the registered checkout nor a host transcript is an input to sync.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,join,resolve} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {profiles} from '../dist/cli/history-profiles.js'
import {history} from '../dist/cli/history.js'
import {bind,forServer,home} from '../dist/store/bindings.js'
import {folders,stamp} from '../dist/store/recall-catalog.js'
import {verifySource,withProject} from '../dist/store/project.js'
import {sessionStatus,showSession} from '../dist/store/sessions.js'
import {rebuildSessions,transaction} from '../dist/store/session-index.js'
import {scanSource} from '../dist/adapters/sessions/read.js'
import {syncSource} from '../dist/adapters/sessions/sync.js'
import {reviewTask} from '../dist/domain/knowledge.js'
import {hash} from '../dist/domain/records.js'

const cwd=process.cwd()
const entry=resolve('dist/cli/main.js')
const names=Object.keys(profiles)
const hosts=['codex','claude','qwen']
const task='local-session-migration'
const read=path=>readFileSync(path,'utf8')
const data=(dir,b)=>join(dir,'projects',b.project_id)

function baseline(){
  // Use the fixed acceptance queries, including the two corrected P0 terms.
  const rows=[]
  let name
  for(const line of read(resolve('research/local-session-p0.md')).split('\n')){
    const [,project,query,id]=line.split('|').map(s=>s.trim())
    if(!/^[a-f0-9-]{36}$/.test(id??''))continue
    name=project||name
    rows.push({name,query,id})
  }
  assert.deepEqual([...new Set(rows.map(r=>r.name))],names)
  assert.equal(new Set(rows.map(r=>r.id)).size,13)
  return rows
}

function inventory(root,b){
  const files=[]
  for(const folder of Object.values(folders)){
    for(const file of readdirSync(join(root,folder)).sort()){
      const path=folder+'/'+file
      const {digest}=verifySource(root,b.project_id,path)
      files.push({path,folder,digest})
    }
  }
  return files
}

function turn(host,root,n){
  const timestamp='2026-12-13T00:00:0'+n+'.000Z'
  const user='P6 synthetic '+n,answer='response '+n
  const rows=host==='codex'?[
    ...(n===1?[{type:'session_meta',payload:{cwd:root,id:'same-session'}}]:[]),
    {type:'event_msg',payload:{type:'task_started'}},
    {type:'event_msg',payload:{type:'user_message',message:user,id:'u'+n}},
    {type:'event_msg',payload:{type:'agent_message',message:answer,id:'a'+n}},
    {type:'event_msg',payload:{type:'task_complete'}}
  ]:[
    {type:'user',uuid:'u'+n,provenance:'real_user',message:host==='claude'?
      {role:'user',content:user}:{role:'user',parts:[{text:user}]}},
    {type:'assistant',uuid:'a'+n,message:host==='claude'?
      {role:'assistant',content:answer,stop_reason:'end_turn'}:{role:'model',parts:[{text:answer}]}}
  ].map(row=>({...row,cwd:root,sessionId:'same-session'}))
  return rows.map(row=>JSON.stringify({...row,timestamp})+'\n').join('')
}

async function increment(b,other,host){
  const source=join(b.root,host+'.jsonl')
  writeFileSync(source,turn(host,b.root,1),{flag:'wx'})
  const denied=await scanSource(other,host,source)
  assert.equal(denied.reason,'PROJECT_MISMATCH')
  const sync=async expected=>{
    const plan=await syncSource(b,host,source,{})
    assert.equal(plan.added,expected)
    const saved=await syncSource(b,host,source,{},plan.digest)
    assert.equal(saved.added,expected)
    return saved.session_key
  }
  const key=await sync(2)
  const first=showSession(b,key).events
  assert.equal(first.length,2)
  const file=join(data(home(),b),'sessions',key,first[0].segment_id+'.jsonl')
  const before=stamp(file)
  const more=turn(host,b.root,2)
  appendFileSync(source,more.slice(0,-1))
  await assert.rejects(syncSource(b,host,source,{}),/INCOMPLETE_TURN/)
  assert.deepEqual(showSession(b,key).events,first)
  appendFileSync(source,'\n')
  assert.equal(await sync(2),key)
  assert.equal(await sync(0),key)
  assert.equal(stamp(file),before)
  const events=showSession(b,key).events
  assert.deepEqual(events.slice(0,2),first)
  assert.deepEqual(events.map(e=>e.seq),[0,1,2,3])
  assert.equal(events[3].body,'response 2')
  assert.throws(()=>showSession(other,key),/INVALID_REFERENCE/)
  renameSync(source,source+'.offline')
  return {key,digest:hash(JSON.stringify(events))}
}

async function rehearse(tmp){
  const rows=baseline(),live=home()
  const registered=JSON.parse(read(join(live,'bindings.json')))
  const sources=names.map(name=>{
    const group=registered.filter(b=>basename(b.root)===name)
    assert.equal(group.length,1)
    const b=forServer(group[0].binding_id,group[0].root)
    const root=data(live,b)
    const files=inventory(root,b)
    const matches=rows.filter(r=>r.name===name)
    const evidence=new Set()
    for(const {id} of matches){
      const {record}=verifySource(root,b.project_id,'wiki/'+id+'.md')
      for(const ref of record.refs)if(ref.relation==='evidence')evidence.add(ref.dst)
    }
    return {name,b,root,files,matches,evidence}
  })
  assert.equal(new Set(sources.map(s=>s.b.project_id)).size,6)
  process.env.MOONSHOT_MEMORY_HOME=join(tmp,'memory')
  delete process.env.MOONSHOT_MEMORY_SHARE
  const bindings=sources.map(({name,b,files,root})=>{
    const path=join(tmp,name)
    mkdirSync(path)
    const git=(...args)=>execFileSync('git',args,{cwd:path,encoding:'utf8',stdio:['ignore','pipe','pipe']})
    git('init','-q')
    assert.equal(git('remote').trim(),'')
    const local=bind(path,b.project_id)
    const dest=data(home(),local)
    for(const {path,folder,digest} of files){
      // Decoding and re-encoding v1 can reorder keys and invalidate reference hashes.
      const bytes=readFileSync(join(root,path))
      assert.equal(hash(bytes),digest)
      mkdirSync(join(dest,folder),{recursive:true})
      writeFileSync(join(dest,path),bytes,{flag:'wx'})
    }
    withProject(local,p=>assert.equal(p.diagnostics.length,0),true)
    return local
  })
  const keys=new Set()
  for(const [i,b] of bindings.entries()){
    const {name,matches,files}=sources[i]
    process.chdir(b.root)
    const client=new Client({name:'p6-isolated',version:'1'})
    try{
      await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve',b.binding_id],
        cwd:b.root,stderr:'pipe',env:{MOONSHOT_MEMORY_HOME:home()}}))
      const search=async()=>{
        const results=[]
        for(const {query,id} of matches){
          const r=await client.callTool({name:'memory_recall',arguments:{query}})
          assert.ok(!r.isError && r.structuredContent.coverage==='both_searched')
          assert.ok(r.structuredContent.wiki.some(w=>w.id===id&&w.review==='approved'))
          assert.equal(r.structuredContent.conflicts.length+r.structuredContent.missing_source_ids.length,0)
          results.push(hash(JSON.stringify(r.structuredContent)))
        }
        return results
      }
      const before=await search()
      const saved=[]
      for(const host of hosts)saved.push(await increment(b,bindings[(i+1)%bindings.length],host))
      const sessions=sessionStatus(b).sessions
      assert.equal(sessions.length,3)
      assert.ok(sessions.every(s=>s.events===4&&s.segments===2))
      assert.deepEqual(await search(),before)
      assert.deepEqual(transaction(b,true,rebuildSessions),{sessions:3,events:12})
      for(const {key,digest} of saved){
        keys.add(key)
        assert.equal(hash(JSON.stringify(showSession(b,key).events)),digest)
      }
      assert.deepEqual(await search(),before)
      const foreign=rows.filter(r=>r.name!==name).map(r=>r.id)
      assert.equal(history(b,'isolate',{ids:foreign.join(',')}).unavailable_ids.length,foreign.length)
      const references=sources[(i+1)%sources.length].evidence
      assert.ok(references.size)
      assert.equal(history(b,'isolate',{ids:[...references].join(',')}).unavailable_ids.length,references.size)
      const pending=withProject(b,p=>reviewTask(p,task).pending.length)
      assert.deepEqual(inventory(data(home(),b),b),files)
      console.log(JSON.stringify({name,records:files.length,wiki:matches.length,isolated:foreign.length,foreign_evidence:references.size,
        synthetic_sessions:sessions.length,initial:6,increment:6,replay_added:0,pending}))
    }finally{await client.close()}
  }
  assert.equal(keys.size,18)
  for(const {root,b,files} of sources)assert.deepEqual(inventory(root,b),files)
}

if(process.argv.length!==3||process.argv[2]!=='--isolated-v1'||!existsSync(entry)){
  throw Error('Build first, then run with --isolated-v1 to rehearse with the six registered v1 copies.')
}
const tmp=mkdtempSync(join(tmpdir(),'moonmem-p6-'))
try{
  await rehearse(tmp)
  console.log('P6 isolated v1 and synthetic increments PASS')
}catch(error){
  // Never print source data, identifiers, paths or assertion diffs.
  const line=error.stack?.match(/session-rollout\.mjs:(\d+)/)?.[1]
  console.error('P6 rehearsal failed',error.code??'ERROR','line',line)
  process.exitCode=1
}finally{
  process.chdir(cwd)
  rmSync(tmp,{recursive:true,force:true,maxRetries:3})
}
