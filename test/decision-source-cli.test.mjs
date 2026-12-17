import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, appendFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { storeSession, showSession } from '../dist/store/sessions.js'
import { derive } from '../dist/store/episodes.js'
import { hash } from '../dist/domain/records.js'
import { prepare } from '../dist/adapters/git/packet.js'

const entry=resolve('dist/cli/main.js')
const decision='cache 기본값을 유지한다.'
const body='  L0_ONLY 🌙\r\n'+decision+'\n  '
const hidden=/L0_ONLY|NEIGHBOR|PRIVATE|raw-session|raw-event/
function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'source-cli-'))
  const cwd=join(temp,'project')
  mkdirSync(cwd)
  const old=process.env.MOONSHOT_MEMORY_HOME
  const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,'home')
  const env={...process.env,HOME:temp,USERPROFILE:temp}
  delete env.MOONSHOT_MEMORY_TRACE
  delete env.MOONSHOT_MEMORY_BINDING
  t.after(()=>{
    if (old===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=old
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  function cli(args,input,status=0,dir=cwd) {
    const r=spawnSync(process.execPath,[entry,...args],{cwd:dir,env,encoding:'utf8',
      input:JSON.stringify(input),timeout:15000,windowsHide:true})
    assert.equal(r.status,status,r.stdout+r.stderr)
    assert.doesNotMatch(r.stderr,hidden)
    assert.equal(r.stdout.trim().split('\n').length,1)
    if (status) assert.doesNotMatch(r.stdout,hidden)
    return JSON.parse(r.stdout)
  }
  const b=bind(cwd)
  const {project_id}=b
  const event=(body,extra={})=>({project_id,role:'user',task_id:'T',visibility:'public',
    observed_at:'2026-12-15T10:00:00Z',body,...extra})
  const {session_key}=storeSession(b,{project_id,host:'claude',session_id:'raw-session',start:0,
    cursor:{format:'jsonl',position:100,fingerprint:hash('test')},
    events:[event('NEIGHBOR'),event(body,{event_id:'raw-event'}),event('PRIVATE',{visibility:'private'}),
      event('검사 완료',{role:'assistant'})]})
  const input={ranges:[{session_key,first_seq:1,last_seq:1}],candidate:{kind:'decision',claim:decision}}
  const {proposal_id}=derive(b,'T',input,derive(b,'T',input).digest)
  function approve() {
    const review=cli(['review',proposal_id])
    assert.doesNotMatch(JSON.stringify(review),hidden)
    return cli(['approve',proposal_id,'--digest',review.digest]).wiki_id
  }
  return {cli,b,session_key,proposal_id,approve,cwd,temp,home}
}

test('source requires an approved wiki in the current binding and returns exactly one JSON object',t=>{
  const {cli,proposal_id,approve,temp,home,b,session_key}=fixture(t)
  const source=id=>['session','source',id]
  assert.deepEqual(cli(source(proposal_id),undefined,2),{code:'INVALID_REFERENCE',retryable:false})
  const id=approve()
  const expected={wiki_id:id,decision,matches_decision:false,events:[{host:'claude',seq:1,role:'user',body}]}
  assert.deepEqual(cli(source(id)),expected)
  assert.deepEqual(cli([...source(id),'--json']),expected)
  assert.deepEqual(cli(source(id),undefined,3,temp),{code:'UNBOUND',retryable:false})
  const other=join(temp,'other')
  mkdirSync(other)
  bind(other)
  assert.deepEqual(cli(source(id),undefined,2,other),{code:'INVALID_REFERENCE',retryable:false})
  const folder=join(home,'projects',b.project_id,'sessions',session_key)
  appendFileSync(join(folder,readdirSync(folder)[0]),'PRIVATE')
  assert.deepEqual(cli(source(id),undefined,4),{code:'RECOVERY_REQUIRED',retryable:false})
})

test('no range, preview, file path, repeated flag or additional positional can request source',t=>{
  const {cli,session_key,approve}=fixture(t)
  const id=approve()
  for (const args of [[],[session_key],['raw-session'],[id,id],[id,'--json','--json'],
    [id,'--dry-run'],[id,'--source','raw-session'],[id,'--from','0'],[id,'--limit','1'],
    [id,'--digest','test'],[id,'--task','T'],[id,'--current'],[id,'--json=false']]) {
    assert.deepEqual(cli(['session','source',...args],undefined,2),{code:'INVALID_INPUT',retryable:false})
  }
  for (const args of [['session','show',id],['session','status','source'],['read','--source',id],
    ['recall','source',id],['resume','--source',id]]) {
    assert.deepEqual(cli(args,undefined,2),{code:'INVALID_INPUT',retryable:false})
  }
})

test('show stays range-based and ordinary CLI, share and MCP never acquire source fields',async t=>{
  const {cli,b,approve,session_key,home,cwd}=fixture(t)
  const id=approve()
  assert.deepEqual(cli(['session','show',session_key,'--from','0','--limit','1']),showSession(b,session_key,0,1))
  const episode=['session','episode','--task','T']
  assert.deepEqual(cli(episode,undefined,2),{code:'INVALID_REFERENCE',retryable:false})
  const {evidence_id}=cli(['check','--task','T','--',process.execPath,'-e','process.exit(0)'])
  const input={ranges:[{session_key,first_seq:3,last_seq:3}],evidence_ids:[evidence_id]}
  derive(b,'T',input,derive(b,'T',input).digest)
  const before=cli(episode)
  assert.equal(before.sources.length,1)
  assert.equal(before.sources[0].first_seq,3)
  assert.equal(cli(['session','source',id]).events[0].body,body)
  assert.deepEqual(cli(episode),before)
  const query={query:'cache'}
  const ids={ids:[id]}
  const recall=cli(['recall'],query)
  const read=cli(['read'],ids)
  assert.equal(recall.wiki[0].id,id)
  assert.equal(read.records[0].excerpt,decision)
  for (const value of [before,recall,read,cli(['resume','--task','T']),cli(['session','status'])])
    assert.doesNotMatch(JSON.stringify(value),/L0_ONLY|NEIGHBOR|PRIVATE|raw-session|raw-event|matches_decision/)
  assert.throws(()=>withProject(b,p=>prepare(p,[id])),{code:'UNSAFE_CONTENT'})
  const client=new Client({name:'source-test',version:'1'})
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve',b.binding_id],
      cwd,env:{MOONSHOT_MEMORY_HOME:home,HOME:home,USERPROFILE:home}}))
    const {tools}=await client.listTools()
    assert.ok(!tools.some(tool=>tool.name.includes('source')))
    for (const [name,args,expected] of [['memory_recall',query,recall],['memory_read',ids,read]]) {
      const result=await client.callTool({name,arguments:args})
      assert.deepEqual(result.structuredContent,expected)
      assert.doesNotMatch(JSON.stringify(result),hidden)
    }
  } finally { await client.close() }
})
