// Inventory only. No tool execution or production schema change.
import { readFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const {tools} = JSON.parse(readFileSync(new URL('../docs/sot/mcp-tools.v1.json',import.meta.url),'utf8'))
const original = tools.find(tool=>tool.name==='memory_propose')
const {allOf,...rest} = original.inputSchema
const server = new Server({name:'schema-control',version:'1'},{capabilities:{tools:{}}})
server.setRequestHandler(ListToolsRequestSchema,()=>({tools:[
  {...original,inputSchema:{...rest,...allOf[0]}},
  {...original,name:'wrapped_condition',inputSchema:{...rest,allOf}},
  {...original,name:'no_condition',inputSchema:rest}
]}))
await server.connect(new StdioServerTransport())
