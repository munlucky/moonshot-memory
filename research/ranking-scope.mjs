import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { benchmarkEnv } from './stage0/latency.mjs'
import { base, hash, requestId, reviewDigest } from '../dist/domain/records.js'
import { propose } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'

const baseline = '65c6ff9238797416aa94d08e913560a591e418b1'
const seed = 20261218
const samples = 20
const root = resolve(import.meta.dirname,'..')
const versions = ['baseline','candidate']
const layers = ['wiki','evidence']
const round = x => Math.round(x*100)/100
const stats = xs => {
  assert.ok(xs.length && xs.every(x=>Number.isFinite(x) && x>=0))
  const sorted = [...xs].sort((a,b)=>a-b)
  return [.5,.95].map(q=>round(sorted[Math.ceil(q*xs.length)-1]))
}

// Compile the pinned sources against the same offline installation, without changing HEAD.
function compile(dir) {
  const git = (args,input) => execFileSync('git',['--git-dir=.git',...args],{
    cwd:root,input,maxBuffer:32*1024*1024,env:{...benchmarkEnv(dir),
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_ALLOW_PROTOCOL:'file'}})
  const files = git(['ls-tree','-r','--name-only',baseline,'--','src','tsconfig.json','package.json',
    'docs/sot/index.sql','docs/sot/mcp-tools.v1.json']).toString().trim().split('\n')
  const blobs = git(['cat-file','--batch'],files.map(name=>baseline+':'+name+'\n').join(''))
  let offset = 0
  for (const name of files) {
    const end = blobs.indexOf(10,offset)
    const header = blobs.toString('ascii',offset,end).match(/^\w+ blob (\d+)$/)
    assert.ok(header,name)
    const file = join(dir,name)
    mkdirSync(dirname(file),{recursive:true})
    offset = end+1+Number(header[1])
    writeFileSync(file,blobs.subarray(end+1,offset))
    offset++
  }
  execFileSync(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'-p',dir],
    {cwd:root,env:benchmarkEnv(dir),timeout:120000})
  return join(dir,'dist/cli/main.js')
}

const words = ['oak','elm','pine','fir','yew','ash','검색','캐시','rank-order','birch']
function populate(binding,size) {
  let state = seed
  const pick = () => {
    state = (Math.imul(state,1664525)+1013904223) >>> 0
    return words[(state>>>8)%words.length]
  }
  const records = []
  // Fixed IDs and times prevent wall-clock ties from deciding the synthetic ranking.
  withProject(binding,p=>{
    for (let i=0;i<size/4;i++) {
      const task_id = 'T'+(i%5)
      function row(text,kind) {
        const id = requestId(binding.project_id,kind,String(i))
        return {...base(binding.project_id,task_id,text,id),
          recorded_at:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()}
      }
      const topic = pick()
      const label = topic+' '+pick()+' probe '+i
      const check = row(label+' passed','check')
      const evidence = {...check,kind:'evidence',label,source:'check',observed:'passed',
        observed_at:check.recorded_at,exit_code:0,watched:[],refs:[]}
      p.save(evidence)
      const claim = [topic,pick(),...Array.from({length:i%4},pick),'rule',i].join(' ')
      const offer = (request_id,body) => propose(p,{task_id,request_id,kind:'decision',basis:'user_statement',
        evidence_ids:[check.id],claim:body}).proposal_id
      const note = offer('accepted'+i,claim)
      const parent = p.lookup(note)
      const refs = [{relation:'proposal',dst:note,expected_digest:parent.digest},...parent.record.refs]
      const doc = row(claim,'decision')
      const wiki = {...doc,kind:'wiki',type:'decision',title:claim,body:claim,refs,
        verified:[{by:'user',at:doc.recorded_at}],review_digest:reviewDigest(refs,claim)}
      p.save(wiki)
      offer('pending'+i,'elm elm '+pick())
      records.push(wiki,evidence)
    }
    assert.equal(p.entries.size,size)
  })
  return records
}

// Only the research oracle materializes separate eligible corpora, outside timing.
function oracle(records,task_id,kind) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE VIRTUAL TABLE search USING fts5(title,body,tokenize='unicode61',prefix='2 3');
    CREATE TABLE meta(rid INTEGER PRIMARY KEY,id TEXT,recorded_at TEXT)`)
  const add = db.prepare('INSERT INTO search(title,body) VALUES (?,?)')
  const meta = db.prepare('INSERT INTO meta VALUES (?,?,?)')
  for (const r of records) {
    if (r.kind!==kind || (task_id && task_id!==r.task_id)) continue
    const rid = add.run(r.title ?? r.label,r.summary).lastInsertRowid
    meta.run(rid,r.id,r.recorded_at)
  }
  const rank = db.prepare(`SELECT id FROM search JOIN meta ON meta.rid=search.rowid WHERE search MATCH ?
    ORDER BY (title=?) DESC,bm25(search,4,1),recorded_at DESC,id ASC LIMIT 3`)
  return {close:()=>db.close(),ids:q=>rank.all(q.split(' ').map(w=>'"'+w+'"*').join(' OR '),q).map(r=>r.id)}
}

function plan(records) {
  const cases = []
  for (const task_id of ['T0',undefined]) {
    const refs = layers.map(k=>oracle(records,task_id,k))
    try {
      for (const repeat of [true,false]) {
        const group = (task_id?'narrow':'broad')+(repeat?'Repeat':'Varied')
        for (let i=0;i<samples;i++) {
          const query = repeat?'oak elm': words[i%10]+' '+words[(i+(i<10?1:3))%10]
          const args = task_id?{query,task_id}:{query}
          cases.push({group,args,expected:refs.map(r=>r.ids(query))})
        }
      }
    } finally { for (const ref of refs) ref.close() }
  }
  return cases
}

// Count canonical reads in the actual server. Attach counters only to stderr traces.
function instrument() {
  return `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const {openSync,closeSync,readFileSync,writeSync} = fs
const files = new Set()
let reads = 0
const canonical = path => typeof path==='string' && /[\\\\/](wiki|notes|evidence)[\\\\/]/.test(path)
fs.openSync = (path,...args)=>{
  const fd = openSync(path,...args)
  if (canonical(path)) files.add(fd)
  return fd
}
fs.closeSync = fd=>{files.delete(fd);return closeSync(fd)}
fs.readFileSync = (path,...args)=>{
  if (canonical(path) || files.has(path)) reads++
  return readFileSync(path,...args)
}
fs.writeSync = (fd,line,...args)=>{
  if (fd===2 && typeof line==='string' && line.startsWith('{"source":"moonmem.trace"')) {
    line = JSON.stringify({...JSON.parse(line),reads})+'\\n'
    reads = 0
  }
  return writeSync(fd,line,...args)
}
syncBuiltinESMExports()`
}

async function server(entry,binding,env,probe) {
  const client = new Client({name:'rank-bench',version:'1'})
  const transport = new StdioClientTransport({command:process.execPath,args:['--import',probe,entry,'serve'],
    cwd:binding.root,stderr:'pipe',env:{...env,MOONSHOT_MEMORY_BINDING:binding.binding_id,MOONSHOT_MEMORY_TRACE:'1'}})
  const traces = []
  let buffer = ''
  transport.stderr.setEncoding('utf8')
  transport.stderr.on('data',chunk=>{
    buffer += chunk
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop()
    for (const line of lines) if (line.startsWith('{"source":"moonmem.trace"')) {
      const trace = JSON.parse(line)
      if (trace.op==='memory_recall') traces.push(trace)
    }
  })
  const start = performance.now()
  try { await client.connect(transport) }
  catch (e) { await client.close(); throw e }
  const ready = round(performance.now()-start)
  return {ready,close:()=>client.close(),async call({args,expected}) {
    const begin = performance.now()
    const response = await client.callTool({name:'memory_recall',arguments:args})
    const wall = performance.now()-begin
    assert.ok(!response.isError)
    const data = response.structuredContent
    assert.deepEqual(data,JSON.parse(response.content[0].text))
    assert.equal(data.coverage,'both_searched')
    assert.deepEqual([data.conflicts,data.missing_source_ids],[[],[]])
    for (let i=0;!traces.length && i<100;i++) await wait(10)
    assert.equal(traces.length,1)
    const {reads,phases,outcome} = traces.shift()
    assert.equal(outcome,'ok')
    assert.equal(phases.commit,undefined)
    const ids = layers.map(k=>data[k].map(r=>r.id))
    const requested = new Set([...ids.flat(),...data.wiki.flatMap(r=>r.source_ids)])
    assert.equal(reads,requested.size)
    const hits = expected.reduce((n,layer,i)=>n+layer.filter(id=>ids[i].includes(id)).length,0)
    return {ids,wall,service:phases.service,reads,hits,lost:expected.flat().length-hits,
      exact:JSON.stringify(ids)===JSON.stringify(expected)}
  }}
}

function snapshot(data) {
  return ['evidence','notes','wiki'].flatMap(folder=>readdirSync(join(data,folder)).sort().map(name=>{
    const file = join(data,folder,name)
    return [folder,name,statSync(file,{bigint:true}).mtimeNs,hash(readFileSync(file))]
  }))
}

function summary(rows) {
  const sum = key => rows.reduce((n,row)=>n+Number(row[key]),0)
  return {wall:stats(rows.map(r=>r.wall)),service:stats(rows.map(r=>r.service)),
    hits:sum('hits'),lost:sum('lost'),exact:sum('exact'),reads:sum('reads')}
}

async function measure(size,dir,entries,probe) {
  const env = benchmarkEnv(dir)
  process.env.MOONSHOT_MEMORY_HOME = env.MOONSHOT_MEMORY_HOME
  const repo = join(dir,'repo')
  mkdirSync(repo,{recursive:true})
  const binding = bind(repo,'00000000-0000-4000-8000-000000000001')
  const records = populate(binding,size)
  const cases = plan(records)
  const data = join(env.MOONSHOT_MEMORY_HOME,'projects',binding.project_id)
  const before = snapshot(data)
  assert.equal(before.length,size)
  const monitor = new DatabaseSync(join(data,'index.sqlite'),{readOnly:true})
  const version = () => monitor.prepare('PRAGMA data_version').get().data_version
  const initial = version()
  const clients = {}
  const start = {baseline:[],candidate:[]}
  const groups = {}
  try {
    for (let pass=0;pass<2;pass++) {
      for (const key of pass?[...versions].reverse():versions) {
        await clients[key]?.close()
        const client = clients[key] = await server(entries[key],binding,env,probe)
        const first = await client.call(cases[0])
        if (key==='candidate') assert.ok(first.exact)
        if (pass) assert.deepEqual(first.ids,start[key][0].ids)
        start[key].push({ready:client.ready,first:round(first.wall),ids:first.ids})
      }
    }
    for (const [i,item] of cases.entries()) {
      const group = groups[item.group] ??= {baseline:[],candidate:[],same:0}
      const pair = {}
      for (const key of i%2?[...versions].reverse():versions) {
        const r = pair[key] = await clients[key].call(item)
        if (key==='candidate') assert.deepEqual(r.ids,item.expected)
        if (item.group.endsWith('Repeat') && group[key].length) assert.deepEqual(r.ids,group[key][0].ids)
        group[key].push(r)
      }
      if (JSON.stringify(pair.baseline.ids)===JSON.stringify(pair.candidate.ids)) group.same++
    }
    assert.equal(version(),initial)
    assert.deepEqual(snapshot(data),before)
    for (const key of versions) start[key] = start[key].map(({ready,first})=>[ready,first])
    for (const group of Object.values(groups)) {
      for (const key of versions) group[key] = summary(group[key])
      assert.equal(group.candidate.exact,samples)
      assert.ok(group.candidate.hits>0 && group.candidate.reads>0)
    }
    console.log(JSON.stringify({size,start,groups,commits:0,changedSources:0}))
  } finally {
    monitor.close()
    for (const client of Object.values(clients)) await client.close()
  }
}

assert.deepEqual(process.argv.slice(2),['--verify'])
const dir = mkdtempSync(join(root,'dist','rank-bench-'))
try {
  const entries = {baseline:compile(dir),candidate:join(root,'dist/cli/main.js')}
  const probe = join(dir,'probe.mjs')
  writeFileSync(probe,instrument())
  console.log(JSON.stringify({baseline,seed,samples,node:process.version,platform:process.platform}))
  for (const size of [100,1000]) await measure(size,join(dir,String(size)),entries,pathToFileURL(probe).href)
} finally { rmSync(dir,{recursive:true,force:true,maxRetries:3}) }
