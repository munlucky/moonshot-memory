import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const entry = resolve('dist/cli/main.js')
const previous0616f38=readFileSync('research/retrieval-baseline.md','utf8').replaceAll('\r\n','\n').trimEnd()
const previous0dfc409=[
  '<!-- moonmem:start -->',
  'For past decisions (including decisions to resume), lessons or failures, use memory_recall once across tasks. It searches approved wiki and checks independently.',
  'Use one memory_read batch for up to five distinct selected wiki and directly related check IDs.',
  'For the current next action start with memory_resume. Without an open handoff report it unknown. Relay snapshots are historical. Never control Relay from memory.',
  'Separate user decisions, agent plans and independent checks. Compare with current code and instructions. Flag missing, changed or conflicting evidence and unverified execution.',
  'Distinguish partial failure from zero hits. Stop when answered or no new evidence appears. Narrow only for an unresolved fact with a new clue.',
  'On UNBOUND stop memory access and reconnect after fixing the binding. Never bypass denial, grant blanket access or expand retrieval to shell, host logs, L0 or other memory servers.',
  'Keep the same task_id across sessions. Record actual checks with moonmem check.',
  'Tag checks with --topic and writes with topics. Use only known host, session_id and event_id for event.',
  'For user decisions propose with basis user_statement. At task boundaries use moonmem review --task to inspect pending work.',
  'Use memory_handoff for unfinished independent work and memory_propose for durable lessons or decisions.',
  'Distinguish observations, user statements and hypotheses. Leave review, approval and sharing to the user.',
  'Never store secrets, personal data or raw logs.',
  '<!-- moonmem:end -->'
].join('\n')

export const setupTest = (host,config,guide) => test(host+' isolated setup preview, merge, diagnose, replay, 0616f38/0dfc409 upgrade and restore',t=>{
  const root = mkdtempSync(resolve('p1-홈 '))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const env = {...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'.codex'),
    MOONSHOT_MEMORY_HOME:join(root,'data')}
  const file = join(root,config)
  const rules = join(root,guide)
  const hooked = host==='codex' || host==='claude'
  function run(args=[],status=0) {
    const r = spawnSync(process.execPath,[entry,'setup',host,...args],{env,cwd:root,encoding:'utf8'})
    assert.equal(r.status,status,r.stderr+r.stdout)
    assert.ok(!r.stdout.includes('private-setting'))
    return JSON.parse(r.stdout)
  }
  const empty = run()
  if (host==='codex') {
    const result=spawnSync(process.execPath,[entry,'setup'],{env,cwd:root,encoding:'utf8'})
    assert.equal(result.status,0,result.stdout)
    const guide=JSON.parse(result.stdout)
    assert.deepEqual(guide.hosts.map(h=>h.host),['codex','claude','agy','qwen'])
    for (const h of guide.hosts) {
      assert.equal(h.next,'moonmem setup '+h.host+' --dry-run')
      assert.equal(h.instruction_loading,'NOT_RUN')
      assert.equal(h.host_call,'NOT_RUN')
    }
    assert.equal(guide.collection,'separate_opt_in')
  }
  assert.equal(empty.status,'preview')
  assert.equal(empty.next,'moonmem setup '+host+' --apply '+empty.digest)
  assert.equal(empty.operation,'install')
  assert.equal(empty.capabilities.query_inputs,host==='qwen'?'required_only':'standard')
  assert.equal(empty.capabilities.episode_inputs.includes('task_id'),host!=='qwen')
  assert.equal(empty.tool_discovery,'NOT_RUN')
  assert.match(empty.instructions,/new session/i)
  assert.equal(empty.instructions.includes('explicit task_id'),host!=='qwen')
  for (const rule of ['memory_recall once','one memory_read batch','start with memory_resume',
    'memory_episode_v1','record_ids','Never guess an ambiguous task',
    'partial failure from zero hits','new clue','Never bypass denial','On UNBOUND stop']) {
    assert.ok(empty.instructions.includes(rule),rule)
  }
  assert.ok(!existsSync(file))
  assert.ok(!existsSync(env.MOONSHOT_MEMORY_HOME))
  mkdirSync(dirname(file),{recursive:true})
  const old = host==='codex' ? '# private-setting\r\n[mcp_servers.other]\r\ncommand = "other"' :
    '{"projects":{"repo":{"mcpServers":{}}},"value":"private-setting","big":9007199254740993, "mcpServers": {"other":{"command":"other"}}}'
  writeFileSync(file,old)
  run(['--apply',empty.digest],3)
  const {digest,args} = run(['--dry-run'])
  if (host==='qwen') assert.deepEqual(args,[entry,'serve','--qwen'])
  const applied=run(['--apply',digest])
  assert.equal(applied.status,'applied')
  assert.equal(applied.restore,'moonmem setup '+host+' --restore '+digest)
  assert.equal(applied.tool_discovery,'NOT_RUN')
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
    assert.ok(configText.includes('9007199254740993'))
  }
  assert.equal(run(['--apply',digest]).status,'configured')
  assert.equal(run(['--diagnose']).host_call,'NOT_RUN')
  assert.match(readFileSync(rules,'utf8'),/memory_episode_v1/)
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
  const restored=run(['--restore',digest])
  assert.equal(restored.status,'restored')
  assert.equal(restored.next,'moonmem setup '+host+' --dry-run')
  assert.equal(readFileSync(file,'utf8'),old)
  assert.ok(!existsSync(rules))

  // Upgrade & restore from both 0616f38 and 0dfc409 managed blocks (with CRLF + BOM surrounding user text).
  const prefix='\uFEFF# private-setting 🌕\r\n'
  const suffix='\r\n사용자 지침\r\n'
  const priors=[['0616f38',previous0616f38],['0dfc409',previous0dfc409]]
  if (host==='claude' || host==='codex') {
    // These hosts add one line to the 613ae5a guide. Releases already in use must upgrade, not conflict.
    const lines=empty.instructions.split('\n')
    assert.match(lines[1],/^Before ending a turn, .*memory_propose.*original language.*One-off instructions/)
    const installed=[lines[0],...lines.slice(2)].join('\n')
    assert.equal(createHash('sha256').update(installed).digest('hex'),'4807f0daedba212655269ab41e1e54f8dbe828887379ccc0abcb32293f750147')
    priors.push(['613ae5a',installed])
  } else assert.ok(!empty.instructions.includes('Before ending a turn'))
  for (const [label,prior] of priors) {
    const original=prefix+prior+suffix
    writeFileSync(rules,original)
    writeFileSync(file,configText)
    const upgrade=run(['--dry-run'])
    assert.equal(upgrade.operation,'upgrade')
    assert.deepEqual(upgrade.files.map(f=>f.state),['matched','upgrade',...hooked?['create']:[]],label)
    assert.equal(upgrade.status,'preview',label)
    assert.equal(readFileSync(rules,'utf8'),original,label)
    assert.equal(run(['--apply',upgrade.digest]).status,'applied',label)
    const migrated=prefix+upgrade.instructions+suffix
    assert.equal(readFileSync(rules,'utf8'),migrated,label)
    assert.equal(readFileSync(file,'utf8'),configText,label)
    assert.equal(run(['--diagnose']).status,'configured',label)
    const receipt=readFileSync(join(env.MOONSHOT_MEMORY_HOME,'setup',upgrade.digest+'.json'),'utf8')
    assert.ok(!receipt.includes('private-setting') && !receipt.includes('memory_recall'),label)
    assert.equal(run(['--restore',upgrade.digest]).status,'restored',label)
    assert.equal(readFileSync(rules,'utf8'),original,label)
    assert.equal(readFileSync(file,'utf8'),configText,label)
  }

  // Upgrade & restore from 0dfc409 opt-in --episodes-v1 server config + 0dfc409 guide across all 4 hosts.
  const optInArgs = host==='qwen' ? [entry,'serve','--qwen','--episodes-v1'] : [entry,'serve','--episodes-v1']
  const defaultArgs = host==='qwen' ? [entry,'serve','--qwen'] : [entry,'serve']
  const optInConfig = configText.replace(JSON.stringify(defaultArgs),JSON.stringify(optInArgs))
  assert.notEqual(optInConfig,configText)
  const original0dfc = prefix+previous0dfc409+suffix
  writeFileSync(file,optInConfig)
  writeFileSync(rules,original0dfc)
  const bothUpgrade=run(['--dry-run'])
  assert.deepEqual(bothUpgrade.files.map(f=>f.state),['upgrade','upgrade',...hooked?['create']:[]])
  assert.equal(bothUpgrade.status,'preview')
  assert.equal(run(['--apply',bothUpgrade.digest]).status,'applied')
  assert.equal(readFileSync(file,'utf8'),configText)
  assert.equal(readFileSync(rules,'utf8'),prefix+bothUpgrade.instructions+suffix)
  if (host!=='codex') assert.ok(readFileSync(file,'utf8').includes('9007199254740993'))
  assert.equal(run(['--diagnose']).status,'configured')
  const bothReceipt=readFileSync(join(env.MOONSHOT_MEMORY_HOME,'setup',bothUpgrade.digest+'.json'),'utf8')
  assert.ok(!bothReceipt.includes('private-setting') && !bothReceipt.includes('memory_recall') && !bothReceipt.includes('mcp_servers'))
  // Editing upgraded config prevents restore without mutating either file.
  writeFileSync(file,configText.replace('serve"','tampered"'))
  assert.equal(run(['--restore',bothUpgrade.digest],3).code,'CONFLICT')
  assert.equal(readFileSync(rules,'utf8'),prefix+bothUpgrade.instructions+suffix)
  writeFileSync(file,configText)
  assert.equal(run(['--restore',bothUpgrade.digest]).status,'restored')
  assert.equal(readFileSync(file,'utf8'),optInConfig)
  assert.equal(readFileSync(rules,'utf8'),original0dfc)

  if (host==='codex') {
    // Upgrade at offset zero alongside a new server registration.
    writeFileSync(file,old)
    writeFileSync(rules,previous0616f38)
    const plan=run()
    assert.deepEqual(plan.files.map(f=>f.state),['insert','upgrade','create'])
    writeFileSync(rules,previous0616f38+'\nnew text')
    assert.equal(run(['--apply',plan.digest],3).code,'CONFLICT')
    assert.equal(readFileSync(file,'utf8'),old)
    writeFileSync(rules,previous0616f38)
    assert.equal(run(['--apply',plan.digest]).status,'applied')
    writeFileSync(rules,plan.instructions+' edited')
    assert.equal(run(['--restore',plan.digest],3).code,'CONFLICT')
    assert.equal(readFileSync(file,'utf8'),configText)
    assert.equal(readFileSync(rules,'utf8'),plan.instructions+' edited')
    writeFileSync(rules,plan.instructions)
    assert.equal(run(['--restore',plan.digest]).status,'restored')
    assert.equal(readFileSync(rules,'utf8'),previous0616f38)
    assert.equal(readFileSync(file,'utf8'),old)
    for (const edited of [
      previous0616f38.replace('across tasks','only here'),previous0616f38.replaceAll('\n','\r\n'),
      previous0dfc409.replace('across tasks','only here'),previous0dfc409.replaceAll('\n','\r\n'),
      previous0616f38+'\n'+previous0616f38,previous0dfc409+'\n'+previous0dfc409,
      previous0616f38+'\n'+plan.instructions,previous0dfc409+'\n'+plan.instructions,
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
