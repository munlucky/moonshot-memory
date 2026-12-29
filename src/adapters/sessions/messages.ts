import { requireThat } from '../../domain/records.js'
import { localKey, type ParserContext } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import { childKey, fields, identifier, object, text, Transcript, type Event, type Row } from './transcript.js'

export class Messages {
  private readonly transcript:Transcript
  private parentKey?:string
  private hasRow=false
  private child=false
  private unknownParent=false
  constructor(binding:Binding,private host:'claude'|'qwen',private childFile:boolean,seed?:ParserContext,rooted?:()=>boolean) {
    this.transcript=new Transcript(binding,host,seed,rooted)
    if (seed) {
      this.parentKey=seed.parent_session_key
      this.hasRow=true
      this.child=seed.child
      this.unknownParent=seed.unknown_parent
    }
  }

  accept(row:Row) {
    const t=this.transcript, message=object(row.message)
    if (!['summary','user','assistant','tool_result'].includes(String(row.type))) {t.ignored++;return}
    const summary=row.type==='summary'||row.isCompactSummary===true||row.provenance==='summary'
    if (row.isMeta===true || row.isApiErrorMessage===true) {t.ignored++;return}
    t.root(row.cwd)
    const session=identifier(row.sessionId)
    const parent=text(row.parentSessionId)
    const agent=text(row.agentId)??text(row.subagentId)
    const child=this.childFile || row.isSidechain===true || !!parent || !!agent
    const parent_session_id=child?parent??session:undefined
    requireThat(!child || agent || parent && parent!==session,'PARENT_UNKNOWN')
    t.identify(child && parent_session_id===session?childKey(session,agent!):session)
    const pKey=parent_session_id?localKey(t.binding.project_id,this.host,parent_session_id):undefined
    if (pKey && pKey===t.sessionKey) this.unknownParent=true
    if (this.hasRow && this.parentKey!==pKey) this.unknownParent=true
    else if (!this.hasRow) this.parentKey=pKey
    this.hasRow=true
    if (child) this.child=true
    const id=text(row.uuid)
    const task_id=text(row.task_id)
    const links={event_id:id,parent_event_id:text(row.parentUuid),parent_session_id,...(task_id?{task_id}:{})}
    const at=row.timestamp
    const user=row.type==='user'
    // `claude -p` and the SDK are how a program or another agent calls Claude. That prompt is not what the user said.
    const byAgent=/^sdk/.test(text(row.entrypoint)??'')
    const resumed=row.isResume===true || row.provenance==='resume' || row.provenance==='history'
    const quoted=row.isQuote===true || row.provenance==='quote'
    if (!summary && !resumed && !quoted && row.type!=='tool_result') {
      requireThat(user?message.role==='user':message.role==='assistant'||message.role==='model','UNSUPPORTED_ROLE')
    }
    const role:Event['role']=summary?'summary':resumed?'resume':quoted?'quote':
      user && (child||byAgent)?'subagent':user && this.host==='qwen' && row.provenance!=='real_user'?'quote':
      user?'user':'assistant'
    const parts=this.host==='claude'?fields(message.content):fields(message.parts)
    const single=summary?text(row.summary)??text(message.content):text(message.content)
    const pieces: {body?:string,call?:Row,result?:Row}[]=[]
    if (single) pieces.push({body:single})
    for (const part of parts) {
      if (part.thought || part.type==='thinking' || part.type==='redacted_thinking') continue
      if (part.type==='tool_use' || part.functionCall) pieces.push({call:part.functionCall?object(part.functionCall):part})
      else if (part.type==='tool_result' || part.functionResponse)
        pieces.push({result:part.functionResponse?object(part.functionResponse):part})
      else if (row.type!=='tool_result' && (part.type==='text' || this.host==='qwen' && !part.type) && text(part.text))
        pieces.push({body:text(part.text)})
    }
    if (!pieces.length) {
      if (user && !summary && !resumed && !quoted || row.type==='assistant' && message.stop_reason!=='end_turn') {
        t.finished=false
      }
      t.ignored++
      return
    }
    const hasResult=pieces.some(piece=>piece.result) || row.provenance==='tool_result'
    const before=t.events.length
    for (const [i,piece] of pieces.entries()) {
      const origin=i && id?{...links,event_id:id+':'+i}:links
      if (piece.call) t.tool(at,origin,piece.call.name,piece.call.id,'started')
      else if (piece.result) {
        const r=piece.result
        t.tool(at,origin,r.name,r.tool_use_id??r.id,
          r.is_error===true||object(r.response).error?'failed':r.is_error===false?'passed':'unknown')
      } else if (!hasResult && row.type!=='tool_result' && piece.body) t.message(at,role,piece.body,origin)
    }
    const end=row.type==='assistant' && message.stop_reason==='end_turn'
    const noTools=!hasResult && !pieces.some(piece=>piece.call)
    if (this.host==='claude' && !this.child) {
      // Replayed replies cannot close a new turn or reopen an already closed one.
      const reply=end && role==='assistant' && noTools
      if (reply && t.events.length===before) return
      t.finished=reply && t.events.length>before
      return t.finished
    }
    // Keep Claude subagent and Qwen collection semantics independent.
    t.finished=end || this.host==='qwen' && row.type==='assistant' && noTools && pieces.some(piece=>piece.body)
  }

  result(allowEmpty=false) {
    const t=this.transcript
    const result=t.result(allowEmpty)
    const snap=t.snapshot()
    const parser:ParserContext|undefined=snap?{
      version:1,host:this.host,session_key:result.session_key,
      ...(this.parentKey?{parent_session_key:this.parentKey}:{}),
      child:this.child,unknown_parent:this.unknownParent,finished:t.finished,...snap
    }:undefined
    return {...result,child:this.child,unknownParent:this.unknownParent,parser}
  }
}
