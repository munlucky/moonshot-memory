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

import { episodeTool, qwenEpisodeTool } from '../dist/adapters/mcp/episode.js'

const catalog = JSON.parse(readFileSync('docs/sot/mcp-tools.v1.json','utf8'))
const cases = JSON.parse(readFileSync('docs/sot/cases.json','utf8'))
const ajv = new Ajv2020({strict:false})
const outputs = new Map([
  ...catalog.tools.map(t => [t.name,ajv.compile(t.outputSchema)]),
  [episodeTool.name, ajv.compile(episodeTool.outputSchema)]
])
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
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  function cli(args, status=0) {
    const r = spawnSync(process.execPath,[entry,...args],{cwd:root,env,encoding:'utf8',timeout:10000})
    assert.equal(r.status,status,r.stdout + r.stderr)
    return JSON.parse(r.stdout)
  }
  const {binding_id,project_id} = cli(['bind','--root','.'])
  const data = join(home,'projects',project_id)
  async function connect(binding, explicit, hostRoot, qwen=false, extraFlags=[]) {
    const client = new Client({name:'test',version:'1'},hostRoot ? {capabilities:{roots:{}}} : {})
    if (hostRoot) client.setRequestHandler(ListRootsRequestSchema,()=>{
      if (hostRoot instanceof Error) throw hostRoot
      return {roots:[].concat(hostRoot).map(path=>({uri:pathToFileURL(path).href}))}
    })
    const transport = new StdioClientTransport({
      command:process.execPath,args:[entry,'serve',...(qwen?['--qwen']:[]),...extraFlags,...[].concat(explicit??[])],cwd:temp,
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
    const v1Only = extraFlags.includes('--v1-only')
    const expected = structuredClone(catalog)
    // memory_propose is listed without its top-level condition. Calls still enforce it below.
    const proposal = expected.tools.find(t=>t.name==='memory_propose').inputSchema
    assert.equal(proposal.allOf.length,1)
    delete proposal.allOf
    proposal.properties.target_id.description = 'Approved wiki ID to replace. Required when kind is correction.'
    for (const tool of listed.tools) assert.ok(!['allOf','anyOf','oneOf','if'].some(key=>key in tool.inputSchema),tool.name)
    if (qwen) {
      for (const [name,required] of Object.entries({memory_resume:[],memory_recall:['query'],memory_read:['ids']})) {
        const tool = expected.tools.find(t=>t.name===name)
        const description = listed.tools.find(t=>t.name===name).description
        assert.doesNotMatch(description,/task_id|run_id|handoff_id|window|surrounding events/)
        tool.description = description
        const properties = Object.fromEntries(required.map(key=>[key,tool.inputSchema.properties[key]]))
        tool.inputSchema = {type:'object',properties,required,additionalProperties:false}
      }
      if (!v1Only) {
        assert.doesNotMatch(qwenEpisodeTool.description,/task_id/)
        expected.tools.push(qwenEpisodeTool)
      }
      assert.deepEqual(listed,expected)
    } else {
      if (!v1Only) expected.tools.push(episodeTool)
      assert.deepEqual(listed,expected)
    }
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
  assert.equal(spawnSync('git',['init','-q',otherRoot]).status,0)
  const secondBinding = cli(['bind','--root',otherRoot])
  const parallel = await connect(secondBinding.binding_id,undefined,otherRoot)
  const pages = await Promise.all(['first','second','third'].map(query=>parallel.call('memory_recall',{query})))
  for (const page of pages) {
    assert.equal(page.coverage,'both_searched')
    assert.deepEqual(page.wiki,[])
    assert.deepEqual(page.evidence,[])
  }
  await parallel.close()
  for (const roots of [[],[root,otherRoot],[otherRoot]]) {
    const denied = await connect(binding_id,undefined,roots)
    await denied.call('memory_resume',{},'UNBOUND')
    await denied.close()
  }
  const extra = join(temp,'extra')
  mkdirSync(extra)
  for (const [name,pin,folders,expected] of [
    ['one bound',undefined,[extra,root]], ['pinned',binding_id,[root,extra]],
    ['duplicate',undefined,[root,root]], ['none',undefined,[extra,temp],'UNBOUND'],
    ['ambiguous',undefined,[root,otherRoot],'UNBOUND'],
    ['wrong pin',binding_id,[extra,otherRoot],'UNBOUND']
  ]) {
    await t.test('multi-root ' + name,async () => {
      const multi = await connect(undefined,pin,folders)
      await multi.call('memory_resume',{},expected)
      await multi.close()
    })
  }
  const gitClient = await connect(undefined,undefined,[otherRoot,extra])
  await gitClient.call('memory_resume',{})
  renameSync(join(otherRoot,'.git'),join(temp,'saved-git'))
  try {
    await gitClient.call('memory_resume',{},'UNBOUND')
    failure('binding_invalid')
  } finally {
    renameSync(join(temp,'saved-git'),join(otherRoot,'.git'))
    await gitClient.close()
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
  // Topics propagate to cited evidence. Search for a word only in the wiki body.
  const linked = await call('memory_recall',{query:'수정'})
  assert.equal(linked.evidence.length,0)
  assert.deepEqual(linked.wiki[0].linked_checks.map(c=>[c.id,c.observed]),[[e1,'failed'],[e2,'passed']])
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

test('real stdio: default 4-host memory_episode_v1 resolves tasks from recall/resume without user task_id, refuses ambiguity, and preserves v1-only mode', async t => {
  const temp = mkdtempSync(resolve('p1-ep-'))
  const root = join(temp,'repo-a')
  const otherRoot = join(temp,'repo-b')
  mkdirSync(root)
  mkdirSync(otherRoot)
  const home = join(temp,'home')
  const env = {...process.env,MOONSHOT_MEMORY_HOME:home}
  delete env.MOONSHOT_MEMORY_BINDING
  const clients = new Set()
  t.after(async () => {
    for (const client of clients) await client.close()
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  function cli(cwd, args, status=0, input) {
    const r = spawnSync(process.execPath,[entry,...args],{cwd,env,input,encoding:'utf8',timeout:10000})
    assert.equal(r.status,status,r.stdout + r.stderr)
    return JSON.parse(r.stdout)
  }
  const primary = cli(root,['bind','--root','.'])
  const foreign = cli(otherRoot,['bind','--root','.'])

  const makeCheck = (cwd, taskId, topic, label, code) =>
    cli(cwd,['check','--topic',topic,'--label',label,'--task',taskId,'--',process.execPath,'-e','process.exit('+code+')'],code).evidence_id

  const e1Fail = makeCheck(root,'task-alpha','실패분석','초기 실패 검사',1)
  const e1Pass = makeCheck(root,'task-alpha','실패분석','재검사 통과',0)
  const e2Fail = makeCheck(root,'task-beta','실패분석','두번째 작업 실패',1)
  const e2Pass = makeCheck(root,'task-beta','실패분석','두번째 작업 통과',0)
  const failed = makeCheck(root,'history','이력시험','배포 검사',1)
  const passed = makeCheck(root,'history','이력시험','배포 검사',0)
  const eForeign = makeCheck(otherRoot,'task-foreign','실패분석','타 프로젝트 검사',0)

  // Import local sessions for task-alpha and task-beta with private L0 phrases and derive episodes.
  const logA = join(temp,'codex-a.jsonl')
  const logB = join(temp,'codex-b.jsonl')
  const ts = '2026-12-13T10:00:00.000Z'
  const mkLog = (sid, phrase) => [
    {timestamp:ts,type:'session_meta',payload:{id:sid,cwd:root,runtime_workspace_roots:[root]}},
    {timestamp:ts,type:'event_msg',payload:{type:'task_started'}},
    {timestamp:ts,type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'u-'+sid,content:[{type:'text',text:phrase}]}}},
    {timestamp:ts,type:'event_msg',payload:{type:'task_complete'}}
  ].map(r=>JSON.stringify(r)).join('\n') + '\n'
  writeFileSync(logA,mkLog('sid-a','L0_SECRET_PHRASE_ALPHA'))
  writeFileSync(logB,mkLog('sid-b','L0_SECRET_PHRASE_BETA'))

  const syncApply = (log, taskId, evIds) => {
    const base = ['session','sync','--host','codex','--source',log,'--boundary','switch','--task',taskId,'--from','0','--ids',evIds.join(',')]
    const preview = cli(root,[...base,'--dry-run'])
    return cli(root,[...base,'--apply',preview.digest])
  }
  const synA = syncApply(logA,'task-alpha',[e1Fail,e1Pass])
  const synB = syncApply(logB,'task-beta',[e2Fail,e2Pass])

  // Create wiki (D1 superseded by D2), unapproved note, open handoff on task-alpha, closed handoff on task-beta.
  const p1 = cli(root,['propose'],0,JSON.stringify({
    request_id:'p1',task_id:'task-alpha',kind:'lesson',basis:'observed',
    claim:'초기 실패 원인 기록 v1',evidence_ids:[e1Fail,e1Pass],topics:['실패분석']
  })).proposal_id
  const d1 = cli(root,['approve',p1,'--digest',cli(root,['review',p1]).digest]).wiki_id
  const p2 = cli(root,['propose'],0,JSON.stringify({
    request_id:'p2',task_id:'task-alpha',kind:'correction',target_id:d1,basis:'observed',
    claim:'실패 원인 수정 및 재검사 통과 v2',evidence_ids:[e1Fail,e1Pass],topics:['실패분석']
  })).proposal_id
  const d2 = cli(root,['approve',p2,'--digest',cli(root,['review',p2]).digest]).wiki_id
  const pPending = cli(root,['propose'],0,JSON.stringify({
    request_id:'p-pending',task_id:'task-alpha',kind:'decision',basis:'user_statement',
    claim:'미승인 후보 결정',evidence_ids:[e1Pass]
  })).proposal_id
  const hAlpha = cli(root,['handoff'],0,JSON.stringify({
    request_id:'h-alpha',task_id:'task-alpha',progress:'알파 진행 중',
    next_action:'알파 다음 단계 확인',evidence_ids:[e1Fail,e1Pass]
  })).handoff_id
  const hBeta = cli(root,['handoff'],0,JSON.stringify({
    request_id:'h-beta',task_id:'task-beta',progress:'베타 완료',
    next_action:'베타 종료됨',evidence_ids:[e2Fail,e2Pass]
  })).handoff_id
  const closureBeta = cli(root,['close','--task','task-beta','--head',hBeta]).closure_id

  async function openClient(serverArgs) {
    const client = new Client({name:'test-ep',version:'1'})
    const transport = new StdioClientTransport({
      command:process.execPath,args:[entry,'serve',...serverArgs],cwd:root,
      env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:primary.binding_id,MOONSHOT_MEMORY_TRACE:'file'},
      stderr:'ignore'
    })
    clients.add(client)
    await client.connect(transport)
    const call = async (name, args, expectedError) => {
      const result = await client.callTool({name,arguments:args})
      const body = JSON.parse(result.content[0].text)
      if (expectedError) {
        assert.equal(result.isError,true,JSON.stringify(body))
        assert.equal(body.code,expectedError)
        return body
      }
      assert.ok(!result.isError,JSON.stringify(body))
      assert.deepEqual(body,result.structuredContent)
      const valid = outputs.get(name)
      assert.ok(valid(body),JSON.stringify(valid.errors))
      return body
    }
    return {client,call,close:async()=>{await client.close();clients.delete(client)}}
  }

  // Test default serve (Codex/Claude/agy), backward-compatible --episodes-v1, and default serve --qwen.
  for (const [label, serverArgs, isQwen] of [
    ['default',[],false],
    ['compat-episodes-v1',['--episodes-v1'],false],
    ['qwen-default',['--qwen'],true],
    ['qwen-compat-episodes-v1',['--qwen','--episodes-v1'],true]
  ]) {
    const c = await openClient(serverArgs)
    const listed = await c.client.listTools()
    assert.equal(listed.tools.length,6,label)
    const epTool = listed.tools.find(x=>x.name==='memory_episode_v1')
    assert.ok(epTool,label)
    if (isQwen) {
      assert.deepEqual(Object.keys(epTool.inputSchema.properties),['record_ids'],label)
      assert.deepEqual(epTool.inputSchema.required,['record_ids'],label)
      assert.doesNotMatch(epTool.description,/task_id/,label)
    } else {
      assert.deepEqual(Object.keys(epTool.inputSchema.properties).sort(),['record_ids','task_id'],label)
    }

    const history = await c.call('memory_recall',{query:'이력시험 failed'})
    const initial = history.evidence.find(x=>x.id===failed)
    assert.equal(initial.observed,'failed',label)
    assert.equal(initial.later_same_label.id,passed,label)
    assert.equal(initial.later_same_label.observed,'passed',label)

    // 1. Failure workflow without user-supplied task_id: recall -> read -> memory_episode_v1({record_ids}).
    const recalled = await c.call('memory_recall',{query:'실패분석'})
    assert.deepEqual(recalled.wiki.map(w=>w.id),[d2],label)
    const epByChecks = await c.call('memory_episode_v1',{record_ids:[e1Fail,e1Pass]})
    assert.equal(epByChecks.schema_version,1,label)
    assert.equal(epByChecks.task_id,'task-alpha',label)
    assert.equal(epByChecks.result,'passed',label)
    assert.deepEqual(epByChecks.checks,[{id:e1Fail,observed:'failed'},{id:e1Pass,observed:'passed'}],label)
    assert.equal(epByChecks.source_ids.length,1,label)
    assert.ok(!JSON.stringify(epByChecks).includes('L0_SECRET_PHRASE_ALPHA'),label)
    assert.ok(!JSON.stringify(epByChecks).includes(synA.session_key),label)

    // Same task resolved via approved current wiki or open handoff from memory_resume.
    const epByWiki = await c.call('memory_episode_v1',{record_ids:[d2]})
    assert.deepEqual(epByWiki,epByChecks,label)
    const resumed = await c.call('memory_resume',{})
    assert.equal(resumed.status,'ready',label)
    assert.deepEqual(resumed.handoffs.map(h=>h.id),[hAlpha],label)
    const epByOpenHandoff = await c.call('memory_episode_v1',{record_ids:[hAlpha]})
    assert.deepEqual(epByOpenHandoff,epByChecks,label)

    // 2. Closed task episode lookup via its recallable evidence works WITHOUT reopening task-beta!
    const epBeta = await c.call('memory_episode_v1',{record_ids:[e2Fail,e2Pass]})
    assert.equal(epBeta.task_id,'task-beta',label)
    assert.ok(!JSON.stringify(epBeta).includes('L0_SECRET_PHRASE_BETA'),label)
    assert.deepEqual((await c.call('memory_resume',{})).task_ids,['task-alpha'],label)

    // 3. Ambiguous multi-task record_ids strictly refused with CONFLICT.
    await c.call('memory_episode_v1',{record_ids:[e1Fail,e2Fail]},'CONFLICT')
    await c.call('memory_episode_v1',{record_ids:[d2,e2Pass]},'CONFLICT')

    // 4. Forbidden IDs strictly excluded (unapproved note, superseded wiki, closed handoff, closure, foreign ID, L0 keys).
    for (const badId of [pPending,d1,hBeta,closureBeta,eForeign,synA.session_key,epByChecks.source_ids[0],'absent-id']) {
      await c.call('memory_episode_v1',{record_ids:[badId]},'INVALID_REFERENCE')
    }

    // 5. Input schema strictness.
    await c.call('memory_episode_v1',{},'INVALID_INPUT')
    await c.call('memory_episode_v1',{record_ids:[]},'INVALID_INPUT')
    await c.call('memory_episode_v1',{record_ids:[e1Fail,e1Fail]},'INVALID_INPUT')
    await c.call('memory_episode_v1',{task_id:'task-alpha',record_ids:[e1Fail]},'INVALID_INPUT')
    if (isQwen) {
      await c.call('memory_episode_v1',{task_id:'task-alpha'},'INVALID_INPUT')
    } else {
      assert.deepEqual(await c.call('memory_episode_v1',{task_id:'task-alpha'}),epByChecks,label)
      assert.deepEqual(await c.call('memory_episode_v1',{task_id:'task-beta'}),epBeta,label)
    }
    await c.close()
  }

  // Close task-alpha too and confirm memory_resume reports none even after episode lookup.
  cli(root,['close','--task','task-alpha','--head',hAlpha])
  const afterClose = await openClient([])
  assert.equal((await afterClose.call('memory_resume',{})).status,'none')
  assert.equal((await afterClose.call('memory_episode_v1',{record_ids:[e1Pass]})).task_id,'task-alpha')
  await afterClose.call('memory_episode_v1',{record_ids:[hAlpha]},'INVALID_REFERENCE')
  assert.equal((await afterClose.call('memory_resume',{})).status,'none')
  await afterClose.close()

  // Legacy 5-tool client mode (--v1-only and --qwen --v1-only) and invalid flag rejection.
  for (const [args,isQwen] of [[['--v1-only'],false],[['--qwen','--v1-only'],true]]) {
    const legacy = await openClient(args)
    const listed = await legacy.client.listTools()
    assert.equal(listed.tools.length,5)
    assert.ok(!listed.tools.some(x=>x.name==='memory_episode_v1'))
    if (isQwen) {
      assert.deepEqual(Object.keys(listed.tools.find(x=>x.name==='memory_recall').inputSchema.properties),['query'])
    }
    const original = await legacy.call('memory_recall',{query:'이력시험 failed'})
    assert.equal(original.evidence.find(x=>x.id===failed).later_same_label,undefined)
    await legacy.call('memory_episode_v1',{record_ids:[e1Pass]},'INVALID_INPUT')
    await legacy.close()
  }
  for (const badArgs of [['--episodes-v1','--v1-only'],['--v1-only','--qwen'],['--unknown-flag']]) {
    const bad = await openClient(badArgs)
    await bad.call('memory_resume',{},'UNBOUND')
    await bad.close()
  }
})
