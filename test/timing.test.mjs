import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const entry = resolve('dist/cli/main.js')
const envKey = 'MOONSHOT_MEMORY_TRACE'
const marker = 'private-input-do-not-copy-5185'
const traces = text => text.split(/\r?\n/).filter(line => line.startsWith('{"source":"moonmem.trace"')).map(line => JSON.parse(line))

function one(rows, scope, op, outcome) {
  const found = rows.filter(x => x.scope === scope && x.op === op && x.outcome === outcome)
  assert.equal(found.length,1,JSON.stringify(rows))
  const row = found[0]
  assert.ok(Number.isFinite(row.ms) && row.ms >= 0)
  for (const ms of Object.values(row.phases)) assert.ok(Number.isFinite(ms) && ms >= 0)
  return row
}

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(),'moonmem-trace-'))
  const env = {...process.env,MOONSHOT_MEMORY_HOME:join(cwd,'home')}
  delete env[envKey]
  delete env.MOONSHOT_MEMORY_BINDING
  t.after(() => rmSync(cwd,{recursive:true,force:true,maxRetries:3}))
  const run = (args,trace) => spawnSync(process.execPath,[entry,...args],{
    cwd,env:trace ? {...env,[envKey]:trace === true ? '1' : trace} : env,encoding:'utf8',timeout:15000
  })
  const binding = run(['bind','--root','.'])
  assert.equal(binding.status,0,binding.stderr)
  return {cwd,env,run,binding:JSON.parse(binding.stdout).binding_id}
}

test('CLI timing is off by default, redacted, and does not alter stdout or exit codes', t => {
  const {run,env} = fixture(t)
  const plain = run(['doctor'])
  const active = run(['doctor'],true)
  assert.equal(plain.status,0)
  assert.equal(active.status,0)
  assert.deepEqual(JSON.parse(active.stdout),JSON.parse(plain.stdout))
  assert.equal(traces(plain.stderr).length,0)
  assert.equal(existsSync(join(env.MOONSHOT_MEMORY_HOME,'moonmem-timing.jsonl')),false)
  const row = one(traces(active.stderr),'cli','doctor','ok')
  for (const p of ['binding','open','reconcile','service','commit']) assert.ok(p in row.phases,p)
  const bad = run([marker],true)
  assert.equal(bad.status,2)
  assert.equal(JSON.parse(bad.stdout).code,'INVALID_INPUT')
  one(traces(bad.stderr),'cli','unknown','error')
  assert.ok(!bad.stderr.includes(marker))
  const check = run(['check','--task','T1','--label',marker,'--',
    process.execPath,'-e','process.exit(7)'],true)
  assert.equal(check.status,7,check.stderr)
  assert.equal(JSON.parse(check.stdout).exit_code,7)
  one(traces(check.stderr),'cli','check','error')
  assert.ok(!check.stderr.includes(marker))
})

test('MCP timing stays on stderr for successful and rejected requests', async t => {
  const {cwd,env,binding} = fixture(t)
  for (const enabled of [false,true]) {
    const client = new Client({name:'trace-test',version:'1'})
    const transport = new StdioClientTransport({
      command:process.execPath,args:[entry,'serve'],cwd,stderr:'pipe',
      env:{...env,MOONSHOT_MEMORY_BINDING:binding,[envKey]:enabled ? '1' : '0'}
    })
    let stderr = ''
    assert.ok(transport.stderr)
    transport.stderr.setEncoding('utf8')
    transport.stderr.on('data',chunk => { stderr += chunk })
    try {
      await client.connect(transport)
      assert.equal((await client.listTools()).tools.length,6)
      const ok = await client.callTool({name:'memory_recall',arguments:{query:marker}})
      assert.ok(!ok.isError,JSON.stringify(ok))
      assert.equal(ok.structuredContent.coverage,'both_searched')
      const bad = await client.callTool({name:'memory_recall',arguments:{query:[]}})
      assert.equal(bad.isError,true)
      assert.equal(JSON.parse(bad.content[0].text).code,'INVALID_INPUT')
      for(let i=0;enabled && traces(stderr).filter(row => row.scope === 'mcp').length<3 && i<20;i++)
        await setTimeout(50)
      if (!enabled) assert.equal(traces(stderr).length,0)
      else {
        const rows = traces(stderr)
        one(rows,'mcp','tools/list','ok')
        const success = one(rows,'mcp','memory_recall','ok')
        for(const p of ['binding','open','reconcile','service','schema','response']) assert.ok(p in success.phases,p)
        assert.ok(!('commit' in success.phases),'warm recall does not take a writer commit')
        one(rows,'mcp','memory_recall','error')
        assert.ok(!stderr.includes(marker) && !stderr.includes(cwd))
      }
    } finally { await client.close() }
  }
})

test('binding diagnostics never change wire errors or log arbitrary tool names',async t=>{
  const {cwd,env,binding}=fixture(t)
  const results=[]
  for (const enabled of [false,true]) {
    const client=new Client({name:'trace-test',version:'1'})
    const transport=new StdioClientTransport({
      command:process.execPath,args:[entry,'serve',marker],cwd,stderr:'pipe',
      env:{...env,MOONSHOT_MEMORY_BINDING:binding,[envKey]:enabled?'1':'0'}
    })
    let stderr=''
    transport.stderr.on('data',chunk=>{stderr+=chunk})
    try {
      await client.connect(transport)
      const result=await client.callTool({name:marker,arguments:{query:marker}})
      assert.equal(JSON.parse(result.content[0].text).code,'UNBOUND')
      results.push(result)
    } finally {await client.close()}
    if (enabled) assert.equal(one(traces(stderr),'mcp','unknown','error').failure,'binding_conflict')
    else assert.deepEqual(traces(stderr),[])
    assert.ok(!stderr.includes(marker) && !stderr.includes(binding) && !stderr.includes('moonmem-trace-'))
  }
  assert.deepEqual(results[0],results[1])
})

test('Windows-friendly file mode exposes actual MCP calls even when stderr is hidden', async t => {
  const {cwd,env,binding,run} = fixture(t)
  const path = join(env.MOONSHOT_MEMORY_HOME,'moonmem-timing.jsonl')
  const client = new Client({name:'hidden-stderr-test',version:'1'})
  const transport = new StdioClientTransport({
    command:process.execPath,args:[entry,'serve'],cwd,stderr:'ignore',
    env:{...env,MOONSHOT_MEMORY_BINDING:binding,[envKey]:'file'}
  })
  try {
    await client.connect(transport)
    assert.equal((await client.listTools()).tools.length,6)
    const results = await Promise.all([
      client.callTool({name:'memory_recall',arguments:{query:marker}}),
      client.callTool({name:'memory_resume',arguments:{}}),
      client.callTool({name:'memory_recall',arguments:{query:[]}})
    ])
    assert.equal(results[0].structuredContent.coverage,'both_searched')
    assert.ok(!results[1].isError)
    assert.equal(JSON.parse(results[2].content[0].text).code,'INVALID_INPUT')
    const log = readFileSync(path,'utf8')
    assert.ok(!log.includes(marker) && !log.includes(cwd) && !log.includes(binding))
    const rows = traces(log)
    one(rows,'mcp','tools/list','ok')
    one(rows,'mcp','memory_resume','ok')
    one(rows,'mcp','memory_recall','ok')
    one(rows,'mcp','memory_recall','error')
  } finally { await client.close() }
  const original = readFileSync(path,'utf8')
  assert.equal(run(['doctor']).status,0)
  assert.equal(readFileSync(path,'utf8'),original)
  assert.equal(run(['doctor'],'file').status,0)
  one(traces(readFileSync(path,'utf8')),'cli','doctor','ok')
})

test('a full or unavailable file sink preserves CLI output and its stderr fallback', t => {
  const {env,run} = fixture(t)
  const path = join(env.MOONSHOT_MEMORY_HOME,'moonmem-timing.jsonl')
  mkdirSync(path)
  const dir = run(['doctor'],'file')
  assert.equal(dir.status,0)
  assert.equal(JSON.parse(dir.stdout).fts5,true)
  one(traces(dir.stderr),'cli','doctor','ok')
  assert.ok(statSync(path).isDirectory())
  rmSync(path,{recursive:true,maxRetries:3})
  writeFileSync(path,'')
  const limit = 4 * 1024 * 1024
  truncateSync(path,limit)
  const full = run(['doctor'],'file')
  assert.equal(full.status,0)
  assert.equal(statSync(path).size,limit)
  one(traces(full.stderr),'cli','doctor','ok')
})
