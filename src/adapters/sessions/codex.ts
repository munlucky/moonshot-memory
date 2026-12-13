import { requireThat } from '../../domain/records.js'
import type { Binding } from '../../store/bindings.js'
import { checkRoot, fields, identifier, object, text, Transcript, type Row } from './transcript.js'

// The host repeats its question and internal routing ID alongside the user's reply.
function replyBody(body:string) {
  if (!body.trimStart().startsWith('<send_user_message_question_reply>')) return body
  const envelope=/^\s*<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>\s*$/.exec(body)
  if (!envelope) return
  try {
    const replies=fields(JSON.parse(envelope[1]!))
    if (replies.length && replies.every(r=>text(r.questionItemId) && text(r.question) && text(r.answer)))
      return replies.map(r=>r.answer).join('\n')
  } catch {
    return
  }
}

// Choose one public message stream per speaker and turn. In a rollout a response_item
// can be a model-input copy of the same turn, including injected context.
export class Codex {
  private readonly transcript:Transcript
  private readonly messages: {order:number,turn:number,rank:number,role:'user'|'assistant',at:unknown,
    body:string,id?:string,parent?:string}[]=[]
  private parent?:string
  private child=false
  private meta=false
  private order=0
  private turn=0
  private readonly positions:number[]=[]
  constructor(binding:Binding) {this.transcript=new Transcript(binding)}

  accept(row:Row) {
    const t=this.transcript, p=object(row.payload), at=row.timestamp
    this.order++
    if (row.type==='session_meta' || row.type==='turn_context') {
      checkRoot(t.binding,p.cwd)
      if (p.runtime_workspace_roots!==undefined) {
        requireThat(Array.isArray(p.runtime_workspace_roots) && p.runtime_workspace_roots.length===1,'PROJECT_UNKNOWN')
        checkRoot(t.binding,p.runtime_workspace_roots[0])
      }
      if (row.type==='turn_context') {requireThat(this.meta,'PROJECT_UNKNOWN');return}
      requireThat(!this.meta,'MIXED_SESSION')
      t.identify(identifier(p.id??p.session_id))
      const sub=object(p.source).subagent
      this.parent=text(object(object(sub).thread_spawn).parent_thread_id)??text(p.parent_session_id)
      this.child=!!sub || !!this.parent
      this.meta=true
      return
    }
    requireThat(this.meta,'PROJECT_UNKNOWN')
    if (row.type==='event_msg' && (p.type==='task_complete'||p.type==='task_started')) {
      if (p.type==='task_started') this.turn++
      t.finished=p.type==='task_complete'
      return
    }
    if (row.type==='event_msg' && (p.type==='user_message'||p.type==='agent_message')) {
      t.finished=false
      this.messages.push({order:this.order,turn:this.turn,rank:2,at,role:p.type==='user_message'?'user':'assistant',
        body:text(p.message)??'',id:text(p.id)})
      return
    }
    const completed=row.type==='event_msg' && p.type==='item_completed'
    if (!completed && row.type!=='response_item') {t.ignored++;return}
    const item=completed?object(p.item):p
    const role=completed ? (item.type==='UserMessage'?'user':item.type==='AgentMessage'?'assistant':undefined)
      : item.type==='message'?item.role:undefined
    if (role==='user'||role==='assistant') {
      t.finished=false
      const body=fields(item.content).filter(c=>['text','Text',role==='user'?'input_text':'output_text'].includes(String(c.type)))
        .map(c=>text(c.text)).filter(Boolean).join('\n')
      this.messages.push({order:this.order,turn:this.turn,at,rank:completed?3:1,role,body,id:text(item.id),
        parent:text(item.parent_id)})
      return
    }
    if (['function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(String(item.type))) {
      t.finished=false
      const result=String(item.type).endsWith('_output')
      const call=text(item.call_id)
      const event_id=text(item.id)??(call?(result?'result:':'call:')+call:undefined)
      const before=t.events.length
      t.tool(at,{event_id,parent_session_id:this.parent},item.name,call,result?
        (item.status==='failed'?'failed':item.status==='completed'?'passed':'unknown'):'started')
      if (t.events.length>before) this.positions.push(this.order)
    } else t.ignored++
  }

  result() {
    const t=this.transcript
    const ranks=Array.from({length:this.turn+1},()=>({user:0,assistant:0}))
    for (const m of this.messages) {
      const rank=ranks[m.turn]!
      rank[m.role]=Math.max(rank[m.role],m.rank)
    }
    for (const m of this.messages) {
      if (m.rank!==ranks[m.turn]![m.role]) {t.ignored++;continue}
      const before=t.events.length
      const role=this.child && m.role==='user'?'subagent':m.role
      const links={event_id:m.id,parent_event_id:m.parent,parent_session_id:this.parent}
      const body=m.role==='user'?replyBody(m.body):m.body
      if (body===undefined) t.add(m.at,role,{...links,visibility:'protected'})
      else t.message(m.at,role,body,links)
      if (t.events.length>before) this.positions.push(m.order)
    }
    const result=t.result()
    const events=result.events.map((event,i)=>({event,order:this.positions[i]!}))
      .sort((a,b)=>a.order-b.order).map(x=>x.event)
    return {...result,events}
  }
}
