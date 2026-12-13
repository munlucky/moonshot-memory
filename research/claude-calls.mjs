// A loopback Messages fixture supplies deterministic tool_use blocks only.
// The installed CLI owns MCP discovery, invocation, and result forwarding.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connect, passBinding, syntheticDecision } from './codex-probe.mjs'

function stream(res,model,step,id) {
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  function emit(type,fields) {
    res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n')
  }
  const usage = {input_tokens:1,output_tokens:1}
  emit('message_start',{message:{id:'msg_'+id,type:'message',role:'assistant',model,content:[],
    stop_reason:null,stop_sequence:null,usage}})
  emit('content_block_start',{index:0,content_block:step ?
    {type:'tool_use',id,name:step.name,input:{}} : {type:'text',text:''}})
  emit('content_block_delta',{index:0,delta:step ?
    {type:'input_json_delta',partial_json:JSON.stringify(step.input)} : {type:'text_delta',text:'done'}})
  emit('content_block_stop',{index:0})
  emit('message_delta',{delta:{stop_reason:step?'tool_use':'end_turn',stop_sequence:null},usage})
  emit('message_stop',{})
  res.end()
}

export async function session(entry,env,cwd,steps,directExe) {
  const key = randomUUID()
  const results = []
  let failure
  let previous
  const server = createServer(async (req,res)=>{
    try {
      if (req.headers['x-api-key']!==key) return res.writeHead(403).end()
      if (req.url.split('?')[0]!=='/v1/messages') return res.writeHead(404).end()
      const parts = []
      for await (const part of req) parts.push(part)
      const {messages,tools,model} = JSON.parse(Buffer.concat(parts))
      const names = tools?.map(t=>t.name).filter(s=>s.startsWith('mcp__moonmem__')) ?? []
      if (!names.length) return stream(res,model,null,randomUUID())
      if (!previous) console.log('Messages fixture inventory',names)
      if (previous) {
        const response = messages.flatMap(m=>m.content).find(b=>b.type==='tool_result' && b.tool_use_id===previous)
        assert.ok(response,'missing tool result')
        const raw = typeof response.content==='string' ? response.content : response.content[0].text
        if (directExe && !steps[results.length].verify) {
          assert.ok(response.is_error && /\bUNBOUND\b/.test(raw),'expected UNBOUND')
        } else {
          assert.ok(!response.is_error,'tool failed at '+results.length)
          steps[results.length].verify(JSON.parse(raw))
        }
        console.log('verified',steps[results.length].name)
        results.push(previous)
      }
      const next = steps[results.length]
      if (next) assert.ok(names.includes(next.name),'missing '+next.name)
      previous='toolu_'+randomUUID()
      stream(res,model,next,previous)
    } catch (error) {
      failure ??= error
      res.writeHead(400).end()
    }
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  try {
    const prefix = directExe ? [] : [entry,'launch','claude','--']
    const child = spawn(directExe ?? process.execPath,[...prefix,'--print','--verbose',
      '--strict-mcp-config','--mcp-config',JSON.stringify({mcpServers:{
        moonmem:{command:process.execPath,args:[entry,'serve']}
      }}),
      '--no-session-persistence','--output-format','stream-json','--tools','',
      '--allowedTools',...new Set(steps.map(s=>s.name)),'--system-prompt','Local fixture',
      '--','Run the local synthetic memory test.'],{cwd,windowsHide:true,stdio:['ignore','pipe','ignore'],
      env:{...env,ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port,ANTHROPIC_API_KEY:key,
        ENABLE_TOOL_SEARCH:'false',ANTHROPIC_MAX_RETRIES:'0',API_TIMEOUT_MS:'15000'}})
    const closed = once(child,'close')
    let succeeded = false
    for await (const line of createInterface({input:child.stdout})) {
      const msg = JSON.parse(line)
      if (msg.type==='result') succeeded = msg.subtype==='success' && !msg.is_error
    }
    const [code] = await closed
    if (failure) throw failure
    assert.equal(code,0)
    assert.ok(succeeded,'Claude session failed')
    assert.equal(results.length,steps.length)
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

async function codexCheckout(entry,env,cwd,run) {
  const source = join(cwd,'..','Codex 작업')
  const git = (...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid',...args],{cwd,env:{...env,GIT_CONFIG_NOSYSTEM:'1',
      GIT_CONFIG_GLOBAL:join(env.HOME,'empty.gitconfig')},stdio:'pipe',windowsHide:true})
  git('init','-q')
  git('add','cache.cjs')
  git('commit','-qm','fixture')
  git('clone','-q','--no-local','.',source)
  const {project_id} = JSON.parse(run(['doctor']).stdout)
  assert.equal(run(['bind','--root',source,'--project',project_id]).status,0)
  mkdirSync(env.CODEX_HOME)
  assert.equal(run(['launch','codex','--','mcp','add','moonmem','--',process.execPath,entry,'serve'],source).status,0)
  passBinding(env)
  return source
}

export async function claudeCalls(entry,env,cwd,run,exe,cross) {
  const file = join(cwd,'cache.cjs')
  writeFileSync(file,'const expired = (now,ttl)=>now>ttl; process.exit(expired(10,10)?0:1)\n')
  const source = cross ? await codexCheckout(entry,env,cwd,run) : cwd
  const checkArgs = ['check','--task','T1','--label','캐시 검사','--watch','cache.cjs','--',process.execPath,'cache.cjs']
  const check = run(checkArgs,source)
  assert.equal(check.status,1)
  const {evidence_id:id} = JSON.parse(check.stdout)
  const task = {task_id:'T1',evidence_ids:[id]}
  const step = (tool,input,verify)=>({name:'mcp__moonmem__memory_'+tool,input,verify})
  if (cross) {
    task.previous_id = await connect(entry,env,source,async call=>{
      const result = await call('memory_handoff',{...task,request_id:'codex',progress:'경계값 실패',next_action:'만료 조건 수정'})
      return result.handoff_id
    })
    let first
    const inherit = step('resume',{},body=>{
      assert.equal(body.handoffs[0].id,task.previous_id)
      assert.equal(body.checks[0].id,id)
      assert.equal(body.checks[0].observed,'failed')
      assert.equal(body.checks[0].comparison,'matched')
      first ??= body
      assert.deepEqual(body,first)
    })
    await session(entry,env,cwd,[inherit,inherit])
    console.log('Codex to Claude: identical resume responses')
  }
  let handoff,proposal
  const resume = comparison=>step('resume',{},body=>{
    assert.equal(body.handoffs[0].id,handoff)
    assert.equal(body.checks[0].observed,'failed')
    assert.equal(body.checks[0].comparison,comparison)
  })
  await session(entry,env,cwd,[
    step('handoff',{...task,request_id:'a',progress:'캐시 실패',next_action:'수정'},body=>{
      assert.equal(body.status,'saved')
      handoff=body.handoff_id
    }),
    resume('matched'),
    step('recall',{query:'캐시'},body=>assert.equal(body.evidence[0].id,id)),
    step('read',{ids:[id]},body=>assert.equal(body.records[0].id,id)),
    step('propose',{task_id:'T1',evidence_ids:[id],request_id:'b',kind:'lesson',basis:'observed',claim:'캐시 경계'},body=>{
      assert.equal(body.status,'pending_review')
      proposal=body.proposal_id
    })
  ])
  writeFileSync(file,'const expired = (now,ttl)=>now>=ttl; process.exit(expired(10,10)?0:1)\n')
  const success = run(checkArgs)
  assert.equal(success.status,0)
  const passed = JSON.parse(success.stdout).evidence_id
  assert.notEqual(passed,id)
  const ids = [id,handoff,proposal]
  if (cross) {
    const verify=expected=>{
      const steps=[step('recall',{query:'임시보관'},body=>
        assert.deepEqual(body.wiki.map(w=>w.id),expected?[expected]:[]))]
      if(expected)steps.push(step('read',{ids:[expected,id]},body=>
        assert.deepEqual(body.records.map(r=>r.id),[expected,id])))
      return session(entry,env,cwd,steps)
    }
    const decisions=await syntheticDecision(source,run,id,verify)
    console.log('Claude synthetic approval and correction PASS')
    await connect(entry,env,source,async call=>{
      const out=await call('memory_recall',{query:'임시보관'})
      assert.deepEqual(out.wiki.map(w=>w.id),decisions.slice(-1))
    })
  }
  await session(entry,env,cwd,[
    resume('changed'),
    step('read',{ids},body=>{
      assert.deepEqual(body.records.map(r=>r.id),[id,handoff])
      assert.deepEqual(body.unavailable_ids,[proposal])
    }),
    step('read',{ids:[id,passed]},body=>assert.deepEqual(body.records.map(r=>[r.id,r.observed,r.comparison]),
      [[id,'failed','changed'],[passed,'passed','matched']]))
  ])
  const other = join(cwd,'다른 프로젝트')
  mkdirSync(other)
  assert.equal(run(['bind','--root',other]).status,0)
  await session(entry,env,other,[
    step('resume',{},body=>assert.equal(body.status,'none')),
    step('read',{ids},body=>assert.deepEqual(body.unavailable_ids,ids)),
    step('recall',{query:'캐시'},body=>assert.deepEqual(body.evidence,[]))
  ])
  assert.ok(exe && !env.MOONSHOT_MEMORY_BINDING)
  await session(entry,env,cwd,[resume('changed')],exe)
  const unregistered=join(cwd,'..','unregistered')
  mkdirSync(unregistered)
  await session(entry,env,unregistered,[step('resume',{})],exe)
  console.log('Claude explicit calls PASS: restart, isolation, registered root and UNBOUND')
}
