import { realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import './protocol-mode.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import type { jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js'
import { compile } from '../../domain/json-schema.js'
import { catalog, Fault, requireThat } from '../../domain/records.js'
import { handoff, resume } from '../../domain/handoffs.js'
import { propose } from '../../domain/knowledge.js'
import { safeAll } from '../../domain/screen.js'
import { prepareRead, prepareRecall, read, recall } from '../../retrieval/query.js'
import { schedulePreparation } from '../../store/schedule-preparation.js'
import { current, forMcp, type Binding } from '../../store/bindings.js'
import { autoOn, startCard } from '../../store/auto-loop.js'
import { remoteConfig, startRemote } from '../../store/remote-config.js'
import { prepareStandingRules, standingRules } from '../../retrieval/standing-rules.js'
import { closeConnections, keepConnections, withProject, type Project } from '../../store/project.js'
import { timing, type Failure, type Observation } from '../../diagnostics/timing.js'
import { withBatchQuery, withQuery, type RecallView } from '../../store/recall-index.js'

// The protocol library checks answers to a form with Ajv. This server never asks the client to fill one in,
// so the library's own validator is made only if that ever happens.
const formValidator: jsonSchemaValidator = {
  getValidator: schema => {
    const {AjvJsonSchemaValidator} = createRequire(import.meta.url)('@modelcontextprotocol/sdk/validation/ajv') as typeof import('@modelcontextprotocol/sdk/validation/ajv')
    return new AjvJsonSchemaValidator().getValidator(schema)
  }
}

const services = new Map<string, (p:Project,data:unknown) => Record<string,unknown>>([
  ['memory_handoff',handoff], ['memory_propose',propose]
])
const queries = new Map<string, (p:RecallView,data:unknown) => Record<string,unknown>>([
  ['memory_resume',resume],
  ['memory_read',read], ['memory_recall',recall]
])

// Use the same restricted shape for the advertised tool and the standalone validator.
export function qwenQuerySchema(t: Tool) {
  if (!queries.has(t.name)) return
  const {required,properties} = t.inputSchema
  return {type:'object' as const,required,additionalProperties:false,
    properties:Object.fromEntries(required!.map(key => [key,properties![key]]))}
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

// A host may stop this process without a normal exit, so the compiled code is kept for the next connection soon after
// a new kind of request ran. The entry point gives the function. See src/cli/main.ts.
const RAN = {start:0, query:1, write:2}
function keepCompiled(kind:number) {
  const ran = (process as unknown as Record<symbol,((kind:number)=>()=>void)|undefined>)[Symbol.for('moonmem.compiled')]
  if (ran) setTimeout(ran(kind),1000).unref()
}

const learning = () => { try { return autoOn() } catch { return false } }

// A connection without roots may use the local launch folder. A roots client must finish negotiation first.
function launchFolder(bindings:string[]) {
  try { return current(!bindings.length && !process.env.MOONSHOT_MEMORY_BINDING) } catch { return }
}

// This process lives as long as the host's session, so it can notice that work went quiet without a hook or a service.
// Some hosts close the pipe at the end and some just stop the process, so both ways are used.
const CARD_MS = 5*60_000
function keepCards(bindings: string[], writes:Map<string,Binding>) {
  const cli=process.argv[1]!
  let active:Binding|undefined
  process.stdin.once('end',()=>{
    if (active) {
      const local=startCard(active,cli,true), remote=startRemote(active,cli,0)
      if (local || remote) writes.delete(active.binding_id)
    }
    for (const b of writes.values()) schedulePreparation(b,cli)
  })
  try {
    if (process.env.MOONSHOT_MEMORY_AUTO_CHILD || bindings.length || (!autoOn() && !remoteConfig()?.on)) return
    const binding = active = current(true)
    setInterval(()=>{ startCard(binding,cli); startRemote(binding,cli,CARD_MS-30_000) },CARD_MS).unref()
  } catch { /* no project here */ }
}

// Only the isolated research entry supplies an observer. Never serialize its inputs.
type Observer = (name:string, input:unknown, result?:Record<string,unknown>)=>Observation
export async function serve(args: string[], observe?: Observer) {
  keepConnections()
  process.once('exit',closeConnections)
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
  const server = new Server({name:'moonmem',version:'0.1.0'}, {capabilities:{tools:{}},jsonSchemaValidator:formValidator})
  const transport = new StdioServerTransport()
  let rules:ReturnType<typeof standingRules>
  let rulesPending: Promise<void> | undefined
  const loadRulesAsync = async (binding:NonNullable<typeof cwd>)=>{
    const ask = !learning()
    try { return await withBatchQuery(binding,p=>prepareStandingRules(p,ask),p=>standingRules(p,ask)) } catch { return }
  }
  const instructions = async () => {
    if (episodes && !server.getClientCapabilities()?.roots && cwd && bindings.length<2 && (!id || id===cwd.binding_id) &&
        (!process.env.MOONSHOT_MEMORY_BINDING || process.env.MOONSHOT_MEMORY_BINDING===cwd.binding_id)) {
      const p = loadRulesAsync(cwd).then(r => { rules = r })
      rulesPending = p
      await p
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
    const inputSchema = qwen && qwenQuerySchema(t)
    if (!inputSchema) {
      tools.push(advertised(t))
      continue
    }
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
    if (rulesPending) await rulesPending
    if (episodes && server.getClientCapabilities()?.roots) {
      try { const binding=await resolveBinding(trace,()=>{}); const ask=!learning(); rules ??= await withBatchQuery(binding,p=>prepareStandingRules(p,ask),p=>standingRules(p,ask)).catch(()=>undefined) }
      catch { trace.finish('error','binding_invalid'); return {tools} }
    }
    trace.finish('ok')
    if (!rules) return {tools}
    const client = server.getClientVersion()?.name ?? ''
    return {tools:tools.map(t=>t.name==='memory_recall' ? {...t,description:rules!.description(t.description ?? '',client)} : t)}
  }
  let pinned: Awaited<ReturnType<typeof forMcp>> | undefined
  const writes=new Map<string,Binding>()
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
      if (rulesPending) await rulesPending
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
      const structuredContent = inspect ? validate(inspect(binding,data))
        : name==='memory_read' && Array.isArray(data.ids) && data.ids.length <= 5
          ? await withBatchQuery(binding, p => prepareRead(p, data.ids.filter((x: unknown): x is string => typeof x === 'string')), p => validate(query!(p, data)), trace)
        : name==='memory_recall'
          ? await withBatchQuery(binding, p => prepareRecall(p, data), p => validate(query!(p, data)), trace)
        : query
          ? withQuery(binding,p=>validate(query(p,data)),trace)
          : withProject(binding,p=>validate(service!(p,data)),false,trace)
      if (service) writes.set(binding.binding_id,binding)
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
  let ran = 0
  server.setRequestHandler(CallToolRequestSchema, async ({params}) => {
    const result = await call(params)
    const kind = services.has(params.name) ? RAN.write : RAN.query
    if (!(ran & kind)) keepCompiled(kind)
    ran |= kind
    return result
  })
  // Only the initialize response can carry instructions. The SDK has negotiated the client's capabilities by now.
  const send = transport.send.bind(transport)
  transport.send = async message=>{
    const text = 'result' in message && 'protocolVersion' in message.result ? await instructions() : undefined
    return send(text && 'result' in message ? {...message,result:{...message.result,instructions:text}} : message)
  }
  await server.connect(transport)
  keepCards(bindings,writes)
  keepCompiled(RAN.start)
}
