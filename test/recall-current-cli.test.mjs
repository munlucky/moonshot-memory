import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const entry = resolve('dist/cli/main.js')
const input = {query:'cache'}
const current = ['recall','--current']

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(),'current-cli-'))
  t.after(()=>rmSync(temp,{recursive:true,force:true,maxRetries:3}))
  const cwd = join(temp,'project')
  mkdirSync(cwd)
  const home = join(temp,'home')
  const env = {...process.env,MOONSHOT_MEMORY_HOME:home}
  delete env.MOONSHOT_MEMORY_BINDING
  delete env.MOONSHOT_MEMORY_STRICT_RECALL
  delete env.MOONSHOT_MEMORY_TRACE
  function run(args,data,status=0,nodeArgs=[]) {
    const r = spawnSync(process.execPath,[...nodeArgs,entry,...args],{
      cwd,env,input:JSON.stringify(data),encoding:'utf8',timeout:15000})
    assert.equal(r.status,status,r.stdout+r.stderr)
    return r
  }
  const cli = (...params)=>JSON.parse(run(...params).stdout)
  const write = value=>writeFileSync(join(cwd,'module.js'),value)
  return {cli,run,write,cwd,home}
}

test('current is a CLI recall flag only, with binding and historical query checks',t=>{
  const {cli,run} = fixture(t)
  assert.equal(cli(current,input,3).code,'UNBOUND')
  cli(['bind','--root','.'])
  for (const [args,data] of [
    [current,{...input,include_superseded:true}],
    [['recall'],{...input,current:true}],
    [current,{...input,current:false}],
    [['recall','--current=false'],input],
    [['read','--current'],{ids:[]}],
    [['resume','--current']], [['status','--current']], [['launch','codex','--current']]
  ]) assert.deepEqual(cli(args,data,2),{code:'INVALID_INPUT',retryable:false})
  assert.equal(run(['serve','--current'],undefined,2).stdout,'')
  const empty = {wiki:[],evidence:[],coverage:'both_searched',conflicts:[],missing_source_ids:[]}
  assert.deepEqual(cli(['recall'],{...input,include_superseded:true}),empty)
  assert.deepEqual(cli(current,{...input,include_superseded:false}),{...empty,selection:'applied',withheld:[]})
})

test('CLI environment comparison is opt-in and MCP v1 keeps the ordinary result',async t=>{
  const {cli,cwd,home,write} = fixture(t)
  const {binding_id} = cli(['bind','--root','.'])
  write('same')
  const environment = 'a'.repeat(64)
  const {evidence_id:id} = cli(['check','--task','T','--watch','module.js','--environment',environment,
    '--label','cache previous','--',process.execPath,'-e','process.exit(0)'])
  const ordinary = cli(['recall'],input)
  assert.equal(ordinary.evidence[0].comparison,'unknown')
  assert.deepEqual(cli(current,input),{...ordinary,selection:'applied',withheld:[]})
  assert.equal(cli([...current,'--environment',environment],input).evidence[0].comparison,'matched')
  const changed = cli([...current,'--environment','b'.repeat(64)],input)
  assert.deepEqual(changed.withheld,[{id,kind:'evidence',reason:'changed_check'}])
  assert.deepEqual(changed.evidence,[])
  write('changed')
  const before = cli(['recall'],input)
  assert.equal(before.evidence[0].comparison,'changed')
  assert.deepEqual(cli(current,input),changed)
  assert.deepEqual(cli(['recall'],input),before)
  assert.equal(cli(['read'],{ids:[id]}).records[0].excerpt,before.evidence[0].summary)
  const client = new Client({name:'current-test',version:'1'})
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[entry,'serve','--v1-only',binding_id],cwd,env:{MOONSHOT_MEMORY_HOME:home}}))
    const call = args=>client.callTool({name:'memory_recall',arguments:args})
    assert.deepEqual((await call(input)).structuredContent,before)
    const error = await call({...input,current:true})
    assert.equal(error.isError,true)
    assert.equal(JSON.parse(error.content[0].text).code,'INVALID_INPUT')
    assert.deepEqual((await call(input)).structuredContent,before)
  } finally { await client.close() }
})

// Count verifySource's descriptor reads and watched file reads in the child only.
const probe = `
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  import { resolve } from 'node:path'
  const read = fs.readFileSync
  const counts = {records:0, watched:0}
  fs.readFileSync = function(file,...args) {
    if (typeof file==='number' && file>2) counts.records++
    if (file===resolve('module.js')) counts.watched++
    return read(file,...args)
  }
  syncBuiltinESMExports()
  process.on('exit',()=>console.error(JSON.stringify(counts)))
`

test('warm CLI reads at most one additional proposal per returned decision and never rechecks shared files',t=>{
  const {cli,run,write} = fixture(t)
  cli(['bind','--root','.'])
  write('before')
  const {evidence_id} = cli(['check','--task','T','--label','cache previous','--watch','module.js',
    '--',process.execPath,'-e','process.exit(0)'])
  const proposals = []
  for (const basis of ['observed','user_statement','observed']) {
    const request_id = 'choice'+proposals.length
    const {proposal_id} = cli(['propose'],{request_id,task_id:'T',claim:'cache '+request_id,
      basis,kind:'decision',evidence_ids:[evidence_id]})
    proposals.push(proposal_id)
    const {digest} = cli(['review',proposal_id])
    cli(['approve',proposal_id,'--digest',digest])
  }
  write('after')
  cli(['recall'],input)
  for (const limit of [1,3]) {
    const measure = args=>{
      const r = run(args,{...input,limit},0,['--import','data:text/javascript,'+encodeURIComponent(probe)])
      return {body:JSON.parse(r.stdout),counts:JSON.parse(r.stderr.trim().split('\n').at(-1))}
    }
    const plain = measure(['recall'])
    const selected = measure(current)
    assert.equal(plain.body.wiki.length,limit)
    assert.deepEqual(plain.counts,{records:limit+1,watched:1})
    assert.deepEqual(selected.counts,{records:2*limit+1,watched:1})
    assert.deepEqual(selected.body.wiki,plain.body.wiki.filter(row=>row.summary==='cache choice1'))
    for (const secret of [...proposals,'cache previous','cache choice0','cache choice2'])
      assert.ok(!JSON.stringify(selected.body).includes(secret))
  }
})
