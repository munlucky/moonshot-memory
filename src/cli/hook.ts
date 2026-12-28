import { schedulePreparation } from '../store/schedule-preparation.js'
import { timing, type Timing } from '../diagnostics/timing.js'
import { KEEP_GOALS, headIds, openWork } from '../domain/handoffs.js'
import { HOOK_LIMITS, formatHookContext } from '../domain/session-extract.js'
import { prepareRules, ruleBlock } from '../retrieval/standing-rules.js'
import { autoNews, autoProvisional, excludedFolder, reader, startAuto, startCard, state, type Reader } from '../store/auto-loop.js'
import { current, type Binding } from '../store/bindings.js'
import { appendPersonal } from '../store/everywhere.js'
import { withBatchQuery } from '../store/recall-index.js'
import { nextWarning, remoteConfig, remoteNote, startRemote } from '../store/remote-config.js'
import { logUsage } from '../store/usage-log.js'
import { cardBlock, loadCards, placeCards, RECENT_MS, remoteCards } from '../store/work-card.js'
import { hookBinding } from './auto-project.js'
import { commandHint } from './help.js'
import { agyFolder, byAgent, hookInput } from './hook-input.js'
import { prepared, publish, knownTargets, target, type Target } from './prepared.js'

async function render(binding:Binding, host:string|undefined, who:Reader, cli:string, trace?:Timing,
    expires?:(at:number)=>void, hint=who==='nobody' ? '' : commandHint(cli)) {
  const human=who!=='nobody'
  const placed=host && human ? placeCards(binding,binding.root) : undefined
  placed?.catch(()=>{})
  const {rules:{body,side,count,lessons},open}=await withBatchQuery(binding,async p=>{
    await Promise.all([prepareRules(p),p.prefetch(headIds(p))])
  },p=>({rules:ruleBlock(p),open:openWork(p,undefined,undefined,host==='qwen',expires)}),trace)
  const bullets=(side ?? body).split(/\r?\n/).filter(l=>l.startsWith('- '))
  const work=[human && KEEP_GOALS,host && remoteNote(human && !expires),hint,open].filter(Boolean).join('\n\n')
  const limit=host==='qwen' ? 'claude' : host==='agy' ? 'codex' : host
  const budget=limit==='claude' || limit==='codex' ? HOOK_LIMITS[limit] : Infinity
  const room=budget-Buffer.byteLength(work)-(work ? 3 : 1)
  const known=[work,formatHookContext(bullets.slice(0,count),bullets.slice(count),room)].filter(Boolean).join('\n\n')
  const newsRoom=budget-Buffer.byteLength(known)-(known ? 3 : 1)
  const project=host && !expires ? [known,autoNews(binding,who,newsRoom)].filter(Boolean).join('\n\n') : known
  let text=appendPersonal(project,budget-1)
  if (host && human) {
    const left=()=>budget-Buffer.byteLength(text)-3
    const card=cardBlock(binding,binding.root,left(),undefined,placed)
    text=[text,await (expires ? card : card.catch(()=>''))].filter(Boolean).join('\n\n')
    text=[text,autoProvisional(binding,who,left())].filter(Boolean).join('\n\n')
  }
  return {count,lessons,text}
}

// The worker never enrolls a folder, claims a notice, logs a start or spawns another worker.
export async function prepare(host:string, who:Reader, cli:string) {
  return prepareOne(current(),target(host,who,cli),cli)
}

async function prepareOne(binding:Binding,t:Target,cli:string) {
  const {host,who}=t
  await publish(binding,t,cli,async (at,expires)=>{
    if (excludedFolder(binding.root)) return
    if (who!=='nobody') {
      const {applied,questions,provisional}=state(binding)
      if (applied.some(a=>!a.told) || questions?.some(q=>!q.asked)) return
      for (const item of provisional ?? []) expires(Date.parse(item.until))
      for (const card of [...loadCards(binding).cards,...remoteCards(binding)]) expires(Date.parse(card.at)+RECENT_MS+1)
      const remote=remoteConfig()
      if (remote?.on && remote.error) {
        const next=nextWarning(remote.error)
        if (next<=at) return
        expires(next)
      }
    }
    return (await render(binding,host,who,cli,undefined,expires,t.hint ? commandHint(cli,'') : '')).text
  })
}

// Runs after a one-shot child has finished all work. No session process changes its environment.
export async function prepareKnown(cli:string, requested?:string) {
  const binding=current(), previous=process.env.MOONSHOT_MEMORY_STRICT_RECALL
  let targets:Target[]=[]
  try { targets=knownTargets(binding) } catch { /* first start */ }
  if (requested) {
    const t:Target=JSON.parse(requested)
    if (['claude','codex','agy','qwen'].includes(t.host) && ['person','maybe','nobody'].includes(t.who) &&
        typeof t.hint==='boolean' && typeof t.strict==='boolean' &&
        !targets.some(x=>JSON.stringify(x)===requested)) targets.unshift(t)
  }
  try {
    for (const t of targets) {
      process.env.MOONSHOT_MEMORY_STRICT_RECALL=t.strict ? '1' : '0'
      try { await prepareOne(binding,t,cli) } catch { /* one failed variant must not prevent another */ }
    }
  } finally {
    if (previous===undefined) delete process.env.MOONSHOT_MEMORY_STRICT_RECALL
    else process.env.MOONSHOT_MEMORY_STRICT_RECALL=previous
  }
}

export async function runHook(host?:string, json?:boolean, outer?:Timing) {
  const trace=outer ?? timing('cli','hook-context')
  const given=host==='agy' || host==='codex' ? await hookInput() : {}
  if (host==='agy') {
    const folder=agyFolder(given)
    if (!folder) return {}
    process.chdir(folder)
  }
  const binding=trace.measure('binding',()=>host ? hookBinding() : current())
  const who=host ? reader(host,byAgent(host,given)) : 'nobody'
  const cli=process.argv[1]!
  const cacheable=host && !json && ['claude','codex','qwen','agy'].includes(host)
  const variant=cacheable ? target(host,who,cli) : undefined
  const hit=variant ? prepared(binding,variant.host,who,cli,variant) : undefined
  const result=hit===undefined ? await render(binding,host,who,cli,trace) : {text:hit}
  const {text}=result
  if (host) {
    if (who!=='nobody') logUsage(binding.project_id,{type:'start',host})
    const request=variant && JSON.stringify(variant)
    const local=startAuto(binding,cli,request) || startCard(binding,cli,false,request)
    const remote=startRemote(binding,cli,undefined,request)
    if (request && !local && !remote) schedulePreparation(binding,cli,request)
  }
  if (!outer) trace.finish('ok')
  if (host==='qwen') return text ? {hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:text}} : undefined
  if (host==='agy') return text ? {injectSteps:[{systemMessage:{systemMessage:text}}]} : {}
  return json ? result : text
}
