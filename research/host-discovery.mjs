import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { episodeTool } from '../dist/adapters/mcp/episode.js'

const catalog = JSON.parse(readFileSync('docs/sot/mcp-tools.v1.json','utf8'))
export function expectedNames(v1Only=false) {
  const tools = v1Only ? catalog.tools : [...catalog.tools,episodeTool]
  return tools.map(t=>t.name).sort()
}

export function checkInventory(host,visible) {
  const names = expectedNames()
  if (host==='codex') assert.deepEqual([...visible].sort(),names)
  else {
    assert.equal(host,'claude')
    assert.deepEqual(names.filter(n=>!visible.includes(n)),[])
  }
}

// No prompt or model turn. Only request host inventory in the disposable profile.
async function claudeStatus(send,lines,withControl) {
  const request = subtype=>send({type:'control_request',request_id:subtype,request:{subtype}})
  request('initialize')
  for await (const line of lines) {
    const msg = JSON.parse(line)
    if (msg.type!=='control_response') continue
    const {request_id,subtype,response} = msg.response
    assert.equal(subtype,'success')
    if (request_id==='initialize') {
      request('mcp_status')
      continue
    }
    if (request_id!=='mcp_status') continue
    const host = response.mcpServers.find(s=>s.name==='moonmem')
    assert.ok(host,'missing moonmem registration')
    const control = response.mcpServers.find(s=>s.name==='schema-control')
    assert.equal(!!control,withControl)
    if (host.status==='pending' || control?.status==='pending') {
      await delay(300)
      request('mcp_status')
      continue
    }
    assert.equal(host.status,'connected')
    if (control) assert.equal(control.status,'connected')
    const visible = host.tools.map(t=>t.name).sort()
    console.log('claude moonmem', {visible})
    if (control) console.log('claude synthetic control',control.tools.map(t=>t.name).sort())
    checkInventory('claude',visible)
    return
  }
  throw Error('Claude status unavailable')
}

export async function agySession(send,lines,cwd,trial) {
  let answered=false
  send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}})
  for await (const line of lines) {
    const msg = JSON.parse(line)
    if (msg.id===1) {
      assert.equal(msg.result?.protocolVersion,1)
      send({jsonrpc:'2.0',id:2,method:'session/new',params:{cwd,mcpServers:trial?.servers??[]}})
    } else if (msg.id===2) {
      if (msg.error?.code===-32000 && /auth|login|sign in/i.test(msg.error.message)) {
        if (trial) return 'auth_required'
        console.log('agy ACP initialized, session requires authentication, MCP discovery NOT_RUN')
        return
      }
      assert.ok(msg.result?.sessionId,'agy session unavailable')
      if (trial) {
        trial.model=msg.result.models?.currentModelId
        send({jsonrpc:'2.0',id:3,method:'session/prompt',params:{
          sessionId:msg.result.sessionId,prompt:[{type:'text',text:trial.prompt}]}})
        continue
      }
      console.log('agy ACP session created, MCP discovery NOT_RUN')
      return
    } else if (trial && msg.method==='session/request_permission') {
      trial.access?.record(msg.params.toolCall?.title??'','cancelled')
      send({jsonrpc:'2.0',id:msg.id,result:{outcome:{outcome:'cancelled'}}})
      return /memory_read\b/i.test(msg.params.toolCall?.title??'')?'read_denied':'permission_cancelled'
    } else if (trial && msg.method==='session/update') {
      const update=msg.params.update
      if (trial.access && update.sessionUpdate==='tool_call' && update.kind==='execute') trial.access.shell=true
      if (update.sessionUpdate==='agent_message_chunk' && typeof update.content?.text==='string') {
        trial.onText?.(update.content.text)
        answered ||= !!update.content.text.trim()
        trial.answered=answered
      }
    } else if (trial && msg.id===3) {
      if (msg.result?.stopReason!=='end_turn') return 'incomplete'
      return answered?'returned':'empty'
    }
  }
  throw Error('agy ACP unavailable')
}

export async function discover(name,entry,env,cwd,withControl) {
  const claude = name==='claude'
  const init = claude ? ['--print','--input-format','stream-json','--output-format','stream-json','--verbose','--no-session-persistence'] :
    ['acp','--stdio','--disable-telemetry']
  if (claude && withControl) init.push('--mcp-config',JSON.stringify({mcpServers:{
    'schema-control':{command:process.execPath,args:[resolve('research/schema-control.mjs')]}
  }}))
  const child = spawn(process.execPath,[entry,'launch',name,'--',...init],
    {cwd,env,stdio:['pipe','pipe','ignore'],windowsHide:true})
  const closed = once(child,'close')
  const lines = createInterface({input:child.stdout})
  const timer = setTimeout(()=>lines.close(),30000)
  const send = body=>child.stdin.write(JSON.stringify(body)+'\n')
  try {
    if (claude) await claudeStatus(send,lines,withControl)
    else await agySession(send,lines,cwd)
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    const [code] = await closed
    assert.equal(code,0)
  }
}
