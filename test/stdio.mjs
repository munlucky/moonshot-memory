import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { Ajv2020 } from 'ajv/dist/2020.js'

const catalog = JSON.parse(readFileSync('docs/sot/mcp-tools.v1.json','utf8'))
const cases = JSON.parse(readFileSync('docs/sot/cases.json','utf8'))
const ajv = new Ajv2020({strict:false})
const outputs = new Map(catalog.tools.map(t => [t.name,ajv.compile(t.outputSchema)]))
const entry = resolve('dist/cli/main.js')

test('real stdio: contracts, independent checks, review, correction and isolated restart', async t => {
  const temp = mkdtempSync(resolve('p1-'))
  const root = join(temp,'한글 저장소')
  mkdirSync(root)
  const home = join(temp,'home')
  const env = {...process.env,MOONSHOT_MEMORY_HOME:home}
  delete env.MOONSHOT_MEMORY_BINDING
  const clients = new Set()
  t.after(async () => {
    for (const client of clients) await client.close()
    rmSync(temp,{recursive:true,force:true})
  })
  function cli(args, status=0) {
    const r = spawnSync(process.execPath,[entry,...args],{cwd:root,env,encoding:'utf8',timeout:10000})
    assert.equal(r.status,status,r.stdout + r.stderr)
    return JSON.parse(r.stdout)
  }
  const {binding_id,project_id} = cli(['bind','--root','.'])
  const data = join(home,'projects',project_id)
  async function connect(binding, explicit, hostRoot, qwen=false) {
    const client = new Client({name:'test',version:'1'},hostRoot ? {capabilities:{roots:{}}} : {})
    if (hostRoot) client.setRequestHandler(ListRootsRequestSchema,()=>{
      if (hostRoot instanceof Error) throw hostRoot
      return {roots:[].concat(hostRoot).map(path=>({uri:pathToFileURL(path).href}))}
    })
    const transport = new StdioClientTransport({
      command:process.execPath,args:[entry,'serve',...(qwen?['--qwen']:[]),...[].concat(explicit??[])],cwd:temp,
      env:{MOONSHOT_MEMORY_HOME:home, MOONSHOT_MEMORY_BINDING:binding ?? '',MOONSHOT_MEMORY_TRACE:'file'},
      stderr:'ignore'
    })
    let negotiated
    transport.setProtocolVersion = version => { negotiated = version }
    clients.add(client)
    await client.connect(transport)
    assert.ok(negotiated)
    t.diagnostic('negotiated ' + negotiated)
    const listed = await client.listTools()
    if (qwen) {
      const expected = structuredClone(catalog)
      for (const [name,required] of Object.entries({memory_resume:[],memory_recall:['query'],memory_read:['ids']})) {
        const tool = expected.tools.find(t=>t.name===name)
        const description = listed.tools.find(t=>t.name===name).description
        assert.doesNotMatch(description,/task_id|run_id|handoff_id|window|surrounding events/)
        tool.description = description
        const properties = Object.fromEntries(required.map(key=>[key,tool.inputSchema.properties[key]]))
        tool.inputSchema = {type:'object',properties,required,additionalProperties:false}
      }
      assert.deepEqual(listed,expected)
    } else assert.deepEqual(listed,catalog)
    async function call(name,args,error) {
      const result = await client.callTool({name,arguments:args})
      const body = JSON.parse(result.content[0].text)
      if (error) {
        assert.equal(result.isError,true)
        assert.equal(body.code,error)
        assert.equal(body.retryable,false)
        assert.equal(result.structuredContent,undefined)
        return body
      }
      assert.ok(!result.isError,JSON.stringify(body))
      assert.deepEqual(body,result.structuredContent)
      const valid = outputs.get(name)
      assert.ok(valid(body),JSON.stringify(valid.errors))
      return body
    }
    return {call,close:async()=>{await client.close();clients.delete(client)}}
  }
  function failure(expected) {
    const log=readFileSync(join(home,'moonmem-timing.jsonl'),'utf8')
    assert.ok(!log.includes(binding_id) && !log.includes(root) && !log.includes('roots unavailable'))
    const last=JSON.parse(log.trimEnd().split('\n').at(-1))
    assert.equal(last.outcome,'error')
    assert.equal(last.failure,expected)
  }
  for (const [reason,...args] of [['binding_missing'],['binding_conflict',binding_id,'other'],
    ['binding_root',binding_id,undefined,temp],['binding_invalid','not-registered']]) {
    const c = await connect(...args)
    await c.call('memory_resume',{},'UNBOUND')
    failure(reason)
    await c.close()
  }
  const otherRoot = join(temp,'second')
  mkdirSync(otherRoot)
  const secondBinding = cli(['bind','--root',otherRoot])
  for (const roots of [[],[root,otherRoot],[otherRoot]]) {
    const denied = await connect(binding_id,undefined,roots)
    await denied.call('memory_resume',{},'UNBOUND')
    await denied.close()
  }
  const roots = [root]
  const direct = await connect(undefined,undefined,roots)
  await direct.call('memory_resume',{})
  roots[0] = otherRoot
  await direct.call('memory_resume',{},'UNBOUND')
  failure('connection_changed')
  await direct.call('memory_handoff',{request_id:'blocked',task_id:'T1',progress:'x',next_action:'y'},'UNBOUND')
  await direct.close()
  const second = await connect(undefined,undefined,otherRoot)
  await second.call('memory_resume',{})
  await second.close()
  const c = await connect(binding_id,undefined,root)
  const call = c.call
  for (const row of cases.invalid) await call(row.tool,row.input,'INVALID_INPUT')
  const file = join(root,'cache')
  function check(code) {
    writeFileSync(file,String(code))
    return cli(['check','--host','codex','--session','S','--event','check-'+code,'--topic','재검증대상','--label','캐시 만료 검사','--task','T1','--watch','cache','--',
      process.execPath,'-e','process.exit('+code+')'],code).evidence_id
  }
  const e1 = check(1)
  const h = await call('memory_handoff',{request_id:'h',task_id:'T1',progress:'오류',
    next_action:'재검사',evidence_ids:[e1]})
  const e2 = check(0)
  const resumed = await call('memory_resume',{})
  assert.equal(resumed.handoffs[0].id,h.handoff_id)
  assert.equal(resumed.checks[0].comparison,'changed')
  const query = {query:'캐시'.normalize('NFD')}
  const first = await call('memory_recall',query)
  assert.equal(first.coverage,'both_searched')
  assert.equal(first.wiki.length,0)
  assert.deepEqual(first.evidence.map(e=>e.id),[e2,e1])
  assert.deepEqual((await call('memory_recall',{...query,task_id:'T2'})).evidence,[])
  await call('memory_recall',{query:'" OR * ../ ; DROP TABLE docs'})
  const proposal = {request_id:'r1',task_id:'T1',kind:'lesson',claim:'캐시 만료 경계 수정',
    basis:'observed',evidence_ids:[e1,e2],topics:['경계설정'],event:{host:'claude',session_id:'S2',event_id:'P'}}
  const p1 = await call('memory_propose',proposal)
  assert.equal(p1.status,'pending_review')
  assert.deepEqual(cli(['review','--task','T1']).pending,[p1.proposal_id])
  assert.deepEqual((await call('memory_read',{ids:[p1.proposal_id]})).unavailable_ids,[p1.proposal_id])
  assert.equal((await call('memory_recall',{query:'재검증대상'})).evidence.length,2)
  assert.deepEqual(await call('memory_propose',proposal),p1)
  await call('memory_propose',{...proposal,claim:'다른 주장'},'CONFLICT')
  assert.equal((await call('memory_recall',query)).wiki.length,0)
  const review = id => cli(['review',id])
  const approve = (id,digest,exit) => cli(['approve',id,'--digest',digest],exit)
  const draft = review(p1.proposal_id)
  assert.deepEqual(draft.diff,{before:'',after:proposal.claim})
  assert.equal(approve(p1.proposal_id,'0'.repeat(64),3).code,'CONFLICT')
  const sourcePath = join(data,'evidence',e1+'.json')
  const original = readFileSync(sourcePath)
  writeFileSync(sourcePath,Buffer.concat([original,Buffer.from(' ')]))
  assert.equal(approve(p1.proposal_id,draft.digest,3).code,'CONFLICT')
  writeFileSync(sourcePath,original)
  const d1 = approve(p1.proposal_id,draft.digest).wiki_id
  // Without roots either trusted ID suffices. With roots every source must agree.
  for (const args of [[binding_id],[undefined,binding_id],[binding_id,binding_id,root,true]]) {
    const ok = await connect(...args)
    assert.equal((await ok.call('memory_recall',query)).wiki[0].id,d1)
    await ok.close()
  }
  for (const [reason,...args] of [
    ['binding_conflict',binding_id,secondBinding.binding_id,root],
    ['binding_conflict',secondBinding.binding_id,binding_id,root],
    ['roots_empty',undefined,binding_id,[]],['roots_multiple',undefined,binding_id,[root,otherRoot]],
    ['roots_request',undefined,binding_id,new Error('roots unavailable')],
    ['roots_invalid',undefined,binding_id,join(temp,'missing')],
    ['arguments',undefined,[binding_id,'--qwen']]
  ]) {
    const blocked = await connect(...args)
    await blocked.call('memory_read',{ids:[d1]},'UNBOUND')
    failure(reason)
    await blocked.close()
  }
  const origin = (await call('memory_read',{ids:[d1]})).records[0].origin
  assert.deepEqual(origin,{...proposal.event,task_id:'T1',basis:'observed'})
  const ranked = await call('memory_recall',{...query,limit:1})
  assert.deepEqual(ranked.wiki[0].source_ids,[e1,e2])
  assert.equal(ranked.evidence.length,1)
  assert.deepEqual(ranked.missing_source_ids,[])
  const invented = {...query,task_id:'invented-task',run_id:'invented-run'}
  const empty = await call('memory_recall',invented)
  assert.equal(empty.coverage,'both_searched')
  assert.deepEqual(empty.wiki,[])
  assert.deepEqual(empty.evidence,[])
  const qwenRoots = [root]
  const qwen = await connect(binding_id,undefined,qwenRoots,true)
  assert.deepEqual(await qwen.call('memory_resume',{}),await call('memory_resume',{}))
  const hits = await qwen.call('memory_recall',query)
  assert.deepEqual(hits,await call('memory_recall',query))
  assert.deepEqual(hits.wiki.map(w=>w.id),[d1])
  const ids = [hits.wiki[0].id,...hits.wiki[0].source_ids]
  const details = await qwen.call('memory_read',{ids})
  assert.deepEqual(details.records.map(r=>r.id),[d1,e1,e2])
  assert.equal(details.records[0].excerpt,proposal.claim)
  await qwen.call('memory_recall',invented,'INVALID_INPUT')
  await qwen.call('memory_recall',{...query,limit:1},'INVALID_INPUT')
  await qwen.call('memory_recall',{},'INVALID_INPUT')
  await qwen.call('memory_read',{ids,window:0},'INVALID_INPUT')
  await qwen.call('memory_resume',{task_id:'T1'},'INVALID_INPUT')
  assert.deepEqual(await qwen.call('memory_propose',proposal),p1)
  qwenRoots[0] = otherRoot
  await qwen.call('memory_recall',invented,'UNBOUND')
  await qwen.close()
  const mismatch = await connect(binding_id,'other',undefined,true)
  await mismatch.call('memory_read',{ids},'UNBOUND')
  await mismatch.close()
  const correction = {...proposal,kind:'correction',target_id:d1,request_id:'r2',event:{...proposal.event,event_id:'C'},
    claim:'캐시 만료 경계 재검증',evidence_ids:[e2]}
  const p2 = await call('memory_propose',correction)
  const other = await call('memory_propose',{...correction,event:{...proposal.event,event_id:'C2'},request_id:'r3',claim:'경쟁 정정'})
  const stale = review(other.proposal_id)
  const diff = review(p2.proposal_id)
  assert.equal(diff.diff.before,proposal.claim)
  assert.deepEqual((await call('memory_recall',query)).wiki.map(w=>w.id),[d1])
  const d2 = approve(p2.proposal_id,diff.digest).wiki_id
  assert.equal(approve(p2.proposal_id,diff.digest).wiki_id,d2)
  assert.equal(approve(other.proposal_id,stale.digest,3).code,'CONFLICT')
  await c.close()
  renameSync(join(data,'index.sqlite'),join(data,'old.sqlite'))
  cli(['reindex'])
  const fresh = await connect(undefined,binding_id)
  const latest = await fresh.call('memory_recall',{...query,limit:1})
  assert.deepEqual(latest.wiki.map(w=>w.id),[d2])
  assert.equal(latest.wiki[0].comparison,'matched')
  const past = await fresh.call('memory_recall',{...query,include_superseded:true})
  assert.equal(past.wiki.find(w=>w.id===d1).review,'superseded')
  const read = await fresh.call('memory_read',{ids:[d1,d2,e1,e2,'absent'],window:2})
  assert.deepEqual(read.records.map(r=>r.id),[d1,d2,e1,e2])
  assert.deepEqual(read.unavailable_ids,['absent'])
  rmSync(join(data,'evidence',e2+'.json'))
  const lost = await fresh.call('memory_recall',query)
  assert.deepEqual(lost.missing_source_ids,[e2])
  assert.equal(lost.wiki[0].comparison,'unknown')
  const wiki = join(data,'wiki',d2+'.md')
  writeFileSync(wiki,readFileSync(wiki,'utf8').replaceAll(correction.claim,'캐시 변조'))
  assert.ok(!(await fresh.call('memory_recall',query)).wiki.some(w=>w.id===d2))
  assert.equal(cli(['doctor']).diagnostics.length,1)
})
