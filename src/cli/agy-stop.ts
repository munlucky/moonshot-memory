import { isAbsolute, normalize, resolve } from 'node:path'
import { z } from 'zod'
import { requireThat, uuid } from '../domain/records.js'
import { agySource } from '../domain/session.js'
import { forServer } from '../store/bindings.js'
import { agyPath } from '../adapters/sessions/agy-scope.js'
import { syncAgyFile } from '../adapters/sessions/agy-sync.js'
import { setup } from './setup.js'

// Strip common fields such as cwd and lastUserInput. They are neither
// attribution evidence nor a source of public events.
const absolute=z.string().refine(s=>isAbsolute(s) && !s.includes('\0') &&
  !s.split(/[\\/]/).some(part=>part==='..'||part==='.'))
const stop=z.object({
  hookEventName:z.literal('Stop'),
  conversationId:uuid,
  workspacePaths:z.array(absolute).length(1),
  transcriptPath:absolute,
  terminationReason:z.literal('NO_TOOL_CALL'),
  fullyIdle:z.literal(true),
  continuationActive:z.literal(false),
  executionNum:z.literal(0).optional(),
  error:z.literal('').optional(),
  rootConversationId:uuid.optional()
})

export async function handleStop(input:unknown) {
  const parsed=stop.safeParse(input)
  requireThat(parsed.success,'AGY_STOP_UNVERIFIED')
  const {workspacePaths,conversationId,rootConversationId,transcriptPath}=parsed.data
  const path=normalize(transcriptPath)
  requireThat(agySource.options.some(source=>{
    const route=agyPath(source,path)
    return route?.id===conversationId && !route.remaining.length
  }),'UNSUPPORTED_SOURCE')
  const binding=forServer(undefined,workspacePaths[0])
  return syncAgyFile(binding,path,workspacePaths,rootConversationId)
}

export async function runStop(args:string[]) {
  requireThat(args.length===1 && isAbsolute(args[0]!))
  process.env.MOONSHOT_MEMORY_HOME=resolve(args[0]!)
  requireThat(setup('agy',{hook:true,diagnose:true}).status==='configured','AGY_HOOK_DISABLED')
  const chunks:Buffer[]=[]
  let bytes=0
  for await (const chunk of process.stdin) {
    bytes+=chunk.length
    requireThat(bytes<=1024*1024,'INVALID_INPUT')
    chunks.push(chunk)
  }
  const text=new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks))
  return handleStop(JSON.parse(text))
}
