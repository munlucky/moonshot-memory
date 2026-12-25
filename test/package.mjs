import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

import { pack,install,npm } from '../scripts/package-lib.mjs'
import { lifecycle } from './fixtures/lifecycle.mjs'
import { execFileSync,execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { dirname } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('versioned installation, reversible activation, installed stdio and six isolated history profiles',async t=>{
  const root=mkdtempSync(resolve('p1-rollout-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const home=join(root,'data')
  const env={...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'.codex'),
    MOONSHOT_MEMORY_HOME:home,npm_config_cache:join(root,'cache'),npm_config_offline:'true'}
  delete env.NODE_PATH
  delete env.MOONSHOT_MEMORY_BINDING
  delete env.MOONSHOT_MEMORY_SHARE
  const commit='1'.repeat(40)
  const release=pack(process.cwd(),root,commit,env)
  const prefix=join(root,'한글 설치')
  assert.throws(()=>install(root,commit,'0'.repeat(64),prefix,env))
  assert.ok(!existsSync(prefix))
  const version=install(root,commit,release.sha256,prefix,env)
  assert.deepEqual(install(root,commit,release.sha256,prefix,env),version)
  const {entry,target}=version
  t.diagnostic(JSON.stringify(lifecycle(entry,join(root,'lifecycle'))))
  const cwd=target
  const pkg = join(cwd,'node_modules','moonshot-memory')
  const bin = join(cwd,'node_modules','.bin',process.platform==='win32'?'moonmem.cmd':'moonmem')
  assert.ok(existsSync(bin))
  const local = createRequire(join(pkg,'package.json'))
  for (const name of ['@babel/parser','@modelcontextprotocol/sdk/server/index.js','ajv/dist/2020.js','zod']) {
    assert.ok(local.resolve(name).startsWith(join(pkg,'node_modules') + (process.platform==='win32'?'\\':'/')))
  }
  for (const path of ['docs/sot/index.sql','docs/sot/mcp-tools.v1.json'])
    assert.deepEqual(readFileSync(join(pkg,path)),readFileSync(path))
  const initial=JSON.parse(npm(target,['exec','--offline','--','moonmem','init','--json'],env))
  assert.equal(initial.status,'initialized')
  if (process.platform==='win32') {
    execFileSync('pwsh',['-NoProfile','-Command',`
      $ErrorActionPreference='Stop'
      $stale=Join-Path (Split-Path $env:VERSION_ROOT -Parent) ('a'*40+'\\node_modules\\.bin')
      $env:PATH="$stale;C:\\other;$env:PATH;$stale"
      $before=$env:PATH
      $args1=@{Scope='Process';VersionRoot=$env:VERSION_ROOT}
      $preview=& ./scripts/moonmem-path.ps1 @args1
      $applied=& ./scripts/moonmem-path.ps1 @args1 -Apply $preview.digest
      if ($applied.status -ne 'applied' -or (Get-Command moonmem.cmd).Source -ne (Join-Path $preview.bin 'moonmem.cmd')) { throw 'activation' }
      if ($env:PATH.Contains($stale) -or !$env:PATH.Contains('C:\\other;') -or $preview.removed -ne 2) { throw 'stale' }
      $answer=moonmem auto status --json | ConvertFrom-Json
      if ($LASTEXITCODE -or $null -eq $answer.auto) { throw 'command' }
      $again=& ./scripts/moonmem-path.ps1 @args1
      if ($again.status -ne 'present') { throw 'duplicate' }
      $restored=& ./scripts/moonmem-path.ps1 @args1 -Restore $preview.digest
      if ($env:PATH -cne $before) { throw 'restore' }
    `],{env:{...env,VERSION_ROOT:target},stdio:'pipe'})
  }
  const cli=async(cwd,...args)=>{
    const {stdout}=await promisify(execFile)(process.execPath,[entry,...args],{cwd,env,timeout:20000})
    return JSON.parse(stdout)
  }
  assert.equal(local('@babel/parser/package.json').version,'7.28.5')
  const sample=join(root,'offline-imports')
  mkdirSync(sample)
  await cli(sample,'bind','--root','.')
  const send=(args,data)=>JSON.parse(execFileSync(process.execPath,[entry,...args],
    {cwd:sample,env,input:JSON.stringify(data),timeout:20000}))
  const {proposal_id}=send(['propose'],{task_id:'T',request_id:'ko',kind:'decision',
    basis:'user_statement',claim:'저장소',evidence_ids:[]})
  const {digest}=await cli(sample,'review',proposal_id)
  const {wiki_id}=await cli(sample,'approve',proposal_id,'--digest',digest)
  const recall=(...flags)=>send(['recall','--current',...flags],{query:'저장소에서는',limit:5})
  assert.deepEqual(recall('--korean').wiki.map(row=>row.id),[wiki_id])
  assert.deepEqual(recall().wiki,[])
  writeFileSync(join(sample,'fee.cjs'),"require('node:assert/strict').equal(require('./rate.json').rate,2)")
  writeFileSync(join(sample,'rate.json'),'{"rate":2}')
  const checkArgs=['check','--task','fee','--host','codex','--session','offline','--event','rate',
    '--watch','fee.cjs','--watch-imports','--',process.execPath,'fee.cjs']
  const checked=await cli(sample,...checkArgs)
  assert.equal(checked.observed,'passed')
  assert.equal(checked.comparison,'matched')
  assert.deepEqual(checked.watch_imports.stored,['fee.cjs','rate.json'])
  writeFileSync(join(sample,'rate.json'),'{"rate":3}')
  const replay=await cli(sample,...checkArgs)
  assert.equal(replay.evidence_id,checked.evidence_id)
  assert.equal(replay.comparison,'changed')
  t.diagnostic('offline @babel/parser 7.28.5: fee.cjs + rate.json matched -> changed')
  mkdirSync(join(sample,'src'))
  writeFileSync(join(sample,'src','fee.cjs'),[
    "const fs=require('node:fs')",
    "fs.appendFileSync('runs','x')",
    "const rate=Number(fs.readFileSync('rate.json','utf8'))",
    "if(rate!==2) process.exit(7)"
  ].join('\n'))
  writeFileSync(join(sample,'src','rate.json'),'9')
  writeFileSync(join(sample,'rate.json'),'2')
  const directArgs=['check','--task','fee','--host','codex','--session','offline','--event','direct',
    '--watch','src/fee.cjs','--watch-imports','--',process.execPath,'src/fee.cjs']
  const direct=await cli(sample,...directArgs)
  assert.equal(direct.observed,'passed')
  assert.equal(direct.comparison,'matched')
  assert.deepEqual(direct.watch_imports.added,['rate.json'])
  assert.deepEqual(direct.watch_imports.stored,['src/fee.cjs','rate.json'])
  for (const [value,state] of [['3','changed'],['2','matched']]) {
    writeFileSync(join(sample,'rate.json'),value)
    const retry=await cli(sample,...directArgs)
    assert.equal(retry.evidence_id,direct.evidence_id)
    assert.equal(retry.watch_imports.replayed,true)
    assert.equal(retry.comparison,state)
    assert.equal(readFileSync(join(sample,'runs'),'utf8'),'x')
  }
  t.diagnostic('offline readFileSync: cwd JSON matched -> changed -> matched, one execution')
  assert.ok(release.files['dist/domain/watch-python.js'])
  assert.ok(!existsSync(join(pkg,'src')))
  const windows=process.platform==='win32'
  const python=execFileSync(windows?'py':'python3',
    [...(windows?['-3']:[]),'-I','-S','-B','-c','import sys; print(sys.executable)'],
    {encoding:'utf8',timeout:10000}).trim()
  writeFileSync(join(sample,'main.py'),[
    'from fee import total',
    'with open("py-runs","a") as out: out.write("x")',
    'raise SystemExit(0 if total(5)==10 else 7)'
  ].join('\n'))
  writeFileSync(join(sample,'fee.py'),'import config\ndef total(n): return n * config.rate')
  writeFileSync(join(sample,'config.py'),'rate=2')
  const pyArgs=['check','--task','fee','--host','codex','--session','offline','--event','python',
    '--watch','main.py','--watch-imports','--python-executable',python,'--',python,'-S','-B','main.py']
  const pyCheck=await cli(sample,...pyArgs)
  assert.equal(pyCheck.observed,'passed')
  assert.equal(pyCheck.comparison,'matched')
  assert.deepEqual(pyCheck.watch_imports.stored,['main.py','fee.py','config.py'])
  writeFileSync(join(sample,'config.py'),'rate=3')
  const pyRetry=await cli(sample,...pyArgs)
  assert.equal(pyRetry.evidence_id,pyCheck.evidence_id)
  assert.equal(pyRetry.watch_imports.replayed,true)
  assert.equal(pyRetry.comparison,'changed')
  assert.equal(readFileSync(join(sample,'py-runs'),'utf8'),'x')
  t.diagnostic('offline Python: main.py + fee.py + config.py matched -> changed, one execution')
  const config=join(env.CODEX_HOME,'config.toml')
  mkdirSync(env.CODEX_HOME)
  writeFileSync(config,'# preserve')
  const setup=await cli(root,'setup','codex')
  await cli(root,'setup','codex','--apply',setup.digest)
  assert.ok(readFileSync(config,'utf8').includes(JSON.stringify(entry)))
  await cli(root,'setup','codex','--restore',setup.digest)
  assert.equal(readFileSync(config,'utf8'),'# preserve')
  const {profiles}=await import(pathToFileURL(join(dirname(entry),'history-profiles.js')).href)
  const git=(cwd,...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
    '-c','commit.gpgSign=false','-c','core.autocrlf=false',...args],{cwd,encoding:'utf8',stdio:'pipe',env}).trim()
  const projects=[]
  for (const [name,{candidates}] of Object.entries(profiles)) {
    const cwd=join(root,name)
    mkdirSync(cwd)
    git(cwd,'init','-b','main')
    for (const c of candidates) for (const file of c.files) {
      mkdirSync(dirname(join(cwd,file)),{recursive:true})
      writeFileSync(join(cwd,file),'private-fixture')
    }
    git(cwd,'add','.')
    git(cwd,'commit','-qm','private-fixture')
    const binding=await cli(cwd,'bind','--root','.')
    projects.push({cwd,binding,candidates,sha:git(cwd,'rev-parse','HEAD')})
  }
  assert.equal(new Set(projects.map(x=>x.binding.project_id)).size,6)
  const first=projects[0]
  assert.deepEqual(await cli(first.cwd,'bind','--root','.'),first.binding)
  const doctor=await cli(first.cwd,'doctor')
  assert.equal(doctor.binding_id,first.binding.binding_id)
  assert.equal(doctor.fts5,true)
  const client=new Client({name:'installed',version:'1'})
  try {
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve',first.binding.binding_id],
      cwd:first.cwd,env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:''}}))
    const defaultTools=(await client.listTools()).tools
    assert.equal(defaultTools.length,6)
    assert.ok(defaultTools.some(t=>t.name==='memory_episode_v1'))
    assert.equal((await client.callTool({name:'memory_resume',arguments:{}})).structuredContent.status,'none')
  } finally {await client.close()}
  async function pilot({cwd,candidates,sha}) {
    const history=(...args)=>cli(cwd,'history',...args)
    const scan=await history('scan')
    assert.deepEqual(scan.commits,[sha])
    assert.equal(scan.candidates.length,candidates.length)
    assert.ok(!JSON.stringify(scan).includes('private-fixture'))
    const task=candidates[0].task
    const args=['register','--task',task,'--source',sha]
    const plan=await history(...args)
    assert.equal(plan.status,'review')
    const note=await history(...args,'--apply',plan.digest)
    assert.equal(note.status,'pending_review')
    const before=await history('report')
    assert.deepEqual(before.results[0].pending,[note.proposal_id])
    assert.deepEqual(before.results[0].wiki,[])
    const wiki=await cli(cwd,'approve',note.proposal_id,'--digest',note.digest)
    const after=await history('report')
    const hit=after.results[0].wiki[0]
    assert.equal(hit.id,wiki.wiki_id)
    assert.equal(hit.found,true)
    assert.equal(hit.evidence[0].comparison,'matched')
    assert.deepEqual(after.results[0].open,[])
    if (cwd===first.cwd) {
      assert.equal((await history(...args)).status,'duplicate')
      await history('scan','--apply',scan.digest)
      git(cwd,'commit','--allow-empty','-qm','second')
      assert.deepEqual((await history('scan')).commits,[git(cwd,'rev-parse','HEAD')])
    }
    return [hit.id,...hit.source_ids]
  }
  // Register the build entry first, then switch to the independently installed package.
  const previous=resolve('dist/cli/main.js')
  const oldSetup=(...args)=>JSON.parse(execFileSync(process.execPath,[previous,'setup','qwen',...args],{cwd:root,env}))
  const setupQwen=(...args)=>cli(root,'setup','qwen',...args)
  const settings=join(root,'.qwen','settings.json')
  const guide=join(root,'.qwen','QWEN.md')
  mkdirSync(dirname(settings))
  const original='{"mcpServers":{"other":{"command":"keep"}},"value":9007199254740993}\r\n'
  const rules='기존 지침\r\n두 번째 줄'
  writeFileSync(settings,original)
  writeFileSync(guide,rules)
  const snapshot=()=>[settings,guide].map(file=>readFileSync(file,'utf8'))
  async function prepareQwen() {
    const oldPlan=oldSetup('--dry-run')
    assert.equal(oldSetup('--apply',oldPlan.digest).status,'applied')
    const installed=snapshot()
    assert.deepEqual(JSON.parse(installed[0]).mcpServers.moonmem.args,[previous,'serve','--qwen'])
    assert.deepEqual((await setupQwen('--dry-run')).files.map(f=>f.state),['conflict','matched','matched'])
    await assert.rejects(setupQwen('--apply',oldPlan.digest),{code:3})
    assert.deepEqual(snapshot(),installed)
    assert.equal(oldSetup('--restore',oldPlan.digest).status,'restored')
    const plan=await setupQwen('--dry-run')
    assert.deepEqual(plan.args,[entry,'serve','--qwen'])
    assert.notEqual(plan.digest,oldPlan.digest)
    await assert.rejects(setupQwen('--apply',oldPlan.digest),{code:3})
    assert.deepEqual(snapshot(),[original,rules])
    assert.equal((await setupQwen('--apply',plan.digest)).status,'applied')
    assert.equal((await setupQwen('--apply',plan.digest)).status,'configured')
    const [current,instructions]=snapshot()
    assert.equal(instructions,installed[1])
    assert.ok(instructions.startsWith(rules))
    assert.ok(current.includes('9007199254740993'))
    const {other,moonmem}=JSON.parse(current).mcpServers
    assert.deepEqual(other,{command:'keep'})
    assert.deepEqual(moonmem.args,plan.args)
    return {oldPlan,installed,plan,moonmem}
  }
  // Bindings are complete. Each pilot writes only its own project, setup writes only
  // the Qwen fixture and receipts. Settle all children before cleanup on failure.
  const results=await Promise.allSettled([...projects.map(pilot),prepareQwen()])
  for (const result of results) if (result.status==='rejected') throw result.reason
  const {oldPlan,installed,plan,moonmem}=results.pop().value
  const ids=results.map(result=>result.value)
  const qwen=new Client({name:'installed-qwen-profile',version:'1'})
  try {
    await qwen.connect(new StdioClientTransport({...moonmem,cwd:first.cwd,
      env:{...moonmem.env,MOONSHOT_MEMORY_BINDING:first.binding.binding_id}}))
    const {tools}=await qwen.listTools()
    assert.equal(tools.length,6)
    assert.deepEqual(Object.keys(tools.find(t=>t.name==='memory_recall').inputSchema.properties),['query'])
    assert.deepEqual(Object.keys(tools.find(t=>t.name==='memory_episode_v1').inputSchema.properties),['record_ids'])
    const hits=await qwen.callTool({name:'memory_recall',arguments:{query:first.candidates[0].topic}})
    const id=hits.structuredContent.wiki[0].id
    assert.equal(id,ids[0][0])
    const details=await qwen.callTool({name:'memory_read',arguments:{ids:[id]}})
    assert.equal(details.structuredContent.records[0].id,id)
  } finally {await qwen.close()}
  assert.equal((await setupQwen('--restore',plan.digest)).status,'restored')
  assert.deepEqual(snapshot(),[original,rules])
  assert.equal(oldSetup('--apply',oldPlan.digest).status,'applied')
  assert.deepEqual(snapshot(),installed)
  assert.equal(oldSetup('--restore',oldPlan.digest).status,'restored')
  assert.deepEqual(snapshot(),[original,rules])
  await Promise.all(ids.map(async(keys,i)=>{
    const other=projects[(i+1)%projects.length]
    const result=await cli(other.cwd,'history','isolate','--ids',keys.join(','))
    assert.deepEqual(result.unavailable_ids,keys)
  }))
  npm(target,['uninstall','--offline','--ignore-scripts','--no-fund','--no-audit','moonshot-memory'],env)
  assert.ok(!existsSync(pkg) && !existsSync(bin))
  assert.ok(existsSync(join(home,'bindings.json')))
})
