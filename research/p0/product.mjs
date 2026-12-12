// Child of replay.py. Return only comparison observations and transient synthetic IDs.
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

async function probe(client, phase, input) {
  const { tools } = await client.listTools()
  const scope = { workspace: 'default', project: 'p0' }
  async function call(name, args = {}) {
    if (!tools.some(t => t.name === name)) throw Error('missing tool')
    const result = await client.callTool({ name, arguments: { ...scope, ...args } })
    if (result.isError) throw Error('tool error')
    return result.structuredContent ?? JSON.parse(result.content[0].text)
  }
  const list = async () => (await call('memory_handoff_list')).handoffs
  const page = { path: 'notes/p0.md', title: 'P0 cache' }
  async function roundTrip(body, extra = {}) {
    const saved = await call('memory_write_page', {...page, body, create_only:true, ...extra})
    const read = await call('memory_read_page', {path:page.path})
    const samePage = typeof saved.page_id === 'string' && saved.page_id.length > 0 &&
      saved.page_id === read.page_id && saved.path === page.path && read.path === page.path
    const bodyVisible = typeof read.body === 'string' && read.body.includes(body)
    return {samePage, bodyVisible, read}
  }
  switch (phase) {
    case 'write': {
      const {samePage,bodyVisible} = await roundTrip('E1 cache boundary failed', {
        source_files: [{ path: 'cache.cjs', commit: input.head }]
      })
      return {samePage,bodyVisible}
    }
    case 'handoffs': {
      const ids = []
      for (const summary of [input.summary, 'T2 update docs']) {
        const { handoff_id } = await call('memory_handoff_begin', {
          summary, next_steps: ['review'], open_questions: [],
          files_touched: ids.length ? [] : ['cache.cjs']
        })
        if (typeof handoff_id!=='string' || !handoff_id || ids.includes(handoff_id)) throw Error('invalid handoff ID')
        ids.push(handoff_id)
      }
      const first = await list()
      const second = await list()
      const row = second.find(h => h.id === ids[0])
      return {
        ids,
        bothListedTwice: [first, second].every(rows =>
          rows.length === 2 && ids.every(id => rows.some(h => h.id === id))),
        historyInSummary: [first,second].every(rows=>rows.find(h=>h.id===ids[0])?.summary === input.summary),
        listedFields: ['task_id', 'evidence_ids', 'checks', 'comparison'].filter(k => Object.hasOwn(row ?? {}, k))
      }
    }
    case 'cancel': {
      const handoff_id = input.ids[1]
      const cancel = await call('memory_handoff_cancel', {handoff_id})
      if (typeof cancel.cancelled!=='boolean') throw Error('missing cancellation result')
      return {sameId:cancel.handoff_id===handoff_id, cancelled:cancel.cancelled, expired:cancel.state==='expired'}
    }
    case 'reopen': {
      const rows = await list()
      return {onlyT1:rows.length===1 && rows[0].id===input.ids[0],
        historyRetained:rows.find(h=>h.id===input.ids[0])?.summary===input.summary}
    }
    case 'receiver': {
      const {samePage,bodyVisible,read} = await roundTrip('D1 cache passed, source E2')
      return {
        samePage, claimVisible:bodyVisible,
        missingE2Reported: Array.isArray(read.missing_source_ids) && read.missing_source_ids.includes('E2'),
        unknownReported: read.comparison === 'unknown'
      }
    }
    default: throw Error('invalid phase')
  }
}

async function main() {
  const url = process.env.AI_MEMORY_SERVER_URL
  const token = process.env.AI_MEMORY_AUTH_TOKEN
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url) || !/^[a-f0-9]{64}$/.test(token)) {
    throw Error('expected isolated loopback')
  }
  const transport = new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' }
  })
  const client = new Client({ name: 'moonmem-p0', version: '1.0.0' })
  try {
    await client.connect(transport)
    const output = await probe(client, process.argv[2], JSON.parse(readFileSync(0, 'utf8')))
    process.stdout.write(JSON.stringify(output))
  } finally {
    await client.close()
  }
}

main().catch(() => { process.exitCode = 1 })
