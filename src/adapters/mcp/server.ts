import { realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { compile } from '../../domain/json-schema.js'
import { catalog, Fault, requestId, requireThat } from '../../domain/records.js'
import { handoff, resume } from '../../domain/handoffs.js'
import { propose } from '../../domain/knowledge.js'
import { safeAll } from '../../domain/screen.js'
import { read, recall } from '../../retrieval/query.js'
import { current, forMcp } from '../../store/bindings.js'
import { autoOn, startCard } from '../../store/auto-loop.js'
import { remoteConfig, startRemote } from '../../store/remote-config.js'
import { standingRules } from '../../retrieval/standing-rules.js'
import { withProject, withProjectFast, type Project } from '../../store/project.js'
import { timing, type Failure, type Observation } from '../../diagnostics/timing.js'
import { withQuery, type RecallView } from '../../store/recall-index.js'

const services = new Map<string, (p:Project,data:unknown) => Record<string,unknown>>([
  ['memory_handoff',handoff], ['memory_propose',propose]
])
const queries = new Map<string, (p:RecallView,data:unknown) => Record<string,unknown>>([
  ['memory_resume',resume],
  ['memory_read',read], ['memory_recall',recall]
])

function proposeFastIds(projectId: string, data: unknown): string[] | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const d = data as Record<string, unknown>
  if (d.event !== undefined) return undefined
  if (typeof d.request_id !== 'string' || !d.request_id) return undefined
  if (d.target_id !== undefined && typeof d.target_id !== 'string') return undefined
  if (!Array.isArray(d.evidence_ids) || !d.evidence_ids.every(x => typeof x === 'string')) return undefined
  const ids = [requestId(projectId, 'memory_propose', d.request_id), ...d.evidence_ids]
  if (typeof d.target_id === 'string') ids.push(d.target_id)
  return ids
}

// Codex loses the argument names of a tool whose input schema has a top-level
// allOf, and then guesses them. List the plain shape and say the condition in
// words. The service still validates every call against the full contract.
function advertised(t: Tool): Tool {
  const {allOf,...plain} = t.inputSchema as Tool['inputSchema'] & {allOf?:unknown}
  if (!allOf) return t
  const properties = {...plain.properties,
    target_id:{...plain.properties?.target_id,description:'Approved wiki ID to replace. Required when kind is correction.'}}
  return {...t,inputSchema:{...plain,properties}}
}

const learning = () => { try { return autoOn() } catch { return false } }

// A connection without roots may use the local launch folder. A roots client must finish negotiation first.
function launchFolder(bindings:string[]) {
  try { return current(!bindings.length && !process.env.MOONSHOT_MEMORY_BINDING) } catch { return }
}

// This process lives as long as the host's session, so it can notice that work went quiet without a hook or a service.
// Some hosts close the pipe at the end and some just stop the process, so both ways are used.
const CARD_MS = 5*60_000
function keepCards(bindings: string[]) {
  try {
    if (process.env.MOONSHOT_MEMORY_AUTO_CHILD || bindings.length || (!autoOn() && !remoteConfig()?.on)) return
    const binding = current(true), cli = process.argv[1]!
    setInterval(()=>{ startCard(binding,cli); startRemote(binding,cli,CARD_MS-30_000) },CARD_MS).unref()
    process.stdin.once('end',()=>{ startCard(binding,cli,true); startRemote(binding,cli,0) })
  } catch { /* no project here */ }
}

// Only the isolated research entry supplies an observer. Never serialize its inputs.
type Observer = (name:string, input:unknown, result?:Record<string,unknown>)=>Observation
export async function serve(args: string[], observe?: Observer) {
  let index = 0
  const qwen = args[index] === '--qwen'
  if (qwen) index++
  let episodes = true
  if (args[index] === '--episodes-v1') {
    index++
  } else if (args[index] === '--v1-only') {
    episodes = false
    index++
  }
  const extra = episodes ? await import('./episode.js') : undefined
  const bindings = args.slice(index)
  const cwd = launchFolder(bindings)
  const id = bindings[0] ?? (process.env.MOONSHOT_MEMORY_BINDING || undefined)
  const server = new Server({name:'moonmem',version:'0.1.0'}, {capabilities:{tools:{}}})
  const transport = new StdioServerTransport()
  let rules:ReturnType<typeof standingRules>
  const loadRules = (binding:NonNullable<typeof cwd>)=>{
    try { return withQuery(binding,p=>standingRules(p,!learning())) } catch { return }
  }
  const instructions = () => {
    if (episodes && !server.getClientCapabilities()?.roots && cwd && bindings.length<2 && (!id || id===cwd.binding_id) &&
        (!process.env.MOONSHOT_MEMORY_BINDING || process.env.MOONSHOT_MEMORY_BINDING===cwd.binding_id)) {
      rules = loadRules(cwd)
      return rules?.instructions
    }
    return undefined
  }
  // Most connections use few tools, so a contract is prepared at its first use.
  const later = (schema:Record<string,unknown>) => {
    let test:ReturnType<typeof compile>|undefined
    return (value:unknown) => (test ??= compile(schema))(value)
  }
  const inputs = new Map<string, ReturnType<typeof later>>()
  const outputs = new Map<string, ReturnType<typeof later>>()
  const tools: Tool[] = []
  for (const t of catalog) {
    outputs.set(t.name,later(t.outputSchema))
    if (!qwen || !queries.has(t.name)) {
      tools.push(advertised(t))
      continue
    }
    const {required,properties} = t.inputSchema
    const inputSchema = {type:'object',required,additionalProperties:false,
      properties:Object.fromEntries(required.map((key:string) => [key,properties[key]]))}
    inputs.set(t.name,later(inputSchema))
    const description = t.name === 'memory_resume'
      ? 'For the current next action, start here with empty arguments. Use an open handoff or report the next step unknown. When it lists several tasks, read one with the shell command: moonmem resume --task ID. For past decisions use memory_recall. Relay snapshots are historical. Never control Relay from memory.'
      : t.description
    tools.push({...t,description,inputSchema})
  }
  if (extra) {
    const tool = qwen ? extra.qwenEpisodeTool : extra.episodeTool
    tools.push(tool)
    inputs.set(tool.name,later(tool.inputSchema))
    outputs.set(tool.name,later(tool.outputSchema!))
  }
  async function resolveBinding(trace:ReturnType<typeof timing>,fail:(reason:Failure)=>void) {
    requireThat(bindings.length < 2 && !bindings[0]?.startsWith('-'),'UNBOUND',3)
    let hostRoots: string[] | undefined
    if (server.getClientCapabilities()?.roots) {
      try {
        fail('roots_request')
        const {roots} = await trace.measureAsync('roots', () => server.listRoots())
        fail(roots.length===0?'roots_empty':'roots_invalid')
        requireThat(roots.length>0)
        hostRoots=roots.map(({uri})=>{
          const url = new URL(uri)
          requireThat(url.protocol === 'file:' && !url.host && !url.search && !url.hash && !url.pathname.startsWith('//'))
          const root = realpathSync.native(fileURLToPath(url))
          requireThat(statSync(root).isDirectory())
          return root
        })
      } catch { throw new Fault('UNBOUND',3) }
    }
    fail('binding_invalid')
    // Bound Git subprocesses per connection. Each request verifies its own roots.
    const binding = await trace.measureAsync('binding', () => {
      const request=pending.then(()=>forMcp(bindings[0],hostRoots,reason=>{fail(reason)}))
      pending=request.then(()=>{},()=>{})
      return request
    })
    requireThat(!cwd || binding.project_id===cwd.project_id,'UNBOUND',3)
    pinned ??= binding
    fail('connection_changed')
    requireThat(binding.binding_id === pinned.binding_id && binding.project_id === pinned.project_id &&
      binding.root === pinned.root,'UNBOUND',3)
    return binding
  }
  const list = async () => {
    const trace = timing('mcp','tools/list')
    if (episodes && server.getClientCapabilities()?.roots) {
      try { const binding=await resolveBinding(trace,()=>{}); rules ??= loadRules(binding) }
      catch { trace.finish('error','binding_invalid'); return {tools} }
    }
    trace.finish('ok')
    if (!rules) return {tools}
    const client = server.getClientVersion()?.name ?? ''
    return {tools:tools.map(t=>t.name==='memory_recall' ? {...t,description:rules!.description(t.description ?? '',client)} : t)}
  }
  let pinned: Awaited<ReturnType<typeof forMcp>> | undefined
  let pending=Promise.resolve()
  const call = async (params:{name?:string,arguments?:Record<string,any>}):Promise<CallToolResult> => {
    const name = params.name!
    const query = !episodes && name==='memory_recall'
      ? (p:RecallView,data:unknown)=>recall(p,data,undefined,false)
      : queries.get(name)
    const op = query || services.has(name) || name===extra?.episodeTool.name ? name : 'unknown'
    const trace = timing('mcp',op)
    let failure: Failure = 'arguments'
    const finish = (result?:Record<string,unknown>)=>{
      let observation
      try { observation=observe?.(op,params.arguments??{},result) } catch { /* optional probe */ }
      trace.finish(result?'ok':'error',result?undefined:failure,observation)
    }
    try {
      const binding = await resolveBinding(trace,reason=>{failure=reason})
      failure='service'
      const service = services.get(name)
      const inspect=extra && name===extra.episodeTool.name ? extra.queryEpisode : undefined
      requireThat(query || service || inspect)
      let data = params.arguments ?? {}
      if (rules && name==='memory_propose' && typeof data.target_id==='string')
        data = {...data,target_id:rules.target(data.target_id)}
      const input = inputs.get(name)
      if (input) requireThat(input(data))
      const validate = (raw: Record<string,unknown>) => {
        // Records saved before values were replaced on the way in may still hold one.
        const result = safeAll(raw)
        trace.measure('schema', () => requireThat(outputs.get(name)?.(result),'STORE_ERROR',4))
        return result
      }
      const structuredContent = inspect ? validate(inspect(binding,data)) : query
        ? withQuery(binding,p=>validate(query(p,data)),trace)
        : name === 'memory_propose'
          ? withProjectFast(binding,proposeFastIds(binding.project_id,data),p=>validate(service!(p,data)),trace)
          : withProject(binding,p=>validate(service!(p,data)),false,trace)
      const response = trace.measure('response', () => ({content:[{type:'text' as const,text:JSON.stringify(structuredContent)}],structuredContent}))
      finish(structuredContent)
      return response
    } catch (error) {
      finish()
      const fault = error instanceof Fault ? error : new Fault('STORE_ERROR',4)
      const detail = {code:fault.code,message:fault.message,record_id:fault.record_id,
        retryable:['BUSY','INDEX_PENDING'].includes(fault.code)}
      return {content:[{type:'text',text:JSON.stringify(detail)}],isError:true}
    }
  }
  server.setRequestHandler(ListToolsRequestSchema, list)
  server.setRequestHandler(CallToolRequestSchema, ({params}) => call(params))
  // Only the initialize response can carry instructions. The SDK has negotiated the client's capabilities by now.
  const send = transport.send.bind(transport)
  transport.send = message=>{
    const text = 'result' in message && 'protocolVersion' in message.result ? instructions() : undefined
    return send(text && 'result' in message ? {...message,result:{...message.result,instructions:text}} : message)
  }
  await server.connect(transport)
  keepCards(bindings)
}
