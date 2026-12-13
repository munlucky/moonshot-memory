import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { Fault, inputDigest, requireThat, uuid } from '../../domain/records.js'
import { clearText, task, type SessionBatch } from '../../domain/session.js'
import { current, type Binding } from '../../store/bindings.js'
import { derive, evidence } from '../../store/episodes.js'
import { stamp } from '../../store/recall-catalog.js'
import { transaction } from '../../store/session-index.js'
import { importSession, storeSession } from '../../store/sessions.js'
import { readSource } from './read.js'

const integer=z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative())
const options=z.union([
  z.strictObject({boundary:z.enum(['switch','end','idle']),task:task.refine(clearText),
    from:integer,ids:z.array(uuid).min(1).max(12)}),
  z.strictObject({interval:integer.pipe(z.number().min(1).max(3600)),
    cycles:integer.pipe(z.number().min(2).max(86400))}),
  z.strictObject({})
])

// No daemon or implicit discovery. Consent ends with this process and file identity.
export async function syncSource(binding:Binding,host:SessionBatch['host'],source:string,raw:object,apply?:string) {
  const parsed=options.safeParse(Object.fromEntries(Object.entries(raw).filter(([,v])=>v!==undefined)))
  requireThat(parsed.success)
  const config=parsed.data
  const path=resolve(source)
  const first=await readSource(binding,host,source)
  requireThat(first.batch.cursor.format==='jsonl','UNSUPPORTED_FORMAT')
  requireThat(first.report.terminal_turn,'INCOMPLETE_TURN',3)
  const checks='boundary' in config ?
    transaction(binding,false,p=>config.ids.map(id=>evidence(p,config.task,id))) : []
  const scope=inputDigest('session sync',[config,path,first.mark,first.sourceDigest,checks])
  const plan=importSession(binding,first.batch,scope)
  const total=plan.existing+plan.added
  if ('boundary' in config) {
    requireThat(config.from<total && first.batch.events.slice(config.from).every(e=>!e.task_id || e.task_id===config.task))
  }
  if (apply===undefined) return {...first.report,...plan,config}
  requireThat(plan.digest===apply,'CONFLICT',3)
  importSession(binding,first.batch,scope,apply)
  if ('boundary' in config) {
    const input={ranges:[{session_key:plan.session_key,first_seq:config.from,last_seq:total-1}],evidence_ids:config.ids}
    try {
      const preview=derive(binding,config.task,input)
      const result=derive(binding,config.task,input,preview.digest)
      return {status:'stored',session_key:plan.session_key,added:plan.added,boundary:config.boundary,derivation:result}
    } catch (error) {
      throw new Fault(error instanceof Fault?'DERIVE_'+error.code:'DERIVE_FAILED',4,plan.session_key)
    }
  }
  let added=plan.added,deferred=0,previous=first,observed=first.mark
  if ('cycles' in config) for(let n=1;n<config.cycles;n++) {
    await wait(config.interval*1000)
    const live=current()
    requireThat(live.binding_id===binding.binding_id && live.project_id===binding.project_id &&
      live.root===binding.root,'UNBOUND',3)
    if (stamp(path)===observed) continue
    const next=await readSource(binding,host,path,{bytes:previous.report.source_bytes,digest:previous.sourceDigest})
    requireThat(next.fileId===first.fileId &&
      next.batch.session_id===first.batch.session_id,'SOURCE_CHANGED',3)
    observed=next.mark
    if (!next.report.terminal_turn) {deferred++;continue}
    const start=previous.batch.events.length
    requireThat(inputDigest('prefix',next.batch.events.slice(0,start))===inputDigest('prefix',previous.batch.events),
      'SOURCE_CHANGED',3)
    if (next.batch.events.length===start) continue
    const saved=storeSession(binding,{...next.batch,start,previous:previous.batch.cursor.fingerprint,
      events:next.batch.events.slice(start)})
    requireThat(saved.status==='stored','EXCLUDED',3)
    added+=saved.added
    previous=next
  }
  return {status:'stored',host,session_key:plan.session_key,added,deferred}
}
