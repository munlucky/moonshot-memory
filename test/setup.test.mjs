import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const entry = resolve('dist/cli/main.js')
const previous=readFileSync('research/retrieval-baseline.md','utf8').replaceAll('\r\n','\n').trimEnd()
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
  for (const rule of ['memory_recall once','one memory_read batch','start with memory_resume',
    'partial failure from zero hits','new clue','Never bypass denial','On UNBOUND stop']) {
    assert.ok(empty.instructions.includes(rule),rule)
  }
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

  // The previous setup wrote LF even when the user's file used CRLF.
  const prefix='\uFEFF# private-setting 🌕\r\n'
  const suffix='\r\n사용자 지침\r\n'
  const original=prefix+previous+suffix
  writeFileSync(rules,original)
  writeFileSync(file,configText)
  const upgrade=run(['--dry-run'])
  assert.deepEqual(upgrade.files.map(f=>f.state),['matched','upgrade'])
  assert.equal(upgrade.status,'preview')
  assert.equal(readFileSync(rules,'utf8'),original)
  assert.equal(run(['--apply',upgrade.digest]).status,'applied')
  const migrated=prefix+upgrade.instructions+suffix
  assert.equal(readFileSync(rules,'utf8'),migrated)
  assert.equal(readFileSync(file,'utf8'),configText)
  assert.equal(run(['--diagnose']).status,'configured')
  const receipt=readFileSync(join(env.MOONSHOT_MEMORY_HOME,'setup',upgrade.digest+'.json'),'utf8')
  assert.ok(!receipt.includes('private-setting') && !receipt.includes('memory_recall'))
  assert.equal(run(['--restore',upgrade.digest]).status,'restored')
  assert.equal(readFileSync(rules,'utf8'),original)
  assert.equal(readFileSync(file,'utf8'),configText)

  if (host==='codex') {
    // Upgrade at offset zero alongside a new server registration.
    writeFileSync(file,old)
    writeFileSync(rules,previous)
    const plan=run()
    assert.deepEqual(plan.files.map(f=>f.state),['insert','upgrade'])
    writeFileSync(rules,previous+'\nnew text')
    assert.equal(run(['--apply',plan.digest],3).code,'CONFLICT')
    assert.equal(readFileSync(file,'utf8'),old)
    writeFileSync(rules,previous)
    assert.equal(run(['--apply',plan.digest]).status,'applied')
    writeFileSync(rules,plan.instructions+' edited')
    assert.equal(run(['--restore',plan.digest],3).code,'CONFLICT')
    assert.equal(readFileSync(file,'utf8'),configText)
    assert.equal(readFileSync(rules,'utf8'),plan.instructions+' edited')
    writeFileSync(rules,plan.instructions)
    assert.equal(run(['--restore',plan.digest]).status,'restored')
    assert.equal(readFileSync(rules,'utf8'),previous)
    assert.equal(readFileSync(file,'utf8'),old)
    for (const edited of [
      previous.replace('across tasks','only here'),previous.replaceAll('\n','\r\n'),
      previous+'\n'+previous,previous+'\n'+plan.instructions,
      plan.instructions+'\n'+plan.instructions,'<!-- moonmem:end -->','<!-- moonmem:start -->'
    ]) {
      writeFileSync(rules,edited)
      assert.equal(run().status,'conflict')
      assert.equal(run(['--apply',plan.digest],3).code,'CONFLICT')
      assert.equal(readFileSync(rules,'utf8'),edited)
      assert.equal(readFileSync(file,'utf8'),old)
    }
  }
})
