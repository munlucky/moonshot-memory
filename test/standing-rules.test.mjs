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
  t.after(() => {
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
  const connect = async (cwd,args=[],env={}) => {
    const client = new Client({name:'test',version:'1'})
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve',...args],cwd,
      env:{MOONSHOT_MEMORY_HOME:home,...env},stderr:'ignore'}))
    const text = client.getInstructions()
    const {tools} = await client.listTools()
    await client.close()
    assert.ok(tools.some(tool => tool.name === 'memory_recall'))
    return text
  }
  return {temp,project,connect}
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
  assert.ok(lines[0].includes(a.b.root) && lines[0].includes('Ignore them for any other folder'))
  assert.deepEqual(lines.slice(1),['- ['+yaml+'] Allow YAML in tests again.','- ['+bun+'] Use `bun install` instead of `npm install`.'])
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
  const {project,connect} = setup(t)
  const a = project('a')
  a.publish('Always throw AppError.')
  const [,id] = (await connect(a.root)).match(/^- \[(.+?)\] Always throw AppError\.$/m)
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
  const current = '- ['+wiki+'] Always throw DomainError.'
  assert.deepEqual((await connect(a.root)).split('\n').slice(1),[current])
  rmSync(join(a.data,'index.sqlite'))
  withProject(a.b,p => assert.ok(p.superseded.has(id)))
  assert.deepEqual((await connect(a.root)).split('\n').slice(1),[current])
})

test('rules are capped whole, and a damaged store starts the server without rules', async t => {
  const {project,connect} = setup(t)
  const a = project('a')
  const long = 'Never deploy on Friday unless '+'the release owner agrees and '.repeat(50)+'signs.'
  a.publish(long)
  for (let i = 0; i < 22; i++) a.publish('Rule number '+i+' applies.')
  const lines = (await connect(a.root)).split('\n')
  assert.equal(lines.length,22)
  assert.match(lines[1],/^- \[[0-9a-f-]{36}\] Rule number 21 applies\.$/)
  assert.equal(lines.at(-1),'3 more not shown. Search them with memory_recall.')
  assert.ok(!lines.some(line => line.includes('Never deploy')))

  const folder = join(a.data,'wiki')
  const file = join(folder,readdirSync(folder)[0])
  writeFileSync(file,readFileSync(file,'utf8').replace('applies','is void'))
  const damaged = await connect(a.root)
  assert.ok(damaged === undefined || !damaged.includes('is void'))
})
