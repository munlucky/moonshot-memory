import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { approve, propose, reject, review } from '../dist/domain/knowledge.js'
import { check } from '../dist/domain/check.js'

const entry = resolve('dist/cli/main.js')

function setup(t) {
  const temp = mkdtempSync(join(tmpdir(),'moonmem-rules-'))
  const old = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(temp,'home')
  const clients = []
  t.after(async () => {
    for (const client of clients) await client.close()
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const project = name => {
    const root = join(temp,name)
    mkdirSync(root)
    const b = bind(root)
    let n = 0
    const submit = (claim,extra={}) => withProject(b,p => propose(p,{request_id:'r'+n++,task_id:'t',kind:'preference',
      basis:'user_statement',claim,evidence_ids:[],...extra}).proposal_id)
    const publish = (claim,extra) => {
      const id = submit(claim,extra)
      return withProject(b,p => approve(p,id,review(p,id).digest).wiki_id)
    }
    return {b,root,submit,publish,data:join(home,'projects',b.project_id)}
  }
  // Returns the initialize instructions and proves the server still answers.
  const open = async (cwd,args=[],env={},name='test') => {
    const client = new Client({name,version:'1'})
    clients.push(client)
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve',...args],cwd,
      env:{MOONSHOT_MEMORY_HOME:home,...env},stderr:'ignore'}))
    const text = client.getInstructions()
    const {tools} = await client.listTools()
    const {description} = tools.find(tool => tool.name === 'memory_recall')
    return {client,text,description,tools}
  }
  const connect = async (...options) => {
    const {client,text} = await open(...options)
    await client.close()
    return text
  }
  return {temp,project,open,connect}
}

test('connecting states only current approved user rules of the folder the server runs in', async t => {
  const {temp,project,connect} = setup(t)
  const a = project('a'), other = project('b')
  assert.equal(await connect(a.root),undefined)

  const bun = a.publish('Use `bun install` instead of `npm install`.')
  const before = a.publish('Keep YAML out of tests.')
  const evidence = check(a.b,'t',[],[process.execPath,'-e','process.exit(0)']).evidence_id
  const yaml = a.publish('Allow YAML\nin tests again.',{kind:'correction',target_id:before,evidence_ids:[evidence]})
  a.publish('Observed build order.',{kind:'decision',basis:'observed',evidence_ids:[evidence]})
  a.submit('Pending rule.')
  const refused = a.submit('Rejected rule.')
  withProject(a.b,p => reject(p,refused,review(p,refused).digest))
  other.publish('Rule of another project.')

  const text = await connect(a.root)
  const lines = text.split('\n')
  assert.ok(lines[1].includes(a.b.root) && lines[1].includes('Ignore them for any other folder'))
  assert.match(lines[2],/^1 proposed memory waits .* moonmem review --interactive$/)
  assert.ok(!text.includes('Pending rule'))
  assert.deepEqual(lines.slice(3),['- ['+yaml.slice(0,8)+'] Allow YAML in tests again.','- ['+bun.slice(0,8)+'] Use `bun install` instead of `npm install`.'])
  const nested = join(a.root,'src')
  mkdirSync(nested)
  assert.equal(await connect(nested),text)
  assert.equal(await connect(a.root,[a.b.binding_id]),text)

  // A binding kept in global settings never carries rules into another folder.
  assert.equal(await connect(other.root,[a.b.binding_id]),undefined)
  assert.equal(await connect(other.root,[],{MOONSHOT_MEMORY_BINDING:a.b.binding_id}),undefined)
  assert.equal(await connect(temp,[a.b.binding_id]),undefined)
  assert.equal(await connect(temp),undefined)
  assert.equal(await connect(a.root,['--v1-only']),undefined)
})

test('a user changes a rule in a later task with the ID stated at connect', async t => {
  const {project,open,connect} = setup(t)
  const a = project('a')
  a.publish('Always throw AppError.')
  const {client,text} = await open(a.root,[a.b.binding_id])
  const [,listed] = text.match(/^- \[(.+?)\] Always throw AppError\.$/m)
  assert.equal(listed.length,8)
  // The listed ID works on this connection and is stored as the full wiki ID.
  const call = async target_id => {
    const result = await client.callTool({name:'memory_propose',arguments:{request_id:'mcp-'+target_id,task_id:'later',
      kind:'correction',basis:'user_statement',claim:'Always throw a typed error.',target_id,evidence_ids:[]}})
    return JSON.parse(result.content[0].text)
  }
  const viaHost = (await call(listed)).proposal_id
  assert.equal((await call('00000000')).code,'INVALID_REFERENCE')
  await client.close()
  const id = withProject(a.b,p => review(p,viaHost)).target_id
  assert.ok(id.startsWith(listed) && id.length===36)
  const next = {kind:'correction',task_id:'later',target_id:id}

  // Only the user's own statement crosses tasks or stands without a check.
  assert.throws(() => a.submit('Always throw DomainError.',{...next,basis:'observed'}),{code:'INVALID_REFERENCE'})
  assert.throws(() => a.submit('Always throw DomainError.',{...next,basis:'hypothesis'}),{code:'INVALID_REFERENCE'})
  const bare = a.submit('Always throw DomainError.',{...next,task_id:'t',basis:'observed'})
  assert.deepEqual(withProject(a.b,p => review(p,bare)).missing,['정정 또는 결정 근거'])

  const first = a.submit('Always throw DomainError.',next)
  const rival = a.submit('Always throw TypeError.',next)
  const seen = withProject(a.b,p => review(p,first))
  const stale = withProject(a.b,p => review(p,rival)).digest
  assert.deepEqual([seen.diff.before,seen.missing],['Always throw AppError.',[]])
  assert.ok((await connect(a.root)).includes('AppError'))
  const wiki = withProject(a.b,p => approve(p,first,seen.digest).wiki_id)
  assert.throws(() => withProject(a.b,p => approve(p,rival,stale)),{code:'CONFLICT'})
  assert.throws(() => a.submit('Always throw RangeError.',next),{code:'CONFLICT'})
  const current = '- ['+wiki.slice(0,8)+'] Always throw DomainError.'
  assert.deepEqual((await connect(a.root)).split('\n').filter(x => x.startsWith('- [')),[current])
  rmSync(join(a.data,'index.sqlite'))
  withProject(a.b,p => assert.ok(p.superseded.has(id)))
  assert.deepEqual((await connect(a.root)).split('\n').filter(x => x.startsWith('- [')),[current])
})

test('waiting proposals are announced by count only, and only while they wait', async t => {
  const {project,open,connect} = setup(t)
  const a = project('a')
  a.publish('Approved elsewhere.',{kind:'decision',basis:'observed',
    evidence_ids:[check(a.b,'t',[],[process.execPath,'-e','process.exit(0)']).evidence_id]})
  const ids = [a.submit('Secret draft one.'),a.submit('Secret draft two.'),a.submit('Secret  draft two.')]
  const {client,text,description} = await open(a.root,[],{},'codex-mcp-client')
  await client.close()
  assert.match(text,/^2 proposed memories wait for the user's review .* moonmem review --interactive$/)
  // Codex shows about 250 characters here, so the command must fit.
  assert.ok(text.length<=250)
  assert.ok(description.endsWith(text) && !description.includes('Secret'))
  assert.equal(await connect(a.root,['--v1-only']),undefined)
  for (const id of ids) withProject(a.b,p => reject(p,id,review(p,id).digest))
  assert.equal(await connect(a.root),undefined)
})

test('rules stay whole within each host limit, and a damaged store starts the server without rules', async t => {
  const {project,open,connect} = setup(t)
  const a = project('a')
  const plain = await open(a.root)
  await plain.client.close()
  assert.ok(!plain.description.includes('Approved rules'))

  const long = 'Never deploy on Friday unless '+'the release owner agrees and '.repeat(50)+'signs.'
  const texts = Array.from({length:60},(_,i) => 'Rule number '+i+' applies to '+'every '.repeat(12)+'file.')
  a.publish(long)
  for (const text of texts) a.publish(text)
  const listed = text => [...text.matchAll(/^- \[[0-9a-f]{8}\] (.+)$/gm)].map(m => m[1])
  const all = [...texts].reverse()

  // Claude Code cuts both fields near 4,096 characters. Codex shows about 250 of the first and all of the second.
  const other = await open(a.root)
  await other.client.close()
  assert.ok(other.text.length<=4000 && other.description.length<=4000)
  const first = listed(other.text), rest = listed(other.description)
  assert.ok(first.length>20 && rest.length>20)
  assert.deepEqual([...first,...rest],all.slice(0,first.length+rest.length))
  assert.match(other.text,new RegExp('\\n'+(61-first.length)+' more in the description of the memory_recall tool\\.$'))
  assert.match(other.description,new RegExp('\\n'+(61-first.length-rest.length)+' more not shown\\. Search them with memory_recall\\.$'))
  assert.match(other.text.slice(0,240),/load the memory_recall tool before your first edit/)

  const codex = await open(a.root,[],{},'codex-mcp-client')
  await codex.client.close()
  assert.deepEqual(listed(codex.description),[...all,long])
  assert.ok(codex.description.length<=12000)
  assert.deepEqual(codex.tools.filter(x => x.name!=='memory_recall'),other.tools.filter(x => x.name!=='memory_recall'))
  const fixed = await open(a.root,['--v1-only'],{},'codex-mcp-client')
  await fixed.client.close()
  assert.ok(!fixed.description.includes('Approved rules'))

  const folder = join(a.data,'wiki')
  const file = join(folder,readdirSync(folder)[0])
  writeFileSync(file,readFileSync(file,'utf8').replace('applies to','is void for'))
  const damaged = await connect(a.root)
  assert.ok(damaged === undefined || !damaged.includes('is void for'))
})
