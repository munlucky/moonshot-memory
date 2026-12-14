import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { agyScope } from './fixtures/agy-scope.mjs'
import { conversationId } from './fixtures/agy.mjs'
import { handleStop } from '../dist/cli/agy-stop.js'
import { checkpoint, showSession } from '../dist/store/sessions.js'
import { disableSync, enableSync, pauseSync, runSync } from '../dist/adapters/sessions/sync.js'

const main=resolve('dist/cli/main.js')
const name='moonmem-agy-stop'
function fixture(t,source='agy_cli') {
  const f=agyScope(t)
  const {temp,root,binding,home,manifest,copy,save}=f
  const a=copy(source)
  const fake=join(temp,'isolated home')
  const config=join(fake,'.gemini','config','hooks.json')
  mkdirSync(dirname(config),{recursive:true})
  const env={...process.env,HOME:fake,USERPROFILE:fake,MOONSHOT_MEMORY_HOME:home}
  delete env.MOONSHOT_MEMORY_BINDING
  const options={cwd:fake,env,encoding:'utf8',timeout:8000}
  const setup=(flags=[],status=0)=>{
    const r=spawnSync(process.execPath,[main,'setup','agy','--hook',...flags],options)
    assert.equal(r.status,status,r.stdout+r.stderr)
    assert.doesNotMatch(r.stdout+r.stderr,/PRIVATE|lastUserInput/)
    return JSON.parse(r.stdout)
  }
  function install(flags=[]) {
    const {digest}=setup([...flags,'--dry-run'])
    assert.equal(setup([...flags,'--apply',digest]).status,'applied')
    return digest
  }
  const payload={hookEventName:'Stop',conversationId,rootConversationId:conversationId,
    workspacePaths:[root],transcriptPath:a.path,terminationReason:'NO_TOOL_CALL',
    fullyIdle:true,continuationActive:false,executionNum:0,error:'',
    lastUserInput:'PRIVATE_INPUT',cwd:temp}
  const enable=(entries=[a.entry])=>{
    save(entries)
    enableSync(binding,manifest,enableSync(binding,manifest).digest)
  }
  const state=()=>readFileSync(join(home,'projects',binding.project_id,'collection','sync-state.json'),'utf8')
  return {...f,a,config,setup,install,options,payload,enable,state}
}

test('opt-in Stop preserves other handlers, MCP, instructions and exact bytes on disable/restore',t=>{
  const {config,setup,install,home}=fixture(t)
  const mcp=join(dirname(config),'mcp_config.json'),guide=join(dirname(dirname(config)),'GEMINI.md')
  for (const file of [mcp,guide]) writeFileSync(file,'PRIVATE_SETTING')
  const old='\uFEFF{\r\n "user":{"Stop":[{"command":"PRIVATE"}]}, "n":9007199254740993\r\n}'
  writeFileSync(config,old)
  const preview=setup(['--dry-run'])
  assert.equal(readFileSync(config,'utf8'),old)
  assert.equal(existsSync(join(home,'setup')),false)
  writeFileSync(config,old+' ')
  setup(['--apply',preview.digest],3)
  writeFileSync(config,old)
  const digest=install()
  const installed=readFileSync(config,'utf8')
  assert.ok(installed.endsWith(old.slice(2)))
  assert.doesNotMatch(readFileSync(join(home,'setup',digest+'.json'),'utf8'),/PRIVATE|command/)
  assert.equal(setup().status,'configured')
  const off=install(['--disable'])
  assert.equal(setup(['--diagnose']).status,'disabled')
  assert.equal(JSON.parse(readFileSync(config,'utf8').slice(1))[name].enabled,false)
  setup(['--restore',off])
  assert.equal(readFileSync(config,'utf8'),installed)
  writeFileSync(config,installed+' ')
  setup(['--restore',digest],3)
  assert.equal(readFileSync(config,'utf8'),installed+' ')
  writeFileSync(config,installed)
  setup(['--restore',digest])
  assert.equal(readFileSync(config,'utf8'),old)
  for (const file of [mcp,guide]) assert.equal(readFileSync(file,'utf8'),'PRIVATE_SETTING')
  for (const value of ['{"moonmem-agy-stop":{"Stop":[]}}',installed.replace('{','{"moonmem-agy-stop":{},')]) {
    writeFileSync(config,value)
    setup(['--dry-run'],3)
    assert.equal(readFileSync(config,'utf8'),value)
  }
})

test('installed command consumes stdin without MCP or bound cwd, always allows stop, and honors disable',t=>{
  const {install,config,options,enable,payload,setup,binding,key}=fixture(t)
  const digest=install()
  const command=JSON.parse(readFileSync(config,'utf8'))[name].Stop[0].command
  const invoke=input=>{
    const r=spawnSync(command,[],{...options,shell:true,input})
    assert.equal(r.status,0,r.stderr)
    assert.deepEqual(JSON.parse(r.stdout),{decision:'stop'})
    assert.doesNotMatch(r.stdout+r.stderr,/PRIVATE|transcript.jsonl|EXCLUDED/)
  }
  enable()
  invoke('{"lastUserInput":"PRIVATE"')
  invoke(JSON.stringify({...payload,fullyIdle:false}))
  assert.equal(checkpoint(binding,key),undefined)
  const off=install(['--disable'])
  invoke(JSON.stringify(payload))
  assert.equal(checkpoint(binding,key),undefined)
  setup(['--restore',off])
  invoke(JSON.stringify(payload))
  invoke(JSON.stringify(payload))
  assert.equal(showSession(binding,key).events.length,2)
  setup(['--restore',digest])
  assert.equal(existsSync(config),false)
})

test('Stop validates seven required fields, ownership, optional failure and continuation signals',async t=>{
  const {a,enable,payload,state,temp,key,binding}=fixture(t)
  enable()
  const old=state()
  for (const field of ['hookEventName','conversationId','transcriptPath','workspacePaths',
    'terminationReason','fullyIdle','continuationActive']) {
    const input={...payload}
    delete input[field]
    await assert.rejects(handleStop(input),{code:'AGY_STOP_UNVERIFIED'})
  }
  for (const patch of [{workspacePaths:[]},{workspacePaths:[temp]},{workspacePaths:[binding.root,temp]},
    {hookEventName:'PreInvocation'},{transcriptPath:'transcript.jsonl'},{transcriptPath:join(temp,'transcript.jsonl')},
    {conversationId:a.cases.conflictingProject},{fullyIdle:false},{continuationActive:true},{executionNum:1},
    {terminationReason:'USER_CANCELED'},{terminationReason:'ERROR'},{terminationReason:'UNKNOWN'},
    {error:'PRIVATE'},{rootConversationId:42}]) await assert.rejects(handleStop({...payload,...patch}))
  assert.equal(state(),old)
  assert.equal(checkpoint(binding,key),undefined)
  assert.equal((await handleStop({...payload,rootConversationId:a.cases.conflictingProject})).reason,'PARENT_UNKNOWN')
  pauseSync(binding)
  await assert.rejects(handleStop(payload),{code:'SYNC_PAUSED'})
  disableSync(binding)
  await assert.rejects(handleStop(payload),{code:'SYNC_DISABLED'})
})

test('Stop reads only the targeted copy and checks stored events before accepting changes',async t=>{
  const {a,copy,enable,payload,binding,key,state}=fixture(t,'agy_app')
  const b=copy('agy_cli')
  b.review(a.cases.pair.replace('정렬','변경'))
  enable([a.entry,b.entry])
  assert.equal((await handleStop(payload)).added_events,2)
  const prior=checkpoint(binding,key)
  const previous=JSON.parse(state())
  assert.equal(Object.keys(previous.files).length,1)
  const other=await handleStop({...payload,transcriptPath:b.path})
  assert.equal(other.reason,'CONFLICT')
  assert.deepEqual(checkpoint(binding,key),prior)
  const saved=JSON.parse(state())
  assert.deepEqual(saved.sources.agy_app,previous.sources.agy_app)
  for (const [id,file] of Object.entries(previous.files)) assert.deepEqual(saved.files[id],file)
  assert.doesNotMatch(state(),/PRIVATE_INPUT|THINKING_EXCLUDED/)
  assert.equal((await runSync(binding)).held,2)
})

test('missing first attribution and unverified finals stay held until explicit review and full recovery',async t=>{
  const {a,enable,payload,binding,key}=fixture(t)
  enable([{...a.entry,conversations:[]}])
  assert.equal((await runSync(binding)).sources.agy_cli.last_error,'PROJECT_UNKNOWN')
  assert.equal((await handleStop(payload)).reason,'AGY_FINAL_UNVERIFIED')
  assert.equal(checkpoint(binding,key),undefined)
  enable()
  assert.equal((await runSync(binding)).added_events,2)
  assert.equal((await handleStop(payload)).added_events,0)
  assert.equal((await runSync(binding)).added_events,0)
})

test('concurrent Stop calls and full sync cannot duplicate a turn or overwrite a newer state',async t=>{
  const {enable,payload,binding,key}=fixture(t)
  enable()
  const races=await Promise.allSettled([handleStop(payload),handleStop(payload),runSync(binding)])
  assert.ok(races.some(r=>r.status==='fulfilled'))
  for (const r of races) if (r.status==='rejected') assert.equal(r.reason.code,'SYNC_STATE_CHANGED')
  assert.equal((await runSync(binding)).added_events,0)
  assert.equal(showSession(binding,key).events.length,2)
})
