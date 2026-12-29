import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Fault, requireThat } from '../../domain/records.js'
import { localKey, type ParserContext } from '../../domain/session.js'
import { inside, normalizeAttributionPath, type Binding } from '../../store/bindings.js'
import { fields, identifier, matchesBindingRoot, object, text, Transcript, type Row } from './transcript.js'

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
// `codex exec` and other programs start sessions too. Their prompt is not what the user said.
// Codex marks a session a person opened since 0.142. Older files have no mark, so they stay the user's.
export function startedByProgram(meta:unknown):boolean {
  const p=object(meta)
  if (object(p.source).subagent || p.source==='exec') return true
  const version=/^(\d+)\.(\d+)\./.exec(text(p.cli_version)??'')
  const marks=!!version && (Number(version[1])>0 || Number(version[2])>=142)
  return p.thread_source===undefined ? marks : p.thread_source!=='user'
}

export class Codex {
  private readonly transcript:Transcript
  private readonly messages: {order:number,turn:number,rank:number,role:'user'|'assistant',at:unknown,
    body:string,id?:string,parent?:string,task_id?:string}[]=[]
  private parent?:string
  private parentKey?:string
  private child=false
  private byAgent=false
  private meta=false
  private order=0
  private turn=0
  private pendingTurn?:{id?:string}|'gap'
  private baseTurn?:number
  private baseTurnRanks={user:0,assistant:0}
  private readonly positions:number[]=[]
  constructor(binding:Binding,seed?:ParserContext,private accepted?:ReadonlySet<string>,rooted?:()=>boolean) {
    this.transcript=new Transcript(binding,'codex',seed,rooted)
    if (seed) {
      this.meta=true
      this.parentKey=seed.parent_session_key
      this.child=seed.child
      this.turn=seed.turn??0
      this.baseTurn=this.turn
      this.baseTurnRanks=seed.turn_ranks?{...seed.turn_ranks}:{user:0,assistant:0}
    }
  }

  accept(row:Row) {
    const t=this.transcript, p=object(row.payload), at=row.timestamp
    this.order++
    if (row.type==='session_meta' || row.type==='turn_context') {
      const roots=p.runtime_workspace_roots
      const cwd=t.root(p.cwd,row.type==='session_meta'?object(p.git).commit_hash:undefined,this.accepted)
      if (roots!==undefined) {
        requireThat(Array.isArray(roots) && roots.length>0,'PROJECT_UNKNOWN')
        if (roots.length===1) {
          const singleRoot=text(roots[0])
          requireThat(singleRoot && isAbsolute(singleRoot),'PROJECT_UNKNOWN')
          requireThat(matchesBindingRoot(cwd,singleRoot),'PROJECT_CONFLICT')
        } else {
          requireThat(roots.some(root=>{
            if (typeof root!=='string' || !isAbsolute(root)) return false
            if (matchesBindingRoot(cwd,root)) return true
            try {
              return inside(realpathSync.native(root),normalizeAttributionPath(cwd))
            } catch {return false}
          }),'PROJECT_CONFLICT')
        }
      }
      if (row.type==='turn_context') {requireThat(this.meta,'PROJECT_UNKNOWN');return}
      requireThat(!this.meta,'MIXED_SESSION')
      // Codex continues a long session in a second file with the same ID. It holds only the new part, so it is kept as its own session.
      const from=object(p.history_base).end_ordinal_exclusive
      t.identify(identifier(p.id??p.session_id)+(Number.isSafeInteger(from) ? '@'+from : ''))
      const sub=object(p.source).subagent
      this.parent=text(object(object(sub).thread_spawn).parent_thread_id)??text(p.parent_session_id)
      this.parentKey=this.parent?localKey(t.binding.project_id,'codex',this.parent):undefined
      this.child=!!sub || !!this.parent
      // A subagent is already known as a child, and the snapshot keeps that.
      this.byAgent=!this.child && startedByProgram(p)
      this.meta=true
      return
    }
    requireThat(this.meta,'PROJECT_UNKNOWN')
    // An interrupted turn is over too. Without this one interruption at the end hides the whole session.
    if (row.type==='event_msg' && (p.type==='task_complete'||p.type==='turn_aborted'||p.type==='task_started')) {
      const raw=p.turn_id??row.turn_id
      const id=raw===undefined?undefined:identifier(raw)
      if (p.turn_id!==undefined && row.turn_id!==undefined)
        requireThat(p.turn_id===row.turn_id,'INVALID_ROW')
      if (p.type==='task_started') {
        this.turn++
        // Continue validating later rows, but never certify past an unclosed
        // start. An anonymous start is still distinct from no pending turn.
        this.pendingTurn=this.pendingTurn?'gap':{id}
      } else if (this.pendingTurn==='gap' || id!==this.pendingTurn?.id) {
        // A delayed completion belongs to its own turn. Leave the current
        // turn open until its matching signal, even during incremental replay.
        t.ignored++
        return
      }
      t.finished=p.type!=='task_started'
      if (t.finished) this.pendingTurn=undefined
      return t.finished
    }
    if (row.type==='event_msg' && (p.type==='user_message'||p.type==='agent_message')) {
      t.finished=false
      const task_id=text(p.task_id)??text(row.task_id)
      this.messages.push({order:this.order,turn:this.turn,rank:2,at,role:p.type==='user_message'?'user':'assistant',
        body:text(p.message)??'',id:text(p.id),...(task_id?{task_id}:{})})
      return
    }
    const completed=row.type==='event_msg' && p.type==='item_completed'
    if (!completed && row.type!=='response_item') {t.ignored++;return}
    const item=completed?object(p.item):p
    const task_id=text(item.task_id)??text(p.task_id)??text(row.task_id)
    const role=completed ? (item.type==='UserMessage'?'user':item.type==='AgentMessage'?'assistant':undefined)
      : item.type==='message'?item.role:undefined
    if (role==='user'||role==='assistant') {
      const body=fields(item.content).filter(c=>['text','Text',role==='user'?'input_text':'output_text'].includes(String(c.type)))
        .map(c=>text(c.text)).filter(Boolean).join('\n')
      // The host writes this notice after an interruption. The user did not say it.
      if (!completed && role==='user' && /^\s*<turn_aborted>[\s\S]*<\/turn_aborted>\s*$/.test(body)) {t.ignored++;return}
      t.finished=false
      this.messages.push({order:this.order,turn:this.turn,at,rank:completed?3:1,role,body,id:text(item.id),
        parent:text(item.parent_id),...(task_id?{task_id}:{})})
      return
    }
    if (['function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(String(item.type))) {
      t.finished=false
      const result=String(item.type).endsWith('_output')
      const call=text(item.call_id)
      const event_id=text(item.id)??(call?(result?'result:':'call:')+call:undefined)
      const before=t.events.length
      const parentLinks=this.parent?{parent_session_id:this.parent}:this.parentKey?{parent_session_key:this.parentKey}:{}
      t.tool(at,{event_id,...parentLinks,...(task_id?{task_id}:{})},item.name,call,result?
        (item.status==='failed'?'failed':item.status==='completed'?'passed':'unknown'):'started')
      if (t.events.length>before) this.positions.push(this.order)
    } else t.ignored++
  }

  result(allowEmpty=false) {
    const t=this.transcript
    const ranks=new Map<number,{user:number,assistant:number}>()
    if (this.baseTurn!==undefined) ranks.set(this.baseTurn,{...this.baseTurnRanks})
    for (const m of this.messages) {
      let rank=ranks.get(m.turn)
      if (!rank) {rank={user:0,assistant:0};ranks.set(m.turn,rank)}
      if (this.baseTurn!==undefined && m.turn===this.baseTurn &&
          this.baseTurnRanks[m.role]>0 && m.rank>this.baseTurnRanks[m.role]) {
        throw new Fault('RECONCILE_REQUIRED',3)
      }
      rank[m.role]=Math.max(rank[m.role],m.rank)
    }
    const parentLinks=this.parent?{parent_session_id:this.parent}:this.parentKey?{parent_session_key:this.parentKey}:{}
    const oldPositions = this.positions.slice()
    for (const m of this.messages) {
      if (m.rank!==ranks.get(m.turn)![m.role]) {t.ignored++;continue}
      const before=t.events.length
      const role=(this.child||this.byAgent) && m.role==='user'?'subagent':m.role
      const links={event_id:m.id,parent_event_id:m.parent,...parentLinks,...(m.task_id?{task_id:m.task_id}:{})}
      const body=m.role==='user'?replyBody(m.body):m.body
      if (body===undefined) t.add(m.at,role,{...links,visibility:'protected'})
      else t.message(m.at,role,body,links)
      if (t.events.length>before) oldPositions.push(m.order)
      for (let i=before;i<t.events.length;i++) this.positions.push(m.order)
    }
    const result=t.result(allowEmpty)
    const events=result.events.map((event,i)=>({event,order:this.positions[i]!}))
      .sort((a,b)=>a.order-b.order).map(x=>x.event)
    // Keep an exact replay order for copies saved before split messages got one position per part.
    if (oldPositions.length!==this.positions.length) {
      const prior = result.events.map((event,i)=>({event,order:oldPositions[i]!})).sort((a,b)=>a.order-b.order)
      prior.forEach(({event},i)=>{ event.legacy_index=i })
    }
    const unknownParent=this.child && !this.parent && !this.parentKey
    const snap=t.snapshot()
    const currentRanks=ranks.get(this.turn)??{user:0,assistant:0}
    // The snapshot cannot say who started the run, so such a file is always read from its first line.
    const parser:ParserContext|undefined=snap && !this.byAgent?{
      version:1,host:'codex',session_key:result.session_key,
      ...(this.parentKey?{parent_session_key:this.parentKey}:{}),
      child:this.child,unknown_parent:unknownParent,finished:t.finished,
      turn:this.turn,turn_ranks:currentRanks,...snap
    }:undefined
    return {...result,events,unknownParent,parser}
  }
}
