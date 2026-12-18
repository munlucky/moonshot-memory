import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fixture, entry } from './fixtures/project.mjs'
import { completed, lines, meta, stop } from './fixtures/session-adapters.mjs'
import { base } from '../dist/domain/records.js'
import { encode } from '../dist/store/project.js'

const ids = rows => rows.map(r=>r.id)

test('live and restarted stdio, CLI, current and context agree through review and index repair', async t => {
  const {root,run,env,data,db,project_id} = fixture(t)
  env.HOME = env.USERPROFILE = env.MOONSHOT_MEMORY_HOME
  delete env.MOONSHOT_MEMORY_BINDING
  delete env.MOONSHOT_MEMORY_STRICT_RECALL
  const {binding_id} = run(['bind','--root',root])
  let client
  async function connect() {
    await client?.close()
    client = new Client({name:'ranking-scope',version:'1'})
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve',binding_id],
      cwd:root,env:{MOONSHOT_MEMORY_HOME:env.MOONSHOT_MEMORY_HOME,HOME:env.HOME,USERPROFILE:env.USERPROFILE}}))
  }
  const input = {task_id:'X',query:'oak elm',limit:6}
  async function mcp(args=input,name='memory_recall') {
    const response = await client.callTool({name,arguments:args})
    assert.ok(!response.isError,JSON.stringify(response.content))
    assert.deepEqual(response.structuredContent,JSON.parse(response.content[0].text))
    return response.structuredContent
  }
  const current = () => {
    const proc = spawnSync(process.execPath,[entry,'recall','--current'],{
      cwd:root,env,encoding:'utf8',input:JSON.stringify(input),timeout:12000})
    assert.equal(proc.status,0,proc.stderr+proc.stdout)
    return JSON.parse(proc.stdout)
  }
  const context = () => run(['context'],{...input,trigger:'explicit'})
  async function verify(expected) {
    assert.deepEqual(await mcp(),expected)
    assert.deepEqual(run(['recall'],input),expected)
    assert.deepEqual(current(),{...expected,selection:'applied',withheld:[]})
    assert.deepEqual(ids(context().items),ids([...expected.wiki,...expected.evidence]))
    env.MOONSHOT_MEMORY_STRICT_RECALL = '1'
    try { assert.deepEqual(run(['recall'],input),expected) }
    finally { delete env.MOONSHOT_MEMORY_STRICT_RECALL }
  }
  const offer = (task_id,claim,request_id=claim,evidence_ids=[],target_id) => run(['propose'],{
    task_id,claim,request_id,evidence_ids,target_id,basis:'user_statement',kind:target_id?'correction':'decision'
  }).proposal_id
  const decide = (id,action='approve') => {
    const {digest} = run(['review',id])
    return run([action,id,'--digest',digest]).wiki_id
  }
  const check = task => run(['check','--task',task,'--label','elm','--',process.execPath,'-v']).evidence_id
  const [oak,elm] = 'oak elm fir ash yew birch pine beech'.split(' ').map(word=>decide(offer('X',word)))
  await connect()
  try {
    const before = run(['recall'],input)
    assert.deepEqual(ids(before.wiki),[elm,oak])
    await verify(before)
    const log = join(root,'synthetic.jsonl')
    writeFileSync(log,lines([meta(root),
      completed({type:'UserMessage',id:'q',content:[{type:'text',text:'elm elm'}]}),stop]))
    const session = ['session','import','--host','codex','--source',log]
    const plan = run([...session,'--dry-run'])
    assert.equal(plan.added,1)
    assert.deepEqual(await mcp(),before)
    assert.equal(run([...session,'--apply',plan.digest]).added,1)
    assert.equal(run([...session,'--dry-run']).added,0)
    unlinkSync(log)
    assert.deepEqual(await mcp(),before)
    const pending = await mcp({task_id:'Y',claim:'elm',request_id:'other',basis:'user_statement',
      kind:'decision',evidence_ids:[]},'memory_propose')
    assert.deepEqual(await mcp({...input,limit:1}),{...before,wiki:before.wiki.slice(0,1)})
    decide(pending.proposal_id)
    assert.deepEqual(await mcp(),before)
    const draft = offer('X','elm','same')
    assert.deepEqual(await mcp(),before)
    decide(draft,'reject')
    assert.equal(run(['review',draft]).rejected,true)
    check('Y')
    await mcp({task_id:'X',request_id:'h',progress:'elm',next_action:'oak',evidence_ids:[]},'memory_handoff')
    await verify(before)
    const source = check('X')
    const checked = await mcp()
    assert.deepEqual(checked.wiki,before.wiki)
    assert.deepEqual(ids(checked.evidence),[source])
    const fix = offer('X','elm revised','fix',[source],elm)
    assert.equal(offer('X','elm revised','fix',[source],elm),fix)
    assert.deepEqual(await mcp(),checked)
    const revised = decide(fix)
    const after = await mcp()
    assert.deepEqual(ids(after.wiki).sort(),[oak,revised].sort())
    assert.deepEqual(after.evidence,checked.evidence)
    const history = {...input,include_superseded:true}
    const historical = await mcp(history)
    assert.deepEqual(ids(historical.wiki).sort(),[oak,elm,revised].sort())
    assert.equal(historical.wiki.find(r=>r.id===elm).review,'superseded')
    await connect()
    await verify(after)
    run(['reindex'])
    assert.deepEqual(run(['recall'],history),historical)
    assert.deepEqual(await mcp(history),historical)

    // Publish one canonical file without updating SQLite. A full rebuild would trip the trigger.
    const extra = base(project_id,'X','oak passed')
    const path = join(data,'evidence',extra.id+'.json')
    const sql = db()
    try {
      sql.exec("CREATE TRIGGER keep_wiki BEFORE DELETE ON docs WHEN OLD.kind='wiki' BEGIN SELECT RAISE(ABORT,'rebuilt'); END")
      writeFileSync(path,encode({...extra,kind:'evidence',label:'oak',source:'check',observed:'passed',
        observed_at:extra.recorded_at,exit_code:0,watched:[],refs:[]}))
      const delta = await mcp()
      assert.deepEqual(delta.wiki,after.wiki)
      assert.deepEqual(ids(delta.evidence).sort(),[source,extra.id].sort())
      assert.deepEqual(run(['recall'],input),delta)
      unlinkSync(path)
      assert.deepEqual(await mcp(),after)
      sql.exec('DROP TRIGGER keep_wiki')
      sql.prepare('DELETE FROM search WHERE rowid=(SELECT rid FROM docs WHERE id=?)').run(revised)
      assert.deepEqual(await mcp(),after)
      assert.equal(sql.prepare('SELECT count(*) n FROM search WHERE rowid=(SELECT rid FROM docs WHERE id=?)').get(revised).n,1)
    } finally { sql.close() }

    const original = join(data,'evidence',source+'.json')
    const bytes = readFileSync(original)
    const duplicate = join(data,'evidence',randomUUID()+'.json')
    writeFileSync(duplicate,bytes)
    assert.deepEqual(await mcp(),after)
    assert.ok(run(['delete',source]).diagnostics.some(p=>p.endsWith(basename(duplicate))))
    unlinkSync(duplicate)
    const preview = run(['delete',source])
    assert.equal(preview.status,'confirmation_required')
    assert.ok(preview.incoming.some(row=>row.id===revised))
    assert.deepEqual(readFileSync(original),bytes)
    await verify(after)
    assert.equal(run(['delete',source,'--digest',preview.digest]).status,'deleted')
    const missing = await mcp()
    assert.deepEqual(ids(missing.wiki),ids(after.wiki))
    assert.deepEqual(missing.missing_source_ids,[source])
    assert.deepEqual(missing.evidence,[])
    assert.equal(missing.wiki.find(row=>row.id===revised).comparison,'unknown')
    assert.equal(current().selection,'incomplete_source')
    assert.deepEqual(context().items,[])
    run(['reindex'])
    assert.deepEqual(run(['recall'],input),missing)
    writeFileSync(original,bytes)
    await verify(after)
  } finally { await client.close() }
})
