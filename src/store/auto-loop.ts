import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { approve, normalizeClaim, pendingReviews, reject, review } from '../domain/knowledge.js'
import { Fault, requireThat } from '../domain/records.js'
import { flips, onlyForbids, permission, prohibits } from '../domain/polarity.js'
import { saysTheSame, type VerifiedKnowledge } from '../domain/session-extract.js'
import { AUTO_TASK, currentRules } from '../retrieval/standing-rules.js'
import { home, inside, type Binding } from './bindings.js'
import { withQuery } from './recall-index.js'
import { replaceFile, stage, withFileLock } from './files.js'
import { bare, conflicts, idleProposals, liveProvisional, provisionalBlock, PROVISIONAL_MS, type Provisional } from './provisional.js'
import { withProject } from './project.js'
import { defaultExecHost, loadStoredSessionsForExtraction, runHostExtraction, type ExtractHost, type HostExtractorFn } from './session-extract-bridge.js'
import { sessionStatus, showSession } from './sessions.js'
import { logUsage, readUsage, type HostRun } from './usage-log.js'

// Each host's sessions go only to that host's own model. Other hosts have no extractor yet.
const HOSTS: ExtractHost[] = ['claude','codex']
const INTERVAL_MS = 20 * 3600_000
const FRESH_MS = 3 * 86400_000
// Older sessions teach only how the user works, and only as temporary memory.
const ASK_MS = 14 * 86400_000
type Applied = {wiki_id:string, proposal_id:string, text:string, before?:string, at:string, told:boolean, shown?:number}
// open: only the user can tell whether it is something they took back, so it is never used without an answer.
type Question = {proposal_id:string, asked:boolean, shown?:number, open?:true}
type State = {seen:Record<string,number>, applied:Applied[], questions?:Question[], provisional?:Provisional[], past?:Record<string,boolean>, past_checked?:Record<string,boolean>,
  quick?:string[], quick_wait?:string}

const settings = () => join(home(),'auto.json')
const folder = (b:Binding) => join(home(),'projects',b.project_id)
const file = (b:Binding) => join(folder(b),'auto-state.json')
function load<T>(path:string, empty:T): T {
  try { return JSON.parse(readFileSync(path,'utf8')) } catch { return empty }
}
function save(path:string, value:unknown) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  replaceFile(stage(path,JSON.stringify(value)+'\n'),path)
}
export const state = (b:Binding) => load<State>(file(b),{seen:{},applied:[]})

// Keep JSON authoritative across processes. Never hold this lock across extraction or project I/O.
function updateState(b:Binding, change:(current:State)=>State|undefined, timeout?:number) {
  return withFileLock(file(b),()=>{
    const next=change(state(b))
    if (!next) return false
    save(file(b),next)
    return true
  },timeout)
}

export function autoSettings() {
  let data
  try { data=JSON.parse(readFileSync(settings(),'utf8')) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e
    data={on:false}
  }
  const excluded:string[]=data.excluded ?? [], paused:string[]=data.paused ?? []
  requireThat(typeof data.on==='boolean' && Array.isArray(excluded) &&
    excluded.every(p=>typeof p==='string' && isAbsolute(p)) && Array.isArray(paused),'CONFLICT',3)
  // paused: bindings that only an exclusion stopped. Kept here because an older release rejects unknown sync state fields.
  return {on:data.on as boolean,all_projects:data.all_projects===true,excluded,paused}
}
export const excludedFolder = (path:string,folders=autoSettings().excluded) =>
  folders.some(root=>!relative(root,path) || inside(root,path))
export const autoOn = () => autoSettings().on
export function setAuto(on:boolean,changes:Partial<ReturnType<typeof autoSettings>>={}) {
  const current=autoSettings()
  const next={...current,...changes,on}
  if (JSON.stringify(current)!==JSON.stringify(next)) save(settings(),next)
  return {auto:on,all_projects:next.all_projects,excluded:next.excluded,
    applies_to:next.all_projects?'all projects':'all bound projects',sends:'each host sends its own new sessions to its own model, soon after they go quiet'}
}
function due(b:Binding) {
  if (!autoOn() || excludedFolder(b.root)) return false
  try { return Date.now()-statSync(join(folder(b),'auto-attempt')).mtimeMs>=INTERVAL_MS } catch { return true }
}
export function autoStatus(b?:Binding) {
  const {on,all_projects,excluded}=autoSettings()
  const {applied,provisional}=b ? state(b) : {applied:[],provisional:[]}
  return {auto:on,all_projects,excluded,due:b ? due(b) : false,applied:applied.slice(-20).map(({wiki_id,text,at})=>({wiki_id,text,at})),
    provisional:b ? liveProvisional(b,provisional ?? []).map(({proposal_id,text,said,until})=>({proposal_id,text,said,until})) : []}
}

// Never blocks the session that starts it. A failed run also waits for the next day,
// so a usage limit is not hit again at every start.
export function startAuto(b:Binding, cli:string, hook?:string) {
  try {
    if (process.env.NODE_TEST_CONTEXT || process.env.MOONSHOT_MEMORY_AUTO_CHILD || !due(b)) return false
    mkdirSync(folder(b),{recursive:true,mode:0o700})
    writeFileSync(join(folder(b),'auto-attempt'),new Date().toISOString()+'\n',{mode:0o600})
    spawn(process.execPath,[cli,'auto','run','--json'],{cwd:b.root,detached:true,stdio:'ignore',windowsHide:true,
      env:{...process.env,MOONSHOT_MEMORY_AUTO_CHILD:'1',MOONSHOT_MEMORY_HOOK:hook}}).unref()
    return true
  } catch { return false }
}

// The work card of a session is made soon after it goes quiet, by a process of its own. The same process learns from it.
export function startCard(b:Binding, cli:string, ended=false, hook?:string) {
  try {
    if (process.env.NODE_TEST_CONTEXT || process.env.MOONSHOT_MEMORY_AUTO_CHILD || !autoOn() || excludedFolder(b.root)) return false
    spawn(process.execPath,[cli,'auto','card',...(ended ? ['ended'] : []),'--json'],{cwd:b.root,detached:true,stdio:'ignore',windowsHide:true,
      env:{...process.env,MOONSHOT_MEMORY_AUTO_CHILD:'1',MOONSHOT_MEMORY_HOOK:hook}}).unref()
    return true
  } catch { return false }
}

// Applied without asking only when the user plainly said it, recently. A plain change of a rule counts too:
// the old text is named in the notice, and undo brings it back.
// A goal or plan belongs to one piece of work and goes stale with it. It must not become a standing rule.
const WORK_GOAL = /목표|이번\s*작업|\bgoals?\b|\bobjective\b|\bthis (?:task|sprint|milestone)\b/i
const WORK_PLAN = /작업\s*계획/

const ofOneTask = (item:VerifiedKnowledge) => WORK_GOAL.test([item.claim,...item.evidence_quotes].join('\n'))

export function certain(item:VerifiedKnowledge, now=Date.now()) {
  const age = now-Date.parse(item.source.at ?? '')
  if (item.resembles || ofOneTask(item) || WORK_PLAN.test(item.claim+'\n'+item.evidence_quotes.join('\n')) || !saysTheSame(item)) return false
  // A permission waits for the user however plainly it was said. A plain prohibition takes nothing from them.
  if ([item.claim,...item.evidence_quotes].some(text=>permission(text) && !onlyForbids(text))) return false
  return (item.type==='declared_rule' || (item.type==='correction' && !!item.replaces)) && age>=-3600_000 && age<=FRESH_MS
}

// The model may miss a contradiction, so an opposite statement about mostly the same words waits for the user.
function opposes(b:Binding, claim:string, replaces?:string) {
  return withQuery(b,p=>currentRules(p).rules).some(rule=>rule.id!==replaces && conflicts(claim,rule.text))
}

// A change that takes a prohibition back need not name what it allows: "that rule no longer holds". One that keeps it may
// cover less, "any branch" becoming "main", or something else, "dev into main" becoming "main into dev". So every new wording is asked.
function loosens(b:Binding, item:VerifiedKnowledge) {
  const old = item.replaces && withQuery(b,p=>currentRules(p).rules).find(rule=>rule.id===item.replaces)?.text
  if (!old || !permission(bare(old)) && !prohibits(bare(old)) && !flips(item.claim,bare(old)) && !flips(bare(old),item.claim)) return false
  const plain = (text:string) => normalizeClaim(text).toLowerCase().replace(/[.!。]+$/,'')
  return plain(bare(old))!==plain(item.claim)
}

// In real use none of the first ten questions got an answer, so a question is only for what the user alone can settle: a change
// of an approved rule and a permission. A goal reaches the next session in the work card, and a wording the user did not say
// is not worth a question. Both are left out. Anything else is used as temporary memory.
function unsure(b:Binding, item:VerifiedKnowledge): 'ask'|'use'|'leave' {
  if (ofOneTask(item) || !saysTheSame(item)) return 'leave'
  // Temporary memory never gives permission.
  return item.replaces || item.resembles || [item.claim,...item.evidence_quotes].some(permission) || opposes(b,item.claim) ? 'ask' : 'use'
}
const until = () => new Date(Date.now()+PROVISIONAL_MS).toISOString()
const forget = (b:Binding, s=state(b)) => idleProposals(b,new Set([...(s.questions ?? []).map(q=>q.proposal_id),
  ...(s.provisional ?? []).filter(i=>Date.parse(i.until)>Date.now()).map(i=>i.proposal_id)]))

// Questions from before temporary memory existed, or never answered. The clear ones are used instead of asked.
function adopt(b:Binding) {
  const s = state(b), waiting = s.questions ?? []
  if (!waiting.length) return
  const open = withProject(b,p=>new Map(pendingReviews(p).items.flatMap(i=>{
    const note = p.entries.get(i.proposal_id)?.record
    return note?.kind==='note' && !note.target_id ? [[note.id,note] as const] : []
  })))
  const taken = waiting.filter(q=>!q.open).flatMap(({proposal_id})=>{
    const note = open.get(proposal_id)
    const quote = / \((?:user said|사용자 원문): "([^]*)"\)$/.exec(note?.claim ?? '')?.[1]
    return note && quote && saysTheSame({claim:bare(note.claim),evidence_quotes:[quote]}) && !WORK_GOAL.test(note.claim) && !permission(bare(note.claim)) && !permission(quote) && !opposes(b,bare(note.claim)) ? [{proposal_id,said:saidAt(b,note.event) ?? note.recorded_at,until:until()}] : []
  })
  if (!taken.length) return
  const ids = new Set(taken.map(t=>t.proposal_id))
  updateState(b,current=>({...current,questions:current.questions?.filter(q=>!ids.has(q.proposal_id)),
    provisional:[...(current.provisional ?? []),...taken.filter(t=>current.questions?.some(q=>q.proposal_id===t.proposal_id))].slice(-50)}))
}
function saidAt(b:Binding, event?:{session_id:string,event_id:string}) {
  try { return event && showSession(b,event.session_id,Number(event.event_id.replace('seq-','')),1).events[0]?.observed_at }
  catch { return }
}

// The user agreed to this many calls a day in one project, whatever starts them: a session that ends, the daily run or
// old sessions. Each call is counted before it is made, so one that breaks counts too.
const CALLS_PER_DAY = 12
const calls = (b:Binding, now=Date.now()) => (state(b).quick ?? []).filter(at=>now-Date.parse(at)<86400_000)
const callsLeft = (b:Binding) => CALLS_PER_DAY-calls(b).length
const counted = (b:Binding, execHost:HostExtractorFn = defaultExecHost, requireOn=true):HostExtractorFn => (...args) => {
  if ((requireOn && !autoOn()) || excludedFolder(b.root)) return {ok:false,limit:false,cost_usd:0,text:'',reason:'disabled'}
  const now=Date.now()
  if (!updateState(b,s=>{
    const recent=(s.quick ?? []).filter(at=>now-Date.parse(at)<86400_000)
    return recent.length>=CALLS_PER_DAY ? undefined : {...s,quick:[...recent,new Date(now).toISOString()]}
  })) return {ok:false,limit:true,cost_usd:0,text:''}
  return execHost(...args)
}

// One request holds this much of what the user typed, and one run reads this many sessions. The next run goes on from there.
const PAST_CHARS = 150_000
const PAST_SESSIONS = 100
// Newest first, so an older batch already knows the later statements and cannot bring back what they changed.
// Release 0.1.0 marked every old session as read, also those past the first 100 that it never sent. Its log tells whether
// it reached that limit. The ones it left out are given back once, the others are not sent again.
const RUN_MS = 2*3600_000
function giveBack(b:Binding, host:ExtractHost) {
  const s = state(b)
  if (!s.past?.[host] || s.past_checked?.[host]) return
  const runs = readUsage(b.project_id).flatMap((e):Run[]=>{
    const past = e.type==='run' ? e.hosts.filter(h=>h.host===host && h.past) : []
    // A run that broke later has no counts. It may have reached the limit, and nothing in it is surely done.
    if (e.type==='run' && !e.quick && e.error && !e.hosts.length) return [{at:Date.parse(e.at),sessions:PAST_SESSIONS,broke:true}]
    return past.length && past.every(h=>h.ok) ? [{at:Date.parse(e.at),sessions:past.reduce((n,h)=>n+(h.sessions ?? 0),0),broke:false}] : []
  })
  const left = new Set<string>()
  if (runs.some(r=>r.sessions===PAST_SESSIONS)) {
    // Storing all sessions again, once, made them look newer than they are. Such a word was there before that moment.
    let again = 0
    try { again = statSync(join(folder(b),'screened')).mtimeMs } catch { /* never */ }
    const all = sessionStatus(b).sessions.filter(r=>r.host===host).map(r=>({id:String(r.session_key),words:history(b,String(r.session_key),again)}))
    // The log has the end of a run and how many sessions it sent. While it waited for an answer words may have been added.
    // So each word was surely there, or may have been. Every doubt counts for the session that may be left out: then none
    // is missed, and at worst a few are sent twice.
    // What was stored in one go with the first word of a session was marked with it.
    const marked = new Map<string,Run>()
    for (const run of runs) {
      const then = all.flatMap(({id,words})=>{
        const by = marked.get(id), there = words.filter(w=>maybe(w,run))
        if (!there.some(w=>w.user) || by && !there.some(w=>!sure(w,by,again) && w.stored!==words[0]!.stored)) return []
        const old = there.filter(w=>run.at-w.at>ASK_MS).map(w=>w.at), known = there.filter(w=>sure(w,run,again)).map(w=>w.at)
        const low = known.length ? Math.max(...known) : there[0]!.at
        return old.length && run.at-low>ASK_MS ? [{id,low,high:Math.max(...old),there}] : []
      })
      if (run.sessions===PAST_SESSIONS) for (const x of then) {
        if (then.filter(y=>y!==x && (y.high>x.low || y.high===x.low && y.id>x.id)).length>=PAST_SESSIONS) left.add(x.id)
      }
      if (run.broke) continue
      // It marked every old session that was there. Of those that may have come while it ran, the ones stored first were
      // there, up to the number that it sent.
      then.sort((x,y)=>(x.there[0]!.stored ?? 0)-(y.there[0]!.stored ?? 0)).forEach(({id,there},i)=>{
        const first = there[0]!
        if ((sure(first,run,again) || first.stored!==undefined && i<run.sessions) && run.at-RUN_MS-Math.max(...there.map(w=>w.at))>ASK_MS) marked.set(id,run)
      })
    }
  }
  updateState(b,s=>({...s,seen:Object.fromEntries(Object.entries(s.seen).filter(([id])=>!left.has(id))),past_checked:{...s.past_checked,[host]:true}}))
}
type Run = {at:number, sessions:number, broke:boolean}
type Word = {at:number, user:boolean, stored?:number}
const maybe = (w:Word, run:Run) => w.at<=run.at && (w.stored===undefined || w.stored<=run.at)
const sure = (w:Word, run:Run, again:number) => maybe(w,run) && (w.stored===undefined ? again<=run.at : w.stored<=run.at-RUN_MS)
function history(b:Binding, id:string, again:number) {
  const words: Word[] = []
  for (let from=0;;) {
    const page = showSession(b,id,from,100)
    for (const e of page.events) {
      const stored = Date.parse(e.collected_at)
      words.push({at:Date.parse(e.observed_at),user:e.role==='user' && !!e.body,...(stored>again && {stored})})
    }
    from += page.events.length
    if (!page.more || !page.events.length) return words
  }
}

function learnPast(b:Binding, host:ExtractHost, old:Set<string>, execHost?:HostExtractorFn): HostRun[] {
  const first = state(b), reached: Record<string,number> = {}
  // An earlier release may have read them as new ones. From here on only what this function read counts.
  if (!first.past?.[host]) updateState(b,first=>({...first,past:{...first.past,[host]:true},past_checked:{...first.past_checked,[host]:true},seen:Object.fromEntries(Object.entries(first.seen).filter(([id])=>!old.has(id)))}))
  const sessions = loadStoredSessionsForExtraction(b,{only:host,pick:old,past:true,maxSessions:PAST_SESSIONS},reached).reverse()
  const read = (ids:Iterable<string>) => {
    updateState(b,latest=>({...latest,seen:{...latest.seen,...Object.fromEntries([...ids].map(id=>[id,reached[id] ?? 0]))}}))
  }
  const batches: Set<string>[] = []
  let size = Infinity
  for (const s of sessions) {
    const chars = s.events.reduce((n,e)=>n+(e.role==='user' ? e.body!.length : 0),0)
    if (size+chars>PAST_CHARS) { batches.push(new Set()); size = 0 }
    batches.at(-1)!.add(s.id)
    size += chars
  }
  // Nothing the user said in these, so there is nothing to send.
  const spoken = new Set(sessions.map(s=>s.id))
  read(Object.keys(reached).filter(id=>!spoken.has(id)))
  const runs: HostRun[] = []
  for (const pick of batches) {
    // New sessions matter more. Leave them a call for each host.
    if (callsLeft(b)<=HOSTS.length) break
    const res = runHostExtraction(b,{host,only:host,pick,past:true,forget:forget(b),maxSessions:pick.size,userOnly:true,taskId:AUTO_TASK,execHost})
    if (!res.ok) return [...runs,{...failure(host,res),past:true}]
    const kept = res.proposals.filter(({item})=>unsure(b,item)==='use')
      .map(({proposal_id,item})=>({proposal_id,said:item.source.at ?? new Date().toISOString(),until:until()}))
    updateState(b,latest=>({...latest,provisional:[...(latest.provisional ?? []),...kept].slice(-50)}))
    runs.push({host,ok:true,past:true,sessions:res.sessions,proposed:res.proposals.length,provisional:kept.length,left:res.proposals.length-kept.length,cost_usd:res.cost_usd})
    read(pick)
  }
  return runs
}

// It runs detached with no output, so its result is only visible in the usage log.
export async function runAuto(b:Binding, execHost?:HostExtractorFn) {
  if (excludedFolder(b.root)) return {ran:false,reason:'disabled'}
  try { return await loop(b,execHost) }
  catch (error) {
    logUsage(b.project_id,{type:'run',hosts:[],error:error instanceof Fault ? error.code : 'STORE_ERROR'})
    throw error
  }
}

// A session stored again may now say more. Read it again while its rules can still matter.
function relearn(b:Binding, ids:string[]) {
  if (!ids.length) return
  const changed = new Map<string,number|undefined>(), events = new Map(sessionStatus(b).sessions.map(r=>[String(r.session_key),Number(r.events)]))
  for (const id of ids) {
    const n = events.get(id)
    if (!n) continue
    const at = lastWord(b,id,n)
    changed.set(id,at && Date.now()-Date.parse(at)<=ASK_MS ? undefined : n)
  }
  updateState(b,s=>{
    const seen={...s.seen}
    for (const [id,n] of changed) {
      if (n===undefined) delete seen[id]
      else seen[id]=n
    }
    return {...s,seen}
  })
}

function lockAuto(b:Binding) {
  const lock = join(folder(b),'auto-running')
  mkdirSync(folder(b),{recursive:true,mode:0o700})
  try { if (Date.now()-statSync(lock).mtimeMs>30*60_000) rmSync(lock,{recursive:true,force:true}) } catch { /* no lock */ }
  try { mkdirSync(lock); return () => rmSync(lock,{recursive:true,force:true}) } catch { return }
}

// A refused answer may still have cost something.
const failure = (host:ExtractHost, res:{limit:boolean, cost_usd:number}):HostRun => ({host,ok:false,limit:res.limit,...(res.cost_usd && {cost_usd:res.cost_usd})})

const lastWord = (b:Binding, id:string, events:number) => showSession(b,id,events-1,1).events[0]?.observed_at

function learn(b:Binding, host:ExtractHost, pick:Set<string>, execHost?:HostExtractorFn): HostRun {
  const handled: Record<string,number> = {}
  const res = runHostExtraction(b,{host,only:host,seen:state(b).seen,handled,pick,forget:forget(b),maxSessions:20,userOnly:true,taskId:AUTO_TASK,execHost})
  if (!res.ok) return failure(host,res)
  const applied: Applied[] = [], questions: Question[] = [], provisional: Provisional[] = []
  let left = 0
  for (const {proposal_id,item} of res.proposals) {
    if (!certain(item) || opposes(b,item.claim,item.replaces) || loosens(b,item)) {
      const next = unsure(b,item)
      if (next==='use') provisional.push({proposal_id,said:item.source.at ?? new Date().toISOString(),until:until()})
      else if (next==='ask' && Date.now()-Date.parse(item.source.at ?? '')<=ASK_MS) questions.push({proposal_id,asked:false,...(item.resembles && {open:true as const})})
      else left++
      continue
    }
    try {
      withProject(b,p=>{
        const r = review(p,proposal_id)
        if (r.missing.length) return void left++
        const {wiki_id} = approve(p,proposal_id,r.digest,false,true)
        applied.push({wiki_id,proposal_id,text:r.diff.after,...(r.diff.before && {before:r.diff.before}),at:new Date().toISOString(),told:false})
      })
    } catch (e) {
      if (!(e instanceof Fault && e.code==='CONFLICT')) throw e
      left++
      continue
    }
    // A later proposal may conflict or fail. Preserve notice and undo as soon as the wiki exists.
    const saved=applied.at(-1)
    if(saved?.proposal_id===proposal_id) {
      updateState(b,latest=>({...latest,applied:[...latest.applied,saved].slice(-200)}))
    }
  }
  updateState(b,latest=>({...latest,seen:{...latest.seen,...handled},
    questions:[...(latest.questions ?? []),...questions].slice(-50),
    provisional:[...(latest.provisional ?? []),...provisional].slice(-50)}))
  return {host,ok:true,sessions:res.sessions,proposed:res.proposals.length,applied:applied.length,provisional:provisional.length,asked:questions.length,left,cost_usd:res.cost_usd}
}

// What the user said once must hold in the next session, not a day later. This reads only what is already stored and
// recent enough to become a rule. The daily run collects and reads everything else.
export function learnNew(b:Binding, execHost?:HostExtractorFn) {
  if (!autoOn() || excludedFolder(b.root)) return {ran:false,reason:'disabled'}
  const now = Date.now(), before = state(b)
  if (callsLeft(b)<=0 || (before.quick_wait && Date.parse(before.quick_wait)>now)) return {ran:false,reason:'enough for now'}
  const unlock = lockAuto(b)
  if (!unlock) return {ran:false,reason:'already running'}
  const rest = (hours:number) => updateState(b,s=>({...s,
    quick_wait:hours ? new Date(now+hours*3600_000).toISOString() : undefined}))
  try {
    const hosts: HostRun[] = [], exec = counted(b,execHost)
    for (const host of HOSTS) {
      if (callsLeft(b)<=0) break
      const {seen} = state(b)
      const pick = new Set(sessionStatus(b).sessions.filter(r=>r.host===host && Number(r.events)>(seen[String(r.session_key)] ?? 0))
        .filter(r=>now-Date.parse(lastWord(b,String(r.session_key),Number(r.events)) ?? '')<=FRESH_MS).map(r=>String(r.session_key)))
      if (!pick.size) continue
      const run = learn(b,host,pick,exec)
      if (!run.ok || run.sessions) hosts.push(run)
    }
    if (!hosts.length) return {ran:false,reason:'nothing new'}
    const failed = hosts.find(h=>!h.ok)
    rest(failed ? failed.limit ? 6 : 1 : 0)
    logUsage(b.project_id,{type:'run',quick:true,hosts})
    return {ran:true,hosts}
  } catch (error) {
    // The host may already have been paid for its answer, so the same error must not come back every five minutes.
    rest(1)
    logUsage(b.project_id,{type:'run',quick:true,hosts:[],error:error instanceof Fault ? error.code : 'STORE_ERROR'})
    throw error
  } finally { unlock() }
}

async function loop(b:Binding, execHost?:HostExtractorFn) {
  const unlock = lockAuto(b)
  if (!unlock) return {ran:false,reason:'already running'}
  try {
    // An explicit one-off run can start while background learning is off.
    const requireOn=autoOn() || !!process.env.MOONSHOT_MEMORY_AUTO_CHILD
    // Collection has its own consent. Without it only stored sessions are used.
    let collected = false, stored:number|undefined, unread:string|undefined
    try {
      const {runSync} = await import('../adapters/sessions/sync.js')
      const result = await runSync(b,{},'manual')
      collected = !!result
      stored = result?.stored_sessions
      try {
        const {refreshSessions} = await import('../adapters/sessions/refresh.js')
        relearn(b,await refreshSessions(b))
      } catch (error) { unread = error instanceof Fault ? error.code : 'STORE_ERROR' }
    } catch { /* not enabled for this project */ }
    const hosts:HostRun[] = [], exec = counted(b,execHost,requireOn)
    adopt(b)
    for (const host of HOSTS) {
      giveBack(b,host)
      const {seen,past} = state(b)
      const rows = sessionStatus(b).sessions.filter(r=>r.host===host)
      const unread = rows.filter(r=>Number(r.events)>(seen[String(r.session_key)] ?? 0))
      const old = new Set((past?.[host] ? unread : rows).map(r=>String(r.session_key)).filter(id=>{
        const at = lastWord(b,id,Number(rows.find(r=>r.session_key===id)!.events))
        return !!at && Date.now()-Date.parse(at)>ASK_MS
      }))
      const pick = new Set(unread.map(r=>String(r.session_key)).filter(id=>!old.has(id)))
      if (old.size) {
        const runs = learnPast(b,host,old,exec)
        hosts.push(...runs)
        if (runs.some(r=>!r.ok)) continue
      }
      if (!pick.size || callsLeft(b)<=0) continue
      hosts.push(learn(b,host,pick,exec))
    }
    logUsage(b.project_id,{type:'run',stored,hosts,...(unread && {error:unread})})
    return {ran:true,collected,hosts}
  } finally { unlock() }
}

// An unattended run must not use up what is said only once. Claude Code marks such runs in its environment, and
// byAgent is proof the hook found itself. Without proof an item is retired after three starts, so a user of a host
// that tells nothing is still asked.
export type Reader = 'person'|'maybe'|'nobody'
export function reader(host:string|undefined, byAgent=false, env:NodeJS.ProcessEnv = process.env): Reader {
  if (byAgent) return 'nobody'
  if (host==='qwen' || host==='agy') {
    return env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_CODE_SESSION_ATTENDED==='0' || env.CI ? 'nobody' : 'maybe'
  }
  if (host==='codex') return env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT ? 'nobody' : 'maybe'
  return env.CLAUDE_CODE_SESSION_ATTENDED==='0' || env.CLAUDE_CODE_ENTRYPOINT?.startsWith('sdk-') ? 'nobody' : 'person'
}
const MAYBE_LIMIT = 3
const retire = (who:Reader, shown=0) => who==='person' || shown+1>=MAYBE_LIMIT

// At most two questions at a start, each asked once. No answer means it is neither applied nor asked again.
function questions(b:Binding, s:State, who:Reader) {
  const all = s.questions ?? [], lines: string[] = [], asked = new Set<string>(), gone = new Set<string>()
  if (all.some(q=>!q.asked)) {
    const open = new Map(withProject(b,p=>pendingReviews(p)).items.flatMap(i=>'diff' in i ? [[i.proposal_id,i.diff] as const] : []))
    for (const q of all) {
      if (q.asked || asked.size===2) continue
      const diff = open.get(q.proposal_id)
      if (!diff) { gone.add(q.proposal_id); continue }
      asked.add(q.proposal_id)
      lines.push(`- [${q.proposal_id}] ${diff.after}${diff.before ? ` | would replace: ${diff.before}` : ''}`)
    }
  }
  if (lines.length) lines.unshift('Possible knowledge from earlier sessions, not in effect. After finishing the user\'s request, ask about each in one short, natural question in their language. '+
    'Only after the user answers, run: moonmem answer ID yes, or: moonmem answer ID no. If they do not answer, drop it.')
  return {lines,rest:all.map(q=>gone.has(q.proposal_id) ? {...q,asked:true}
    : asked.has(q.proposal_id) ? {...q,shown:(q.shown ?? 0)+1,asked:retire(who,q.shown)} : q)}
}

export function answer(b:Binding, id:string, reply:string) {
  requireThat(reply==='yes' || reply==='no')
  const s = state(b), hit = [...(s.questions ?? []).filter(q=>q.asked || q.shown),...(s.provisional ?? [])]
    .filter(q=>id.length>=8 && q.proposal_id.startsWith(id))
  requireThat(hit.length===1,'INVALID_REFERENCE')
  const {proposal_id} = hit[0]!
  const result = withProject(b,p=>{
    const {digest} = review(p,proposal_id)
    return reply==='yes' ? approve(p,proposal_id,digest) : reject(p,proposal_id,digest,'사용자가 질문에 아니라고 답했다.')
  })
  updateState(b,s=>({...s,provisional:s.provisional?.filter(i=>i.proposal_id!==proposal_id),
    questions:s.questions?.filter(i=>i.proposal_id!==proposal_id)}))
  logUsage(b.project_id,{type:reply,proposal_id})
  return result
}

// Said once, at the next session start. Nothing is applied silently.
export function autoNews(b:Binding, who:Reader, room=Infinity) {
  try {
    if (who==='nobody') return ''
    const s = state(b), fresh = s.applied.filter(a=>!a.told)
    const ask = questions(b,s,who)
    if (!fresh.length && !ask.lines.length) return ''
    const text = [...(fresh.length ? ['Newly remembered from earlier sessions without asking. In your first reply, tell the user in one short line per item, in their language, '+
      'and that saying "undo" is enough. If they want one undone, run: moonmem undo ID',
      ...fresh.slice(-5).map(a=>`- [${a.wiki_id}] ${a.text}${a.before ? ` | replaces: ${a.before}` : ''}`),
      ...(fresh.length>5 ? [`${fresh.length-5} more: moonmem auto status`] : [])] : []),...ask.lines].join('\n')
    if (Buffer.byteLength(text)>room) return ''
    // If a concurrent notification, approval or undo changed this batch, defer it to the next start.
    const shown=updateState(b,current=>{
      if (JSON.stringify([current.applied,current.questions])!==JSON.stringify([s.applied,s.questions])) return
      return {...current,applied:current.applied.map(a=>a.told ? a : {...a,shown:(a.shown ?? 0)+1,told:retire(who,a.shown)}),questions:ask.rest}
    },0)
    return shown ? text : ''
  } catch { return '' }
}

// Temporary memory gets only the room that everything confirmed has left.
export function autoProvisional(b:Binding, who:Reader, room:number) {
  try { return who==='nobody' ? '' : provisionalBlock(b,state(b).provisional ?? [],room) } catch { return '' }
}

// A rule that another computer of the user applied is not in the state of this one.
function learnedElsewhere(b:Binding, id:string): Applied[] {
  return id.length<8 ? [] : withProject(b,p=>[...p.entries.values()].flatMap(({record:r})=>{
    if (r.kind!=='wiki' || !r.id.startsWith(id) || r.verified[0]!.by!=='moonmem-auto') return []
    const proposal_id = r.refs.find(ref=>ref.relation==='proposal')!.dst
    return p.lookup(proposal_id)?.record.kind==='note' ? [{wiki_id:r.id,proposal_id,text:r.body,at:r.recorded_at,told:true}] : []
  }))
}

export function undoAuto(b:Binding, id:string) {
  const s = state(b), hit = s.applied.filter(a=>id.length>=8 && a.wiki_id.startsWith(id))
  if (!hit.length) hit.push(...learnedElsewhere(b,id))
  if (!hit.length && (s.provisional ?? []).some(i=>id.length>=8 && i.proposal_id.startsWith(id))) return answer(b,id,'no')
  requireThat(hit.length===1,'INVALID_REFERENCE')
  const {wiki_id,proposal_id,text} = hit[0]!
  withProject(b,p=>{
    const ask = p.deleteRecord(wiki_id) as {digest:string}
    p.deleteRecord(wiki_id,ask.digest)
  })
  // Rejected, so the next run does not bring it back.
  withProject(b,p=>reject(p,proposal_id,review(p,proposal_id).digest,'사용자가 자동 적용을 되돌렸다.'))
  updateState(b,s=>({...s,applied:s.applied.filter(a=>a.wiki_id!==wiki_id)}))
  logUsage(b.project_id,{type:'undo',proposal_id})
  return {status:'undone',wiki_id,text}
}
