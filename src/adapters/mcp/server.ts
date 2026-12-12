import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { catalog, Fault, requireThat } from '../../domain/records.js'
import { handoff, resume } from '../../domain/handoffs.js'
import { propose } from '../../domain/knowledge.js'
import { read, recall } from '../../retrieval/query.js'
import { forServer } from '../../store/bindings.js'
import { withProject, type Project } from '../../store/project.js'
import { timing } from '../../diagnostics/timing.js'
import { withQuery, type RecallView } from '../../store/recall-index.js'

const services = new Map<string, (p:Project,data:unknown) => Record<string,unknown>>([
  ['memory_handoff',handoff], ['memory_propose',propose]
])
const queries = new Map<string, (p:RecallView,data:unknown) => Record<string,unknown>>([
  ['memory_resume',resume],
  ['memory_read',read], ['memory_recall',recall]
])

export async function serve(args: string[]) {
  const qwen = args[0] === '--qwen'
  const bindings = qwen ? args.slice(1) : args
  const server = new Server({name:'moonmem',version:'0.1.0'}, {capabilities:{tools:{}}})
  const ajv = new Ajv2020({strict:false,ownProperties:true})
  const inputs = new Map<string, ReturnType<typeof ajv.compile>>()
  const outputs = new Map<string, ReturnType<typeof ajv.compile>>()
  const tools: Tool[] = []
  for (const t of catalog) {
    outputs.set(t.name,ajv.compile(t.outputSchema))
    if (!qwen || !queries.has(t.name)) {
      tools.push(t)
      continue
    }
    const {required,properties} = t.inputSchema
    const inputSchema = {type:'object',required,additionalProperties:false,
      properties:Object.fromEntries(required.map((key:string) => [key,properties[key]]))}
    inputs.set(t.name,ajv.compile(inputSchema))
    const description = t.name === 'memory_resume'
      ? 'Inspect current work with empty arguments. Relay snapshots are historical. Never control Relay from memory.'
      : t.name === 'memory_read' ? 'Read IDs returned by recall or resume in one batch. Never pass paths.' : t.description
    tools.push({...t,description,inputSchema})
  }
  server.setRequestHandler(ListToolsRequestSchema, () => {
    const trace = timing('mcp','tools/list')
    trace.finish('ok')
    return {tools}
  })
  let pinned: ReturnType<typeof forServer> | undefined
  server.setRequestHandler(CallToolRequestSchema, async ({params}) => {
    const query = queries.get(params.name)
    const trace = timing('mcp',query || services.has(params.name) ? params.name : 'unknown')
    try {
      requireThat(bindings.length < 2,'UNBOUND',3)
      let root: string | undefined
      if (server.getClientCapabilities()?.roots) {
        try {
          const {roots} = await trace.measureAsync('roots', () => server.listRoots())
          requireThat(roots.length === 1)
          const url = new URL(roots[0]!.uri)
          requireThat(url.protocol === 'file:' && !url.host && !url.search && !url.hash && !url.pathname.startsWith('//'))
          root = realpathSync.native(fileURLToPath(url))
        } catch { throw new Fault('UNBOUND',3) }
      }
      const binding = trace.measure('binding', () => forServer(bindings[0],root))
      pinned ??= binding
      requireThat(binding.binding_id === pinned.binding_id && binding.project_id === pinned.project_id &&
        binding.root === pinned.root,'UNBOUND',3)
      const service = services.get(params.name)
      requireThat(query || service)
      const data = params.arguments ?? {}
      const input = inputs.get(params.name)
      if (input) requireThat(input(data))
      const validate = (result: Record<string,unknown>) => {
        trace.measure('schema', () => requireThat(outputs.get(params.name)?.(result),'STORE_ERROR',4))
        return result
      }
      const structuredContent = query
        ? withQuery(binding,p=>validate(query(p,data)),trace)
        : withProject(binding,p=>validate(service!(p,data)),false,trace)
      const response = trace.measure('response', () => ({structuredContent,content:[{type:'text' as const,text:JSON.stringify(structuredContent)}]}))
      trace.finish('ok')
      return response
    } catch (error) {
      trace.finish('error')
      const fault = error instanceof Fault ? error : new Fault('STORE_ERROR',4)
      const detail = {code:fault.code,message:fault.message,record_id:fault.record_id,
        retryable:['BUSY','INDEX_PENDING'].includes(fault.code)}
      return {isError:true,content:[{type:'text',text:JSON.stringify(detail)}]}
    }
  })
  await server.connect(new StdioServerTransport())
}
