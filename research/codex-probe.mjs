import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const catalog = JSON.parse(readFileSync('docs/sot/mcp-tools.v1.json','utf8'))
const names = catalog.tools.map(t=>t.name).sort()

// Local app-server only. No turn/start, model invocation, or approval responses.
export async function codexProbe(entry,env,cwd,run) {
  const session = (root,action)=>connect(entry,env,root,action)
  await session(cwd,async call=>{
    await assert.rejects(call('memory_resume',{}),/memory_resume UNBOUND/)
    console.log('codex default registration: UNBOUND')
  })
  passBinding(env)
  const file = join(cwd,'cache.cjs')
  writeFileSync(file,'process.exit(1)\n')
  const check = run(['check','--task','T1','--label','캐시 검사','--watch','cache.cjs','--',process.execPath,'cache.cjs'])
  assert.equal(check.status,1)
  const {evidence_id:id} = JSON.parse(check.stdout)
  const task = {task_id:'T1',evidence_ids:[id]}
  const saved = await session(cwd,async call=>{
    const {handoff_id} = await call('memory_handoff',{...task,request_id:'a',progress:'캐시 실패',next_action:'수정'})
    const first = await call('memory_resume',{})
    assert.equal(first.handoffs[0].id,handoff_id)
    assert.equal(first.checks[0].observed,'failed')
    assert.equal(first.checks[0].comparison,'matched')
    assert.deepEqual(await call('memory_resume',{}),first)
    assert.equal((await call('memory_recall',{query:'캐시'})).evidence[0].id,id)
    assert.equal((await call('memory_read',{ids:[id]})).records[0].id,id)
    const note = await call('memory_propose',{...task,request_id:'b',kind:'lesson',basis:'observed',claim:'캐시 경계'})
    assert.equal(note.status,'pending_review')
    return [id,handoff_id,note.proposal_id]
  })
  writeFileSync(file,'process.exit(0)\n')
  await session(cwd,async call=>{
    const result = await call('memory_resume',{})
    assert.equal(result.handoffs[0].id,saved[1])
    assert.equal(result.checks[0].observed,'failed')
    assert.equal(result.checks[0].comparison,'changed')
    assert.deepEqual((await call('memory_read',{ids:saved})).records.map(r=>r.id),saved)
    assert.deepEqual((await call('memory_recall',{query:'캐시'})).wiki,[])
  })
  const other = join(cwd,'다른 프로젝트')
  mkdirSync(other)
  assert.equal(run(['bind','--root',other]).status,0)
  await session(other,async call=>{
    assert.equal((await call('memory_resume',{})).status,'none')
    assert.deepEqual((await call('memory_read',{ids:saved})).unavailable_ids,saved)
    assert.deepEqual((await call('memory_recall',{query:'캐시'})).evidence,[])
  })
  console.log('codex app-server PASS: five tools, restart, changed file, isolated project')
}

export function passBinding(env) {
  const config = join(env.CODEX_HOME,'config.toml')
  const text = readFileSync(config,'utf8')
  const header = '[mcp_servers.moonmem]'
  assert.ok(text.includes(header))
  writeFileSync(config,text.replace(header,header+'\nenv_vars = ["MOONSHOT_MEMORY_BINDING", "MOONSHOT_MEMORY_HOME"]'))
}

export async function connect(entry,env,cwd,action) {
  const child = spawn(process.execPath,[entry,'launch','codex','--','app-server'],
    {env,cwd,stdio:['pipe','pipe','ignore'],windowsHide:true})
  const closed = once(child,'close')
  const lines = createInterface({input:child.stdout})
  const iter = lines[Symbol.asyncIterator]()
  const timer = setTimeout(()=>child.stdin.end(),30000)
  let seq = 0
  function send(msg) {
    child.stdin.write(JSON.stringify(msg)+'\n')
  }
  async function rpc(method,params) {
    const id = ++seq
    send({id,method,params})
    for (;;) {
      const {value,done} = await iter.next()
      if (done) throw Error(method+' stopped')
      const msg = JSON.parse(value)
      if (msg.method && msg.id!=null) throw Error('host request requires review')
      if (msg.id!==id) continue
      if (msg.error) throw Error(method+' error '+msg.error.code)
      return msg.result
    }
  }
  try {
    await rpc('initialize',{clientInfo:{name:'moonmem_probe',version:'1.0.0'},capabilities:{experimentalApi:true}})
    send({method:'initialized',params:{}})
    const {thread} = await rpc('thread/start',{cwd,ephemeral:true})
    const threadId = thread.id
    const {data} = await rpc('mcpServerStatus/list',{threadId,serverName:'moonmem'})
    const host = data.find(s=>s.name==='moonmem')
    assert.ok(host,'moonmem absent')
    assert.deepEqual(Object.keys(host.tools).sort(),names)
    console.log('codex discovered',names.length)
    async function call(tool,args) {
      const res = await rpc('mcpServer/tool/call',{threadId,server:'moonmem',tool,arguments:args})
      if (res.isError) throw Error(tool+' '+JSON.parse(res.content[0].text).code)
      const body = JSON.parse(res.content[0].text)
      assert.deepEqual(body,res.structuredContent)
      return body
    }
    return await action(call)
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    await closed
  }
}
