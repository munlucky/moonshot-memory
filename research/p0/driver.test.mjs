// Synthetic protocol test only. No ai-memory executable or real user data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

test('P0 driver only: HTTP calls, cancellation, fresh client and missing fields', async t => {
  const token = randomBytes(32).toString('hex')
  const rows = new Map()
  let page
  let stale = false
  const methods = {
    memory_write_page(args) { page = args; return { page_id:'D1', path:page.path } },
    memory_read_page() {
      return stale ? {page_id:'D0',path:page.path,body:'old',title:page.body} :
        {page_id:'D1',path:page.path,body:page.body}
    },
    memory_handoff_begin({summary}) {
      const id = 'H' + (rows.size + 1)
      rows.set(id, {id, summary})
      return { handoff_id: id }
    },
    memory_handoff_list() { return { handoffs: [...rows.values()] } },
    memory_handoff_cancel({handoff_id}) {
      return { handoff_id, cancelled: rows.delete(handoff_id), state: 'expired' }
    }
  }
  const http = createServer(async (req, res) => {
    if (req.url !== '/mcp' || req.headers.authorization !== 'Bearer ' + token) {
      return res.writeHead(401).end()
    }
    if (req.method !== 'POST') return res.writeHead(405).end()
    const server = new Server({name:'synthetic',version:'1'}, {capabilities:{tools:{}}})
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: Object.keys(methods).map(name => ({name, inputSchema:{type:'object'}}))
    }))
    server.setRequestHandler(CallToolRequestSchema, ({params}) => {
      assert.equal(params.arguments.project, 'p0')
      assert.equal(params.arguments.workspace, 'default')
      const value = methods[params.name](params.arguments)
      return {content:[{type:'text', text:JSON.stringify(value)}]}
    })
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator:undefined, enableJsonResponse:true})
    res.on('close', () => server.close())
    await server.connect(transport)
    await transport.handleRequest(req,res)
  })
  await new Promise(resolve => http.listen(0,'127.0.0.1',resolve))
  t.after(() => http.close())
  async function run(phase, body) {
    const driver = fileURLToPath(new URL('product.mjs', import.meta.url))
    const child = spawn(process.execPath,[driver,phase],{timeout:10000,env:{
      AI_MEMORY_AUTH_TOKEN:token, AI_MEMORY_SERVER_URL:'http://127.0.0.1:' + http.address().port
    }})
    child.stdin.end(JSON.stringify(body))
    let output = ''
    for await (const bytes of child.stdout) output += bytes
    const status = child.exitCode ?? await new Promise(resolve => child.once('close', resolve))
    assert.equal(status,0,phase)
    return JSON.parse(output)
  }
  const head = 'a'.repeat(40)
  assert.deepEqual(await run('write',{head}),{samePage:true,bodyVisible:true})
  assert.deepEqual(page.source_files,[{path:'cache.cjs',commit:head}])
  const summary = 'T1 E1 exit=1 E2 exit=0'
  const result = await run('handoffs',{summary})
  assert.deepEqual(result,{ids:['H1','H2'], bothListedTwice:true, historyInSummary:true,
    listedFields:[]})
  const payload = {ids:result.ids,summary}
  assert.equal(rows.size,2)
  assert.deepEqual(await run('cancel',payload),{sameId:true,cancelled:true,expired:true})
  assert.deepEqual(await run('cancel',payload),{sameId:true,cancelled:false,expired:true})
  assert.deepEqual(await run('reopen',payload),{onlyT1:true,historyRetained:true})
  assert.deepEqual(await run('receiver',{}),{samePage:true,claimVisible:true, missingE2Reported:false, unknownReported:false})
  stale = true
  assert.deepEqual(await run('receiver',{}),{samePage:false,claimVisible:false, missingE2Reported:false, unknownReported:false})
})
