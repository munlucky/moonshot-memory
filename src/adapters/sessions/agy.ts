import { z } from 'zod'
import { inputDigest, requireThat } from '../../domain/records.js'
import { agyPublicTurn, agyReply, agyStep, agyUser } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import { identifier, Transcript, type Row } from './transcript.js'

const toolCall=agyStep.extend({
  type:z.literal('PLANNER_RESPONSE'),source:z.literal('MODEL'),
  tool_calls:z.array(z.unknown()).min(1),thinking:z.unknown().optional()
})
const generic=agyStep.extend({type:z.literal('GENERIC'),source:z.literal('MODEL'),content:z.string()})
const system=agyStep.extend({
  type:z.enum(['SYSTEM_MESSAGE','CHECKPOINT']),source:z.literal('SYSTEM'),content:z.string().optional()
})
const step=z.union([agyUser,agyReply,toolCall,generic,system])
type User=z.infer<typeof agyUser>
type Reply=z.infer<typeof agyReply>

// Evidence must come from outside the transcript. Bind it to the exact pair,
// not just a mutable step number or the last line of a file.
export function agyTurnKey(sessionKey:string,user:User,reply:Reply) {
  return inputDigest('agy-turn',[sessionKey,user.step_index,user.created_at,user.content,
    reply.step_index,reply.created_at,reply.content])
}

// Full-file only. The caller verifies conversation attribution before parsing.
export class Agy {
  private readonly transcript:Transcript
  private previous=-1
  private time=''
  private user?:User
  private candidate?:Reply

  constructor(binding:Binding,conversationId:string,private readonly verifiedFinals?:ReadonlySet<string>) {
    this.transcript=new Transcript(binding,'agy')
    this.transcript.identify(identifier(conversationId))
  }

  accept(row:Row) {
    const parsed=step.safeParse(row)
    // Includes truncated, running, error and unobserved combinations.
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

    if (r.type==='USER_INPUT') {
      if (this.user) this.finishTurn()
      this.user=r
      return
    }
    // Any intervening step disqualifies the preceding candidate.
    if (this.candidate) {
      this.transcript.ignored++
      this.candidate=undefined
    }
    if (r.type==='PLANNER_RESPONSE' && 'content' in r) {
      requireThat(this.user,'AGY_MISSING_USER')
      this.candidate=r
    } else this.transcript.ignored++
  }

  private finishTurn() {
    const t=this.transcript, user=this.user, reply=this.candidate
    requireThat(user && reply,'AGY_INCOMPLETE_TURN')
    const verified=this.verifiedFinals?.has(agyTurnKey(t.sessionKey!,user,reply))
    requireThat(verified,'AGY_FINAL_UNVERIFIED')
    const bodies=agyPublicTurn(user,reply,verified)
    requireThat(bodies,'INVALID_ROW')
    const start=t.events.length
    t.message(user.created_at,'user',bodies.user,{})
    t.message(reply.created_at,'assistant',bodies.assistant,{})
    requireThat(t.events.length===start+2,'AGY_INCOMPLETE_TURN')
    this.candidate=undefined
  }

  result(pendingBytes=0) {
    requireThat(!pendingBytes,'AGY_INCOMPLETE_TURN')
    requireThat(this.user,'AGY_MISSING_USER')
    this.finishTurn()
    this.transcript.finished=true
    // unknownParent marks a known child lacking its required parent in batch.
    // No observed AGY field establishes a child relationship.
    return {...this.transcript.result(),unknownParent:false,parser:undefined}
  }
}
