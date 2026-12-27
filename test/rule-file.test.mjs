import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const entry = resolve('dist/cli/main.js')

function setup(t) {
  const temp = mkdtempSync(join(tmpdir(),'moonmem-rule-file-'))
  t.after(() => rmSync(temp,{recursive:true,force:true,maxRetries:3}))
  const root = join(temp,'project'), env = {...process.env,MOONSHOT_MEMORY_HOME:join(temp,'home'),MOONSHOT_MEMORY_BINDING:''}
  mkdirSync(root)
  const cli = (args,input,exit=0) => {
    const r = spawnSync(process.execPath,[entry,...args,'--json'],{cwd:root,env,encoding:'utf8',input:input ? JSON.stringify(input) : ''})
    assert.equal(r.status,exit,args.join(' ')+r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }
  let n = 0
  const submit = (claim,extra={}) => cli(['propose'],{request_id:'r'+n++,task_id:'t',kind:'preference',basis:'user_statement',claim,evidence_ids:[],...extra}).proposal_id
  const publish = (claim,extra) => {
    const id = submit(claim,extra)
    return cli(['approve',id,'--digest',cli(['review',id]).digest])
  }
  const open = async name => {
    const client = new Client({name,version:'1'})
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve'],cwd:root,env,stderr:'ignore'}))
    const text = client.getInstructions(), {tools} = await client.listTools()
    await client.close()
    return {text,description:tools.find(x => x.name==='memory_recall').description}
  }
  const apply = host => cli(['rules',host,'--apply',cli(['rules',host]).digest])
  cli(['init'])
  cli(['bind','--root',root])
  return {root,env,cli,submit,publish,open,apply,file:name => join(root,name)}
}

test('hook-context --host and MCP recognize only live worktrees of the registered family', async t => {
  const {root,env,cli,publish} = setup(t)
  const git = (...args) => execFileSync('git',['-C',root,...args],{stdio:'pipe'})
  git('init','-q')
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','base')
  const owner = cli(['bind'])
  const claim = 'Keep the fixture isolated.'
  const {wiki_id} = publish(claim)
  const sibling = name => join(root,'..',name)
  const hook = sibling('hook'), mcp = sibling('mcp'), remote = sibling('remote')
  for (const path of [hook,mcp,remote]) git('worktree','add','--detach',path)
  const start = (cwd,...args) => spawnSync(process.execPath,[entry,'hook-context',...args],{cwd,env,encoding:'utf8'}).stdout
  const connect = async (cwd,path) => {
    const client = new Client({name:'fixture',version:'1'},{capabilities:{roots:{}}})
    client.setRequestHandler(ListRootsRequestSchema,()=>({roots:[{uri:pathToFileURL(path).href}]}))
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve'],cwd,env,stderr:'ignore'}))
    try {
      const result = await client.callTool({name:'memory_read',arguments:{ids:[wiki_id]}})
      return {rules:client.getInstructions()??'',body:JSON.stringify(result)}
    } finally { await client.close() }
  }
  assert.match(start(hook),/UNBOUND/)
  assert.ok(start(hook,'--host','codex').includes(claim))
  const direct = await connect(mcp,mcp)
  assert.equal(direct.rules,'') // roots are unknown during initialize
  assert.ok(direct.body.includes(claim))
  assert.ok((await connect(sibling('.'),remote)).body.includes(claim))
  const clone = sibling('clone'), copy = sibling('copy'), foreign = sibling('foreign')
  git('clone','-q',root,clone)
  mkdirSync(copy)
  writeFileSync(join(copy,'.git'),readFileSync(join(hook,'.git')))
  git('-C',clone,'worktree','add','--detach',foreign)
  for (const cwd of [clone,copy,foreign]) {
    assert.equal(start(cwd,'--host','codex'),'')
    const {rules,body} = await connect(cwd,cwd)
    assert.equal(rules,'')
    assert.match(body,/UNBOUND/)
  }
  const rows = JSON.parse(readFileSync(join(env.MOONSHOT_MEMORY_HOME,'bindings.json')))
  assert.equal(rows.length,4)
  assert.ok(rows.every(row=>row.project_id===owner.project_id))
  const other = cli(['bind','--root',clone])
  assert.notEqual(other.project_id,owner.project_id)
  const isolated = await connect(foreign,foreign)
  assert.ok(!isolated.rules.includes(claim) && !isolated.body.includes(claim))
  const registered = JSON.parse(readFileSync(join(env.MOONSHOT_MEMORY_HOME,'bindings.json')))
  assert.equal(registered.find(row=>row.root===foreign)?.project_id,other.project_id)
})

test('the block is written only after its preview is confirmed, follows approvals and is removed exactly', t => {
  const {cli,submit,publish,apply,file} = setup(t)
  const own = '# Mine\r\n\r\nKeep this line.\r\n', path = file('CLAUDE.md')
  writeFileSync(path,own)
  const old = publish('Use tabs.')
  assert.equal(old.rule_files,undefined)
  submit('Waiting draft.')
  const preview = cli(['rules','claude'])
  assert.equal(preview.status,'preview')
  assert.ok(!preview.block.includes('Waiting'))
  assert.equal(readFileSync(path,'utf8'),own)
  assert.equal(cli(['rules','claude','--apply','0'.repeat(64)],undefined,3).code,'CONFLICT')
  assert.equal(readFileSync(path,'utf8'),own)

  assert.equal(cli(['rules','claude','--apply',preview.digest]).status,'applied')
  const first = readFileSync(path,'utf8')
  assert.ok(first.startsWith(own) && first.includes('- ['+old.wiki_id.slice(0,8)+'] Use tabs.'))
  assert.ok(!/[^\r]\n/.test(first))
  assert.equal(cli(['rules','claude']).status,'current')

  // A correction replaces the old text in the file. The other host's file is never created.
  const next = publish('Use four spaces.',{kind:'correction',target_id:old.wiki_id})
  assert.deepEqual(next.rule_files,[{file:'CLAUDE.md',status:'updated'}])
  const second = readFileSync(path,'utf8')
  assert.ok(second.includes('Use four spaces.') && !second.includes('Use tabs.') && second.startsWith(own))
  assert.ok(!existsSync(file('AGENTS.md')))

  assert.equal(cli(['rules','claude','--remove']).status,'removed')
  assert.equal(readFileSync(path,'utf8'),own)
  assert.equal(cli(['rules','claude','--remove']).status,'absent')
  apply('codex')
  cli(['rules','codex','--remove'])
  assert.ok(!existsSync(file('AGENTS.md')))
})

test('an edited or broken block is left alone and never undoes an approval', t => {
  const {cli,publish,apply,file} = setup(t)
  publish('Use tabs.')
  apply('claude')
  const path = file('CLAUDE.md')
  const edited = readFileSync(path,'utf8').replace('Use tabs.','Use tabs only here.')
  for (const text of [edited,edited+edited,'<!-- moonmem:rules:start 000000000000 -->\n']) {
    writeFileSync(path,text)
    assert.equal(cli(['rules','claude'],undefined,3).code,'CONFLICT')
    assert.equal(cli(['rules','claude','--remove'],undefined,3).code,'CONFLICT')
    const done = publish('Rule '+text.length+'.')
    assert.ok(done.wiki_id)
    assert.deepEqual(done.rule_files,[{file:'CLAUDE.md',status:'CONFLICT'}])
    assert.equal(readFileSync(path,'utf8'),text)
  }
  writeFileSync(path,'')
  publish('Never write <!-- moonmem:rules:end --> by hand.')
  assert.equal(cli(['rules','claude'],undefined,3).code,'CONFLICT')
  assert.equal(readFileSync(path,'utf8'),'')
})

test('a host that reads the block is not told twice, and every other host still gets the rules', async t => {
  const {publish,submit,open,apply,file} = setup(t)
  publish('Use tabs.')
  const before = await open('claude-code')
  assert.ok(before.text.includes('Use tabs.'))
  apply('claude')
  const claude = await open('claude-code')
  assert.ok(!claude.text.includes('Use tabs.') && !claude.description.includes('Use tabs.'))
  // Codex shows about 250 characters of this text.
  assert.match(claude.text.slice(0,240),/load the memory_recall tool before your first edit/)
  for (const name of ['codex-mcp-client','qwen-cli','agy']) assert.ok((await open(name)).description.includes('Use tabs.'),name)
  apply('codex')
  assert.ok(!(await open('codex-mcp-client')).description.includes('Use tabs.'))
  assert.ok((await open('agy')).description.includes('Use tabs.'))

  // Codex cuts project instructions at 32 KiB, so a long file keeps the tool route.
  const agents = readFileSync(file('AGENTS.md'),'utf8')
  writeFileSync(file('AGENTS.md'),'x'.repeat(33000)+'\n'+agents)
  assert.ok((await open('codex-mcp-client')).description.includes('Use tabs.'))
  writeFileSync(file('AGENTS.md'),agents)

  // A block from another checkout or an older approval is overruled, not trusted.
  const stale = readFileSync(file('CLAUDE.md'),'utf8')
  publish('Use LF.')
  writeFileSync(file('CLAUDE.md'),stale)
  submit('Waiting draft.')
  const late = await open('claude-code')
  assert.match(late.text,/block in CLAUDE\.md is out of date\. Follow this list instead\./)
  assert.ok(late.text.includes('Use LF.') && late.text.includes('1 proposed memory waits') && !late.text.includes('draft'))
})

test('approved lessons join the block with the date and files of their passed check, and follow later approvals', t => {
  const {root,cli,publish,apply,file} = setup(t)
  writeFileSync(join(root,'queue.js'),'export const push = job => job\n')
  const check = code => JSON.parse(spawnSync(process.execPath,[entry,'check','--json','--task','t','--label','behavior','--watch','queue.js','--',process.execPath,'-e','process.exit('+code+')'],
    {cwd:root,env:{...process.env,MOONSHOT_MEMORY_HOME:join(root,'..','home'),MOONSHOT_MEMORY_BINDING:''},encoding:'utf8'}).stdout).evidence_id
  const evidence = [check(1),check(0)]
  publish('Use tabs.')
  apply('claude')
  const before = readFileSync(file('CLAUDE.md'),'utf8')
  assert.doesNotMatch(before,/lessons/)
  const lesson = publish('Awaiting push from queue.js hung until it was wrapped in a Promise.',{kind:'lesson',basis:'observed',evidence_ids:evidence})
  assert.deepEqual(lesson.rule_files,[{file:'CLAUDE.md',status:'updated'}])
  const after = readFileSync(file('CLAUDE.md'),'utf8')
  assert.match(after,/- \[[0-9a-f]{8}\] Use tabs\.\nApproved lessons from earlier work/)
  assert.match(after,/Compare each one with the current code/)
  assert.match(after,/- Awaiting push from queue\.js hung until it was wrapped in a Promise\. \(check passed \d{4}-\d\d-\d\d, against queue\.js\)\n<!-- moonmem:rules:end/)
  assert.equal(cli(['rules','claude']).lessons,1)
  const hook = cli(['hook-context'])
  assert.equal(hook.count,1)
  assert.equal(hook.lessons,1)
  assert.match(hook.text,/User decisions and preferences:\n- .*Use tabs\./)
  assert.match(hook.text,/Verified lessons from prior failures:\n- Awaiting push.*against queue\.js/)
  assert.equal(readFileSync(file('CLAUDE.md'),'utf8'),after)
})

// H93: 1,200 rules in the block cost 0.216 USD a session and Codex stops reading at 32 KiB.
test('a block past the limit moves the rules to moonmem-rules.md and points to it', async t => {
  const {root,cli,publish,open,apply,file} = setup(t)
  const long = k => 'Rule '+k+' '+'keep this exact wording for every generated report file. '.repeat(25).trim()
  for (let k=0;k<18;k++) publish(long(k))
  const hook = cli(['hook-context'])
  assert.equal(hook.count,18)
  assert.equal(hook.text.split('\n').filter(l=>l.startsWith('- ')).length,hook.count)
  for (let k=0;k<18;k++) assert.ok(hook.text.includes(long(k)))
  assert.deepEqual(readdirSync(root),[])
  const preview = cli(['rules','codex'])
  assert.equal(preview.rules_file,'moonmem-rules.md')
  assert.match(preview.block,/^Approved rules from this project's user are in moonmem-rules\.md, \d+ lines \(version [0-9a-f]{12}\)/)
  assert.ok(!existsSync(file('moonmem-rules.md')))
  apply('codex')
  apply('claude')
  const side = readFileSync(file('moonmem-rules.md'),'utf8')
  assert.ok(side.startsWith('<!-- moonmem:rules-file'))
  for (let k=0;k<18;k++) assert.ok(side.includes(long(k)))
  assert.ok(Buffer.byteLength(readFileSync(file('AGENTS.md')))<4096)
  assert.ok(!readFileSync(file('CLAUDE.md'),'utf8').includes(long(0)))
  assert.equal(cli(['rules','claude']).status,'current')
  // The host that reads the pointer is not sent the list a second time.
  assert.doesNotMatch((await open('claude-code')).description,/Rule 0 /)
  publish('Rule new: tabs only.')
  assert.ok(readFileSync(file('moonmem-rules.md'),'utf8').includes('Rule new: tabs only.'))
  assert.equal(cli(['rules','codex']).status,'current')
  cli(['rules','codex','--remove'])
  assert.ok(existsSync(file('moonmem-rules.md')))
  cli(['rules','claude','--remove'])
  assert.ok(!existsSync(file('moonmem-rules.md')))
  // A file of the same name that moonmem did not write is never replaced.
  writeFileSync(file('moonmem-rules.md'),'my notes\n')
  cli(['rules','claude'],undefined,3)
  assert.equal(readFileSync(file('moonmem-rules.md'),'utf8'),'my notes\n')
  assert.ok(root)
})

// H94: without a block the connection never sent lessons, and hosts never searched for them (H88 2/8).
test('without a block the connection states approved lessons after the rules, once', async t => {
  const {root,publish,open,apply} = setup(t)
  writeFileSync(join(root,'queue.js'),'export const push = job => job\n')
  const check = code => JSON.parse(spawnSync(process.execPath,[entry,'check','--json','--task','t','--label','behavior','--watch','queue.js','--',process.execPath,'-e','process.exit('+code+')'],
    {cwd:root,env:{...process.env,MOONSHOT_MEMORY_HOME:join(root,'..','home'),MOONSHOT_MEMORY_BINDING:''},encoding:'utf8'}).stdout).evidence_id
  const evidence = [check(1),check(0)]
  const claim = 'Awaiting push from queue.js hung until it was wrapped in a Promise.'
  publish(claim,{kind:'lesson',basis:'observed',evidence_ids:evidence})
  const only = await open('claude-code')
  assert.match(only.text,/^The lessons below apply to work in /)
  assert.match(only.text,/Approved lessons from earlier work[^\n]*\n- Awaiting push from queue\.js hung[^\n]*\(check passed \d{4}-\d\d-\d\d, against queue\.js\)/)
  assert.doesNotMatch(only.text,/memory_propose/)
  publish('Use tabs.')
  const both = await open('claude-code')
  assert.match(both.text,/- \[[0-9a-f]{8}\] Use tabs\.\nApproved lessons from earlier work[^\n]*\n- Awaiting push/)
  const codex = await open('codex-mcp-client')
  assert.match(codex.description,/Use tabs\.\nApproved lessons from earlier work[^\n]*\n- Awaiting push/)
  apply('claude')
  const block = await open('claude-code')
  assert.doesNotMatch(block.text,/Awaiting push/)
  assert.doesNotMatch(block.description,/Awaiting push/)
})
