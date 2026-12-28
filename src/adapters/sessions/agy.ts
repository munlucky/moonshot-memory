import { z } from '../../domain/z.js'
import { requireThat } from '../../domain/records.js'
import { agyPublicBody, agyRequest, agyReply, agyStep, agyUser } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import { identifier, Transcript, type Row } from './transcript.js'

// Private payloads still participate in whole-file order validation.
const privateStep=agyStep.extend({
  status:z.enum(['DONE','ERROR','RUNNING']),truncated_fields:z.array(z.string()).optional(),
  error:z.unknown().optional(),content:z.string().optional()
})
const toolCall=privateStep.extend({
  type:z.literal('PLANNER_RESPONSE'),source:z.literal('MODEL'),
  tool_calls:z.array(z.unknown()).min(1),thinking:z.unknown().optional()
})
const generic=privateStep.extend({
  type:z.literal('GENERIC'),source:z.literal('MODEL')
})
const system=privateStep.extend({
  type:z.enum(['SYSTEM_MESSAGE','CHECKPOINT']),source:z.literal('SYSTEM')
})
const step=z.union([agyUser,agyReply,toolCall,generic,system])

// Full-file only. The caller verifies conversation attribution before parsing.
export class Agy {
  private readonly transcript:Transcript
  private previous=-1
  private time=''
  private hasUser=false

  constructor(binding:Binding,conversationId:string) {
    this.transcript=new Transcript(binding,'agy')
    this.transcript.identify(identifier(conversationId))
  }

  accept(row:Row) {
    const parsed=step.safeParse(row)
    requireThat(parsed.success,'INVALID_ROW')
    const r=parsed.data
    requireThat(this.previous<0 ? r.step_index===0 : r.step_index>this.previous,'AGY_STEP_ORDER')
    // Compare UTC fractions without rounding sub-millisecond host timestamps.
    let time=r.created_at.slice(0,-1).padEnd(19,':00')
    if (time.length>19) {
      let end=time.length
      while (time[end-1]==='0') end--
      time=time.slice(0,end===20 ? 19 : end)
    }
    requireThat(time>=this.time,'AGY_TIME_ORDER')
    this.previous=r.step_index
    this.time=time

    const t=this.transcript
    const start=t.events.length
    if (r.type==='USER_INPUT') {
      const body=agyRequest(r.content)
      requireThat(body,'INVALID_ROW')
      t.message(r.created_at,'user',body,{})
      this.hasUser=true
    } else if (r.type==='PLANNER_RESPONSE' && !('tool_calls' in r)) {
      requireThat(this.hasUser,'AGY_MISSING_USER')
      const body=agyPublicBody(r.content)
      requireThat(body,'INVALID_ROW')
      t.message(r.created_at,'assistant',body,{})
    } else {
      t.ignored++
      return
    }
    requireThat(t.events.length===start+1,'INVALID_ROW')
  }

  result(pendingBytes=0) {
    requireThat(!pendingBytes,'AGY_INCOMPLETE_TURN')
    requireThat(this.hasUser,'AGY_MISSING_USER')
    // unknownParent marks a known child lacking its required parent in batch.
    // No observed AGY field establishes a child relationship.
    return {...this.transcript.result(),unknownParent:false,parser:undefined}
  }
}
