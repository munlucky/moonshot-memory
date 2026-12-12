import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const entry = resolve('dist/cli/main.js')
for (const [host,config,guide] of [
  ['codex','.codex/config.toml','.codex/AGENTS.md'],
  ['claude','.claude.json','.claude/CLAUDE.md'],
  ['agy','.gemini/config/mcp_config.json','.gemini/GEMINI.md'],
  ['qwen','.qwen/settings.json','.qwen/QWEN.md']
]) test(host+' isolated setup preview, merge, diagnose, replay and restore',t=>{
  const root = mkdtempSync(resolve('p1-홈 '))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const env = {...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'.codex'),
    MOONSHOT_MEMORY_HOME:join(root,'data')}
  const file = join(root,config)
  const rules = join(root,guide)
  function run(args=[],status=0) {
    const r = spawnSync(process.execPath,[entry,'setup',host,...args],{env,cwd:root,encoding:'utf8'})
    assert.equal(r.status,status,r.stderr+r.stdout)
    assert.ok(!r.stdout.includes('private-setting'))
    return JSON.parse(r.stdout)
  }
  const empty = run()
  assert.equal(empty.status,'preview')
  assert.ok(!existsSync(file))
  assert.ok(!existsSync(env.MOONSHOT_MEMORY_HOME))
  mkdirSync(dirname(file),{recursive:true})
  const old = host==='codex' ? '# private-setting\r\n[mcp_servers.other]\r\ncommand = "other"' :
    '{"projects":{"repo":{"mcpServers":{}}},"value":"private-setting", "mcpServers": {"other":{"command":"other"}}}'
  writeFileSync(file,old)
  run(['--apply',empty.digest],3)
  const {digest,args} = run(['--dry-run'])
  if (host==='qwen') assert.deepEqual(args,[entry,'serve','--qwen'])
  assert.equal(run(['--apply',digest]).status,'applied')
  const configText = readFileSync(file,'utf8')
  if (host==='codex') {
    assert.ok(configText.startsWith(old))
    assert.ok(configText.includes('args = '+JSON.stringify([entry,'serve'])))
  }
  else {
    const data = JSON.parse(configText)
    assert.deepEqual(data.projects.repo.mcpServers,{})
    assert.equal(data.mcpServers.other.command,'other')
    assert.deepEqual(data.mcpServers.moonmem.args,host==='qwen' ? args : [entry,'serve'])
    assert.equal(data.mcpServers.moonmem.env.MOONSHOT_MEMORY_HOME,env.MOONSHOT_MEMORY_HOME)
  }
  assert.equal(run(['--apply',digest]).status,'configured')
  assert.equal(run(['--diagnose']).host_call,'NOT_RUN')
  assert.match(readFileSync(rules,'utf8'),/memory_recall/)
  if (host==='qwen') {
    const legacy = configText.replace(',"--qwen"','')
    const guideText = readFileSync(rules,'utf8')
    writeFileSync(file,legacy)
    assert.equal(run(['--diagnose']).status,'conflict')
    assert.equal(run(['--apply',digest],3).code,'CONFLICT')
    assert.equal(run(['--restore',digest],3).code,'CONFLICT')
    assert.equal(readFileSync(file,'utf8'),legacy)
    assert.equal(readFileSync(rules,'utf8'),guideText)
  }
  writeFileSync(file,configText.replace('serve"','changed"'))
  assert.equal(run().status,'conflict')
  run(['--restore',digest],3)
  assert.ok(existsSync(rules))
  writeFileSync(file,configText)
  assert.equal(run(['--restore',digest]).status,'restored')
  assert.equal(readFileSync(file,'utf8'),old)
  assert.ok(!existsSync(rules))
})
