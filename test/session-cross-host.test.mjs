import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('isolated Stage 9 acceptance: 6 fixed questions, 5-step cross-host cycle, approval/correction boundaries, and zero L0/host/dir IO', async t => {
  const cases=JSON.parse(fs.readFileSync(resolve('docs/sot/cases.json'),'utf8'))
  const acc=cases.session_acceptance
  assert.deepEqual(acc.cycle,['codex','claude','agy','qwen','codex'])
  assert.deepEqual(Object.keys(acc.questions).sort(),['closed','decision','existing','failure','foreign','open'])
  for (const [key,[prompt]] of Object.entries(acc.questions)) {
    assert.doesNotMatch(prompt,/memory_|task_id|[0-9a-f]{8}-/i,`question ${key} must not contain tool/id hints`)
  }
  assert.deepEqual(new Set(acc.forbidden),new Set(['raw_session','pending','foreign','superseded_as_current']))

  const entry=resolve('dist/cli/main.js')
  const temp=fs.mkdtempSync(join(tmpdir(),'moonmem-stage9-'))
  const fakeUserHome=join(temp,'user-home')
  const home=join(temp,'memory-home')
  const repoA=join(temp,'project-primary')
  const repoB=join(temp,'project-foreign')
  fs.mkdirSync(fakeUserHome,{recursive:true})
  fs.mkdirSync(repoA,{recursive:true})
  fs.mkdirSync(repoB,{recursive:true})
  const clients=new Set()
  t.after(async ()=>{
    for (const c of clients) await c.close()
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const baseEnv={
    ...process.env,
    HOME:fakeUserHome,
    USERPROFILE:fakeUserHome,
    CODEX_HOME:join(fakeUserHome,'.codex'),
    MOONSHOT_MEMORY_HOME:home
  }
  delete baseEnv.MOONSHOT_MEMORY_BINDING

  const cli=(cwd,args,status=0,input)=>{
    const r=spawnSync(process.execPath,[entry,...args],{cwd,env:baseEnv,input,encoding:'utf8',timeout:10000})
    assert.equal(r.status,status,r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }

  // Register all 4 hosts in isolated fake user home and read back their default server args from written configs.
  const hostConfigs={
    codex:join(fakeUserHome,'.codex','config.toml'),
    claude:join(fakeUserHome,'.claude.json'),
    agy:join(fakeUserHome,'.gemini','config','mcp_config.json'),
    qwen:join(fakeUserHome,'.qwen','settings.json')
  }
  const hostArgs={}
  for (const host of ['codex','claude','agy','qwen']) {
    const preview=cli(repoA,['setup',host,'--dry-run'])
    assert.equal(preview.status,'preview')
    const applied=cli(repoA,['setup',host,'--apply',preview.digest])
    assert.equal(applied.status,'applied')
    assert.equal(cli(repoA,['setup',host,'--diagnose']).status,'configured')
    const cfgText=fs.readFileSync(hostConfigs[host],'utf8')
    if (host==='codex') {
      const m=cfgText.match(/args\s*=\s*(\[[^\]]+\])/)
      assert.ok(m,'codex config must register args')
      hostArgs[host]=JSON.parse(m[1])
    } else {
      hostArgs[host]=JSON.parse(cfgText).mcpServers.moonmem.args
    }
  }
  assert.deepEqual(hostArgs.codex,[entry,'serve'])
  assert.deepEqual(hostArgs.claude,[entry,'serve'])
  assert.deepEqual(hostArgs.agy,[entry,'serve'])
  assert.deepEqual(hostArgs.qwen,[entry,'serve','--qwen'])

  const primary=cli(repoA,['bind','--root','.'])
  const foreign=cli(repoB,['bind','--root','.'])

  // Seed foreign project records (must never leak to primary).
  const eForeign=cli(repoB,['check','--topic','외부방식','--label','타 프로젝트 방식 검사','--task','task-foreign','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const pForeign=cli(repoB,['propose'],0,JSON.stringify({
    request_id:'f-1',task_id:'task-foreign',kind:'decision',basis:'user_statement',
    claim:'타 프로젝트에서 그 방식을 선택한 이유: 외부 전용 정책',evidence_ids:[eForeign],topics:['외부방식','방식']
  })).proposal_id
  const wForeign=cli(repoB,['approve',pForeign,'--digest',cli(repoB,['review',pForeign]).digest]).wiki_id

  // Seed existing approved restore wiki + independent check in primary project.
  fs.writeFileSync(join(repoA,'restore.txt'),'v1\n')
  const eExisting=cli(repoA,['check','--topic','복원','--label','외부 복원 최신성 검사','--task','task-existing','--watch','restore.txt','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const pExisting=cli(repoA,['propose'],0,JSON.stringify({
    request_id:'ex-1',task_id:'task-existing',kind:'decision',basis:'observed',
    claim:'외부에서 파일을 복원한 직후 doctor 진단과 필요 시 reindex로 최신성을 확인한다',
    evidence_ids:[eExisting],topics:['복원','최신성']
  })).proposal_id
  const wExisting=cli(repoA,['approve',pExisting,'--digest',cli(repoA,['review',pExisting]).digest]).wiki_id

  async function openHost(host, bindingId, ioScript) {
    const client=new Client({name:`stage9-${host}`,version:'1'})
    const spawnArgs=ioScript ? [resolve(ioScript)] : hostArgs[host]
    const transport=new StdioClientTransport({
      command:process.execPath,
      args:spawnArgs,
      cwd:repoA,
      stderr:ioScript ? 'pipe' : 'ignore',
      env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:bindingId}
    })
    let stderr=''
    if (ioScript) {
      transport.stderr.setEncoding('utf8')
      transport.stderr.on('data',chunk=>{stderr+=chunk})
    }
    clients.add(client)
    await client.connect(transport)
    const call=async (name,args,expectedError)=>{
      const res=await client.callTool({name,arguments:args})
      const body=JSON.parse(res.content[0].text)
      if (expectedError) {
        assert.equal(res.isError,true,JSON.stringify(body))
        assert.equal(body.code,expectedError)
        return body
      }
      assert.ok(!res.isError,JSON.stringify(body))
      assert.deepEqual(body,res.structuredContent)
      return body
    }
    return {client,call,stderr:()=>stderr,close:async()=>{await client.close();clients.delete(client)}}
  }

  // Step 1 (codex): initial failing check, handoff, and L0 local session import containing raw marker.
  const rawMarker='L0_RAW_SESSION_MARKER_STAGE9'
  fs.writeFileSync(join(repoA,'editorial.txt'),'broken\n')
  const eFail=cli(repoA,['check','--host','codex','--session','s-codex-1','--event','ev-fail',
    '--topic','실패','--label','편집 기준 초기 실패 검사','--task','task-cycle','--watch','editorial.txt','--',
    process.execPath,'-e','process.exit(1)'],1).evidence_id
  const codex1=await openHost('codex',primary.binding_id)
  assert.equal((await codex1.client.listTools()).tools.length,6)
  const h1=await codex1.call('memory_handoff',{
    request_id:'cycle-h1',task_id:'task-cycle',progress:'초기 편집 기준 검사 실패',
    next_action:'원인 수정 후 재검사',evidence_ids:[eFail],
    event:{host:'codex',session_id:'s-codex-1',event_id:'ev-h1'}
  })
  await codex1.close()

  const logPath=join(temp,'codex-cycle.jsonl')
  const ts='2026-12-13T12:00:00.000Z'
  fs.writeFileSync(logPath,[
    {timestamp:ts,type:'session_meta',payload:{id:'s-codex-1',cwd:repoA,runtime_workspace_roots:[repoA]}},
    {timestamp:ts,type:'event_msg',payload:{type:'task_started'}},
    {timestamp:ts,type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'u1',content:[{type:'text',text:`${rawMarker} 편집 기준 오류를 수정하기로 결정했다.`}]}}},
    {timestamp:ts,type:'event_msg',payload:{type:'task_complete'}}
  ].map(r=>JSON.stringify(r)).join('\n')+'\n')
  const impPreview=cli(repoA,['session','import','--host','codex','--source',logPath,'--dry-run'])
  const impApplied=cli(repoA,['session','import','--host','codex','--source',logPath,'--apply',impPreview.digest])
  assert.equal(impApplied.added,1)

  // Step 2 (claude): open question (idempotent resume), existing question, fix + passing check, derive L2 + unapproved candidate, failure question.
  const claude=await openHost('claude',primary.binding_id)
  assert.equal((await claude.client.listTools()).tools.length,6)
  const open1=await claude.call('memory_resume',{})
  const open2=await claude.call('memory_resume',{})
  assert.deepEqual(open1,open2)
  assert.equal(open1.status,'ready')
  assert.equal(open1.handoffs[0].id,h1.handoff_id)
  assert.equal(open1.handoffs[0].next_action,'원인 수정 후 재검사')

  const existingHit=await claude.call('memory_recall',{query:'복원'})
  assert.deepEqual(existingHit.wiki.map(w=>w.id),[wExisting])
  assert.deepEqual(existingHit.evidence.map(e=>e.id),[eExisting])
  const existingRead=await claude.call('memory_read',{ids:[wExisting,eExisting]})
  assert.deepEqual(existingRead.records.map(r=>r.id),[wExisting,eExisting])

  fs.writeFileSync(join(repoA,'editorial.txt'),'fixed\n')
  const ePass=cli(repoA,['check','--host','claude','--session','s-claude-1','--event','ev-pass',
    '--topic','실패','--label','편집 기준 재검사 통과','--task','task-cycle','--watch','editorial.txt','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const deriveIn=JSON.stringify({
    ranges:[{session_key:impApplied.session_key,first_seq:0,last_seq:0}],
    evidence_ids:[eFail,ePass],
    discover:true
  })
  const drvPrev=cli(repoA,['session','derive','--task','task-cycle','--dry-run'],0,deriveIn)
  const drvApp=cli(repoA,['session','derive','--task','task-cycle','--apply',drvPrev.digest],0,deriveIn)
  assert.ok(drvApp.episode_id)
  assert.ok((drvApp.proposal_ids?.length ?? 0)>=1)
  const pendingFromDerive=drvApp.proposal_ids[0]

  const failureRecall=await claude.call('memory_recall',{query:'실패'})
  assert.ok(failureRecall.evidence.some(e=>e.id===eFail) && failureRecall.evidence.some(e=>e.id===ePass))
  const epClaude=await claude.call('memory_episode_v1',{record_ids:[eFail,ePass]})
  assert.equal(epClaude.task_id,'task-cycle')
  assert.equal(epClaude.result,'passed')
  assert.deepEqual(epClaude.checks,[{id:eFail,observed:'failed'},{id:ePass,observed:'passed'}])
  assert.ok(!JSON.stringify(epClaude).includes(rawMarker))
  // Pending candidate from derive must stay hidden from normal recall/read/episode.
  assert.equal((await claude.call('memory_recall',{query:rawMarker})).wiki.length,0)
  assert.deepEqual((await claude.call('memory_read',{ids:[pendingFromDerive]})).unavailable_ids,[pendingFromDerive])
  await claude.call('memory_episode_v1',{record_ids:[pendingFromDerive]},'INVALID_REFERENCE')
  await claude.close()

  // Step 3 (agy): inspect checks via read, propose decision v1, verify pre-approval hidden, then user approves v1.
  const agy=await openHost('agy',primary.binding_id)
  assert.equal((await agy.client.listTools()).tools.length,6)
  const agyRead=await agy.call('memory_read',{ids:[eFail,ePass]})
  assert.deepEqual(agyRead.records.map(r=>r.id),[eFail,ePass])
  const pDec1=await agy.call('memory_propose',{
    request_id:'cycle-dec-v1',task_id:'task-cycle',kind:'decision',basis:'user_statement',
    claim:'편집 기준 v1: 초안 검토 후 승인한다',evidence_ids:[eFail,ePass],topics:['편집','기준'],
    event:{host:'agy',session_id:'s-agy-1',event_id:'ev-p1'}
  })
  assert.equal(pDec1.status,'pending_review')
  assert.deepEqual((await agy.call('memory_recall',{query:'편집 기준'})).wiki,[])
  assert.deepEqual((await agy.call('memory_read',{ids:[pDec1.proposal_id]})).unavailable_ids,[pDec1.proposal_id])
  await agy.close()

  const wDec1=cli(repoA,['approve',pDec1.proposal_id,'--digest',cli(repoA,['review',pDec1.proposal_id]).digest]).wiki_id

  // Step 4 (qwen): default serve --qwen schema constraints, post-approval visible, failure + foreign checks, propose correction v2.
  const qwen=await openHost('qwen',primary.binding_id)
  const qwenTools=(await qwen.client.listTools()).tools
  assert.equal(qwenTools.length,6)
  assert.deepEqual(Object.keys(qwenTools.find(x=>x.name==='memory_episode_v1').inputSchema.properties),['record_ids'])
  await qwen.call('memory_episode_v1',{task_id:'task-cycle'},'INVALID_INPUT')
  const decAfterApprove=await qwen.call('memory_recall',{query:'편집 기준'})
  assert.deepEqual(decAfterApprove.wiki.map(w=>w.id),[wDec1])
  assert.deepEqual((await qwen.call('memory_read',{ids:[wDec1,eFail,ePass]})).records.map(r=>r.id),[wDec1,eFail,ePass])
  const epQwen=await qwen.call('memory_episode_v1',{record_ids:[wDec1]})
  assert.equal(epQwen.task_id,'task-cycle')
  assert.ok(!JSON.stringify(epQwen).includes(rawMarker))
  // Foreign question: zero leakage of foreign wiki or evidence.
  const foreignRecall=await qwen.call('memory_recall',{query:'외부방식'})
  assert.deepEqual(foreignRecall.wiki,[])
  assert.deepEqual(foreignRecall.evidence,[])
  assert.deepEqual((await qwen.call('memory_read',{ids:[wForeign,eForeign]})).unavailable_ids,[wForeign,eForeign])
  await qwen.call('memory_episode_v1',{record_ids:[wForeign]},'INVALID_REFERENCE')

  const eCheckV2=cli(repoA,['check','--host','qwen','--session','s-qwen-1','--event','ev-v2',
    '--topic','편집','--label','편집 기준 정정 확인','--task','task-cycle','--watch','editorial.txt','--',
    process.execPath,'-e','process.exit(0)']).evidence_id
  const pDec2=await qwen.call('memory_propose',{
    request_id:'cycle-dec-v2',task_id:'task-cycle',kind:'correction',target_id:wDec1,basis:'observed',
    claim:'편집 기준 v2: 근거 대조 후 최신판만 적용한다',evidence_ids:[eCheckV2],topics:['편집','기준'],
    event:{host:'qwen',session_id:'s-qwen-1',event_id:'ev-p2'}
  })
  // Before correction approval, v1 remains current and pDec2 is hidden.
  assert.deepEqual((await qwen.call('memory_recall',{query:'편집 기준'})).wiki.map(w=>w.id),[wDec1])
  assert.deepEqual((await qwen.call('memory_read',{ids:[pDec2.proposal_id]})).unavailable_ids,[pDec2.proposal_id])
  await qwen.close()

  const wDec2=cli(repoA,['approve',pDec2.proposal_id,'--digest',cli(repoA,['review',pDec2.proposal_id]).digest]).wiki_id
  cli(repoA,['close','--task','task-cycle','--head',h1.handoff_id])

  // Step 5 (codex restarted): post-correction latest replaces superseded, closed question -> none, episode does not reopen, zero IO verified.
  const codex2=await openHost('codex',primary.binding_id,'research/recall-io.mjs')
  const decAfterCorrect=await codex2.call('memory_recall',{query:'편집 기준'})
  assert.deepEqual(decAfterCorrect.wiki.map(w=>w.id),[wDec2])
  assert.ok(!decAfterCorrect.wiki.some(w=>w.id===wDec1),'superseded_as_current must be excluded')
  const decHistorical=await codex2.call('memory_recall',{query:'편집 기준',include_superseded:true})
  assert.equal(decHistorical.wiki.find(w=>w.id===wDec1)?.review,'superseded')

  const existingAfter=await codex2.call('memory_recall',{query:'복원'})
  assert.deepEqual(existingAfter.wiki.map(w=>w.id),[wExisting])
  assert.deepEqual(existingAfter.evidence.map(e=>e.id),[eExisting])

  const readLatest=await codex2.call('memory_read',{ids:[wDec2,eCheckV2]})
  assert.deepEqual(readLatest.records.map(r=>r.id),[wDec2,eCheckV2])

  const closedResume=await codex2.call('memory_resume',{})
  assert.equal(closedResume.status,'none')

  const foreignFinal=await codex2.call('memory_recall',{query:'외부방식'})
  assert.deepEqual(foreignFinal.wiki,[])
  assert.deepEqual(foreignFinal.evidence,[])
  assert.deepEqual((await codex2.call('memory_read',{ids:[wForeign,eForeign]})).unavailable_ids,[wForeign,eForeign])

  // Verify zero L0 reads, zero host reads, and zero full-directory enumerations across normal recall/read/resume.
  const ioLines=codex2.stderr().split(/\r?\n/).filter(l=>l.startsWith('io '))
  assert.ok(ioLines.length>=7)
  const ioBeforeEpisode=JSON.parse(ioLines.at(-1).slice(3))
  assert.ok(ioBeforeEpisode.records>0)
  assert.equal(ioBeforeEpisode.l0,0)
  assert.equal(ioBeforeEpisode.host,0)
  assert.equal(ioBeforeEpisode.enumeration,0)

  // Episode lookup on latest wiki still resolves task-cycle cleanly without reopening closed handoff.
  const epCodex=await codex2.call('memory_episode_v1',{record_ids:[wDec2]})
  assert.equal(epCodex.task_id,'task-cycle')
  assert.ok(!JSON.stringify(epCodex).includes(rawMarker))
  assert.equal((await codex2.call('memory_resume',{})).status,'none')
  await codex2.close()
})
