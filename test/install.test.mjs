import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { runAuto } from '../dist/store/auto-loop.js'
import { loadSyncState } from '../dist/adapters/sessions/sync-state.js'
import { scheduleSync } from '../dist/adapters/sessions/schedule.js'
import { threeHosts } from './fixtures/three-hosts.mjs'

const cli = resolve('dist/cli/main.js')
function fixture(t) {
  const user = mkdtempSync(join(tmpdir(),'moonmem-install-'))
  const home = join(user,'memory'), codex = join(user,'.codex')
  const old = process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME = home
  t.after(()=>{
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(user,{recursive:true,force:true,maxRetries:3})
  })
  // The tests may run inside an agent or a CI job, whose marks say that nobody is watching.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:CLAUDE.*|CI)$/.test(k)))
  const env = {...clean,HOME:user,USERPROFILE:user,CODEX_HOME:codex,MOONSHOT_MEMORY_HOME:home,
    MOONSHOT_MEMORY_BINDING:'',MOONSHOT_MEMORY_AUTO_CHILD:'1'}
  const repo = name => {
    const root = join(user,name)
    mkdirSync(root,{recursive:true})
    execFileSync('git',['init','-q',root],{env})
    return root
  }
  const root = repo('one')
  const path = file => join(user,file)
  const put = (file,data) => { mkdirSync(dirname(path(file)),{recursive:true}); writeFileSync(path(file),data) }
  const read = file => readFileSync(path(file),'utf8')
  const raw = (cwd,args,input='') => spawnSync(process.execPath,[cli,...args],{cwd,env,encoding:'utf8',input,timeout:15000})
  const run = (cwd,...args) => {
    const r = raw(cwd,[...args,'--json'])
    assert.equal(r.status,0,args.join(' ')+r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }
  const start = cwd => {
    const r = raw(cwd,['hook-context','--host','codex'])
    assert.equal(r.status,0,r.stderr)
    return r.stdout
  }
  const bindings = () => JSON.parse(read('memory/bindings.json'))
  mkdirSync(join(codex,'sessions'),{recursive:true})
  return {user,home,env,root,repo,raw,run,start,bindings,put,read,path}
}

test('install and uninstall preview or non-TTY refusal never write anything',t=>{
  const {user,root,raw,run,home,put,read,env} = fixture(t)
  put('.codex/config.toml','# mine')
  env.MOONSHOT_MEMORY_TRACE='file'
  const before = readdirSync(user,{recursive:true})
  for (const cmd of ['install','uninstall']) {
    assert.equal(run(root,cmd,'--dry-run').status,'preview')
    for (const input of ['y\n','n\n','']) {
      const r = raw(root,[cmd,'--json'],input)
      assert.notEqual(r.status,0)
      assert.match(r.stdout,/--yes/)
    }
    assert.equal(existsSync(home),false)
    assert.equal(read('.codex/config.toml'),'# mine')
    assert.deepEqual(readdirSync(user,{recursive:true}),before)
  }
})

test('install twice, skip one conflict, deliver each Git project its own knowledge after background collection',async t=>{
  const {root,user,repo,bindings,put,read,run,start} = fixture(t)
  put('.claude.json','{"mcpServers":{"moonmem":{"command":"mine"}}}')
  const second = repo('two')
  for (const [name,cwd] of [['one',root],['two',second]]) {
    const text = threeHosts(user,cwd,'Always use '+name+'.').originals.values().next().value
    put('.codex/sessions/'+name+'.jsonl',text.replaceAll('fixture',name).replaceAll('2026-01-01T00:00:00.000Z',new Date().toISOString()))
  }
  const first = run(root,'install','--yes')
  assert.equal(first.hosts.find(h=>h.host==='claude').status,'conflict')
  assert.equal(read('.claude.json'),'{"mcpServers":{"moonmem":{"command":"mine"}}}')
  assert.equal(bindings().length,1)
  assert.equal(loadSyncState(bindings()[0]).status,'active')
  const next = run(root,'install','--yes')
  assert.equal(next.hosts.find(h=>h.host==='codex').status,'configured')
  for (const [name,cwd] of [['one',root],['two',second]]) {
    assert.ok(start(cwd).length)
    const b = bindings().find(b=>b.root===cwd)
    const state = loadSyncState(b)
    assert.equal(state.status,'active')
    assert.deepEqual(state.files,{})
    assert.equal(state.last_run_at,undefined)
    const quote = 'Always use '+name+'.'
    const result = await runAuto(b,(host,system,text)=>{
      assert.equal(host,'codex')
      assert.ok(text.includes(quote))
      return {ok:true,limit:false,cost_usd:0,text:JSON.stringify([{type:'declared_rule',claim:quote,evidence_quotes:[quote],reason:''}])}
    })
    assert.equal(result.hosts[0].applied,1)
    assert.ok(start(cwd).includes(quote))
  }
  assert.equal(bindings().length,2)
})

test('auto exclude includes descendants, old consent and auto off never enroll, manual pauses survive',t=>{
  const {root,repo,run,start,bindings,put} = fixture(t)
  put('memory/auto.json','{"on":true}')
  assert.equal(start(root),'')
  assert.equal(run(root,'auto','status').all_projects,false)
  run(root,'install','--yes')
  const nested = repo('private/nested')
  run(root,'auto','exclude','../private')
  assert.equal(start(nested),'')
  assert.equal(bindings().length,1)
  const status = run(root,'auto','status')
  assert.equal(status.all_projects,true)
  assert.equal(status.excluded.length,1)
  run(root,'auto','include','../private')
  start(nested)
  assert.equal(bindings().length,2)
  run(root,'auto','exclude','.')
  assert.equal(loadSyncState(bindings()[0]).status,'paused')
  assert.equal(start(root),'')
  run(root,'auto','include','.')
  assert.equal(loadSyncState(bindings()[0]).status,'active')
  run(root,'auto','exclude','.')
  run(root,'session','sync','pause')
  run(root,'auto','include','.')
  assert.equal(loadSyncState(bindings()[0]).status,'paused')
  for (const [op,state] of [['pause','paused'],['disable','disabled']]) {
    run(root,'session','sync',op)
    run(root,'install','--yes')
    start(root)
    assert.equal(loadSyncState(bindings()[0]).status,state)
  }
  run(root,'auto','off')
  assert.equal(start(repo('three')),'')
  assert.equal(bindings().length,2)
})

test('uninstall after edits restores every other byte, including BOM, nested settings, large numbers and existing hooks',t=>{
  const {root,put,read,run,bindings} = fixture(t)
  const files = {
    '.codex/config.toml':'# old\r\nmodel = "local"',
    '.codex/AGENTS.md':'# old',
    '.codex/hooks.json':'\uFEFF{"note":"old","hooks":{"SessionStart":[\r\n  {"hooks":[{"command":"mine"}]}\r\n ],"Stop":[]}}\r\n',
    '.claude.json':'{"projects":{"x":{"mcpServers":{"moonmem":{"command":"old"}}}},"mcpServers":{"custom":9007199254740993}}\r\n',
    '.claude/CLAUDE.md':'old\r\n',
    '.claude/settings.json':'{"hooks":{"Stop":[]},"old":true}',
    '.qwen/settings.json':'{"theme":"old","hooks":{"SessionStart":[ {"hooks":[{"command":"mine"}]} ]},"big":9007199254740993}',
    '.qwen/QWEN.md':'old\n',
    '.gemini/config/mcp_config.json':'{"old":1,"mcpServers":{ }}',
    '.gemini/config/hooks.json':'{ "other":{"SessionStart":[]} , "old":{"Stop":[]}, "big":9007199254740993 }\r\n',
    '.gemini/GEMINI.md':'old'
  }
  for (const [file,text] of Object.entries(files)) put(file,text)
  assert.ok(run(root,'install','--yes').hosts.every(h=>h.status==='applied'))
  const binding=bindings()[0]
  const edit = (file,text) => text.replace('old','newer text')+(file.endsWith('.md')?'\nuser appendix\r\n':'')
  for (const file of Object.keys(files)) put(file,edit(file,read(file)))
  put('memory/preserved','saved')
  const preview=run(root,'uninstall','--dry-run')
  assert.equal(preview.files.length,12)
  assert.ok(!JSON.stringify(preview).includes('9007199254740993'))
  assert.ok(read('.codex/config.toml').includes('moonmem'))
  const result=run(root,'uninstall','--yes')
  assert.equal(result.files.filter(f=>f.status==='removed').length,12)
  for (const [file,text] of Object.entries(files)) assert.equal(read(file),edit(file,text),file)
  assert.equal(run(root,'auto','status').auto,false)
  assert.equal(run(root,'uninstall','--yes').files.length,0)
  assert.equal(read('memory/preserved'),'saved')
  assert.deepEqual(bindings(),[binding])
  assert.equal(loadSyncState(binding).status,'active')
})

test('remove only owned settings, even when a host reformats JSON or edits a managed entry',t=>{
  const {root,run,put,read,path} = fixture(t)
  put('.claude/settings.json','{}')
  put('.qwen/settings.json','{}')
  put('.codex/config.toml','')
  run(root,'install','--yes')
  const edit=(file,fn)=>{
    const data=JSON.parse(read(file))
    fn(data)
    const value=JSON.stringify(data,null,2)
    put(file,value)
    return value
  }
  const hook=edit('.claude/settings.json',data=>data.hooks.SessionStart[0].hooks[0].command+=' --quiet')
  const mcp=edit('.qwen/settings.json',data=>data.mcpServers.moonmem.args.push('--changed'))
  edit('.claude.json',data=>data.mcpServers.other={command:'mine'})
  edit('.codex/hooks.json',data=>data.hooks.SessionStart.push({hooks:[{command:'other'}]}))
  const guide=read('.codex/AGENTS.md').replace('memory_resume','my change')
  put('.codex/AGENTS.md',guide)
  const result=run(root,'uninstall','--yes')
  assert.deepEqual(result.files.filter(f=>f.status==='edited').map(f=>f.kind).sort(),['MCP','SessionStart','guide'])
  assert.equal(read('.claude/settings.json'),hook)
  assert.deepEqual(JSON.parse(read('.qwen/settings.json')), {mcpServers:JSON.parse(mcp).mcpServers})
  assert.equal(read('.codex/AGENTS.md'),guide)
  assert.deepEqual(JSON.parse(read('.claude.json')),{mcpServers:{other:{command:'mine'}}})
  assert.deepEqual(JSON.parse(read('.codex/hooks.json')),{hooks:{SessionStart:[{hooks:[{command:'other'}]}]}})
  assert.equal(read('.codex/config.toml'),'')
  assert.equal(existsSync(path('.claude/CLAUDE.md')),false)
})

test('uninstall also removes a hook that was registered by hand',t=>{
  const {root,run,put,read} = fixture(t)
  run(root,'bind')
  const {command}=run(root,'hook-config','codex')
  const before='{"hooks":{"SessionStart":[\n{"hooks":[{"command":"mine"}]}'
  put('.codex/hooks.json',before+',\n'+JSON.stringify({hooks:[{type:'command',command,timeout:20}]},null,2)+']}}')
  run(root,'install','--yes')
  const [hook]=run(root,'uninstall','--yes').files.filter(f=>f.kind==='SessionStart')
  assert.equal(hook.status,'removed')
  assert.deepEqual(JSON.parse(read('.codex/hooks.json')),JSON.parse(before+']}}'))
})

test('one prompt, no or EOF leaves homes unchanged and only the matching scheduled task is removed',async t=>{
  const previous=process.cwd()
  t.after(()=>process.chdir(previous))
  const {root,home,user,env,run,bindings,read} = fixture(t)
  const {installCommand}=await import('../dist/cli/install.js')
  process.chdir(root)
  for (const key of ['HOME','USERPROFILE','CODEX_HOME','MOONSHOT_MEMORY_BINDING']) {
    const old=process.env[key]
    process.env[key]=env[key]
    t.after(()=>{ if (old===undefined) delete process.env[key]; else process.env[key]=old })
  }
  let prompts=0
  const calls=[]
  const execute=(op,plan)=>calls.push([op,plan.name])
  const command=(op,answer)=>installCommand(op,{json:true},{write:()=>{},ask:async()=>{prompts++;return answer}},execute)
  for (const op of ['install','uninstall']) {
    const snapshot=()=>readdirSync(user,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>
      [join(f.parentPath,f.name),readFileSync(join(f.parentPath,f.name))])
    const before=snapshot()
    for (const answer of ['n',undefined]) {
      assert.equal((await command(op,answer)).status,'cancelled')
      assert.deepEqual(snapshot(),before)
    }
    if (op==='install') {
      assert.equal(existsSync(home),false)
      assert.equal((await command(op,'y')).status,'installed')
      const [b]=bindings()
      scheduleSync(b,'schedule',scheduleSync(b,'schedule').digest,execute)
    } else {
      assert.equal((await command(op,'네')).status,'uninstalled')
      assert.equal(loadSyncState(bindings()[0]).schedule,undefined)
      assert.equal(JSON.parse(read('memory/auto.json')).on,false)
      assert.equal(run(root,'uninstall','--yes').schedules.length,0)
    }
  }
  assert.equal(prompts,6)
  assert.deepEqual(calls.map(c=>c[0]),['schedule','unschedule'])
  assert.equal(calls[0][1],calls[1][1])
})

for (const host of ['agy','qwen']) test(host+' hook-context uses installed command, consent and exclusions',t=>{
  const {root,user,repo,env,raw,run,put,read,bindings}=fixture(t)
  const agy=host==='agy', file=agy?'.gemini/config/hooks.json':'.qwen/settings.json'
  const other=agy?'{"one":{"SessionStart":[]},"two":{"Stop":[]}}':'{"hooks":{"SessionStart":[{"hooks":[{"command":"mine"}]}]}}'
  put(file,other)
  const body=cwd=>JSON.stringify(agy?{cwd,workspacePaths:[root],conversationId:'test'}:{cwd,session_id:'test',source:'startup'})
  const direct=input=>raw(root,['hook-context','--host',host],input).stdout.trim()
  assert.equal(direct(body(root)),agy?'{}':'')
  const setup=(...args)=>run(root,'setup',host,...args)
  const {digest}=setup()
  setup('--apply',digest)
  assert.equal(setup('--diagnose').status,'configured')
  setup('--restore',digest)
  assert.equal(read(file),other)
  run(root,'install','--yes')
  const data=JSON.parse(read(file))
  const handler=agy?data.moonmem.SessionStart[0]:data.hooks.SessionStart.at(-1).hooks[0]
  const second=repo('second'), blocked=repo('blocked')
  run(root,'auto','exclude',blocked)
  assert.equal(raw(agy?root:blocked,['hook-context','--host',host],body(blocked)).stdout.trim(),agy?'{}':'')
  assert.ok(raw(second,['hook-context','--host',host],body(second)).stdout.includes('memory_handoff'))
  const proposal=JSON.parse(raw(second,['propose','--json'],JSON.stringify({
    request_id:'r',task_id:'t',kind:'preference',basis:'user_statement',claim:'Use tabs.',evidence_ids:[]
  })).stdout)
  const id=proposal.proposal_id
  run(second,'approve',id,'--digest',run(second,'review',id).digest)
  const shells=process.platform==='win32'?[['cmd.exe','/d','/s','/c'],['pwsh','-NoProfile','-Command']]:[['sh','-c']]
  for (const [shell,...args] of shells) {
    const r=spawnSync(shell,[...args,handler.command],{windowsVerbatimArguments:shell==='cmd.exe',cwd:agy?user:second,env,input:body(second),encoding:'utf8',timeout:8000})
    assert.equal(r.status,0,String(r.error)+r.stderr)
    const text=agy?JSON.parse(r.stdout).injectSteps[0].systemMessage.systemMessage:JSON.parse(r.stdout).hookSpecificOutput.additionalContext
    assert.ok(text.includes('Use tabs.'))
  }
  assert.deepEqual(bindings().map(b=>b.root).sort(),[root,second].sort())
  if (agy) {
    for (const input of ['','bad','{}','{"cwd":"","workspacePaths":["a","b"]}']) assert.equal(direct(input),'{}')
    assert.ok(JSON.parse(direct(body(''))).injectSteps)
    data.moonmem.enabled=false
  } else handler.command+=' --edited'
  const edited=JSON.stringify(data)
  put(file,edited)
  assert.equal(setup('--diagnose').status,'conflict')
  assert.equal(read(file),edited)
  run(root,'uninstall','--yes')
  if (agy) assert.equal(read(file),edited)
  else assert.ok(read(file).includes('--edited'))
})

test('agy hook-context exits with an open stdin pipe',async t=>{
  const {env,root}=fixture(t)
  const p=spawn(process.execPath,[cli,'hook-context','--host','agy'],{cwd:root,env,timeout:4000})
  let out=''
  p.stdout.on('data',chunk=>out+=chunk)
  p.stdin.write('{')
  assert.equal(await new Promise(resolve=>p.once('close',resolve)),0)
  assert.equal(out.trim(),'{}')
})
