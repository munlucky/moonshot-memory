import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { approve, compareClaims, reject, review } from '../domain/knowledge.js'
import { requireThat } from '../domain/records.js'
import type { VerifiedKnowledge } from '../domain/session-extract.js'
import { currentRules } from '../retrieval/standing-rules.js'
import { home, type Binding } from './bindings.js'
import { withQuery } from './recall-index.js'
import { stage } from './files.js'
import { withProject } from './project.js'
import { runHostExtraction, type ExtractHost, type HostExtractorFn } from './session-extract-bridge.js'
import { sessionStatus } from './sessions.js'

// Each host's sessions go only to that host's own model. Other hosts have no extractor yet.
const HOSTS: ExtractHost[] = ['claude','codex']
const INTERVAL_MS = 20 * 3600_000
const FRESH_MS = 3 * 86400_000
type Applied = {wiki_id:string, proposal_id:string, text:string, at:string, told:boolean}
type State = {seen:Record<string,number>, applied:Applied[]}

const settings = () => join(home(),'auto.json')
const folder = (b:Binding) => join(home(),'projects',b.project_id)
const file = (b:Binding) => join(folder(b),'auto-state.json')
function load<T>(path:string, empty:T): T {
  try { return JSON.parse(readFileSync(path,'utf8')) } catch { return empty }
}
function save(path:string, value:unknown) {
  mkdirSync(dirname(path),{recursive:true,mode:0o700})
  renameSync(stage(path,JSON.stringify(value)+'\n'),path)
}
const state = (b:Binding) => load<State>(file(b),{seen:{},applied:[]})

export const autoOn = () => load<{on?:boolean}>(settings(),{}).on===true
export function setAuto(on:boolean) {
  save(settings(),{on})
  return {auto:on,applies_to:'all bound projects',sends:'each host sends its own new sessions to its own model, about once a day'}
}
function due(b:Binding) {
  if (!autoOn()) return false
  try { return Date.now()-statSync(join(folder(b),'auto-attempt')).mtimeMs>=INTERVAL_MS } catch { return true }
}
export function autoStatus(b:Binding) {
  const {applied} = state(b)
  return {auto:autoOn(),due:due(b),applied:applied.slice(-20).map(({wiki_id,text,at})=>({wiki_id,text,at}))}
}

// Never blocks the session that starts it. A failed run also waits for the next day,
// so a usage limit is not hit again at every start.
export function startAuto(b:Binding, cli:string) {
  try {
    if (process.env.NODE_TEST_CONTEXT || process.env.MOONSHOT_MEMORY_AUTO_CHILD || !due(b)) return false
    mkdirSync(folder(b),{recursive:true,mode:0o700})
    writeFileSync(join(folder(b),'auto-attempt'),new Date().toISOString()+'\n',{mode:0o600})
    spawn(process.execPath,[cli,'auto','run','--json'],{cwd:b.root,detached:true,stdio:'ignore',windowsHide:true,
      env:{...process.env,MOONSHOT_MEMORY_AUTO_CHILD:'1'}}).unref()
    return true
  } catch { return false }
}

// Applied without asking only when the user plainly declared it, recently, and nothing else is affected.
export function certain(item:VerifiedKnowledge, now=Date.now()) {
  const age = now-Date.parse(item.source.at ?? '')
  return item.type==='declared_rule' && !item.replaces && age>=-3600_000 && age<=FRESH_MS
}

// The model may miss a contradiction, so an opposite statement about mostly the same words waits
// for the user. Compare the rules themselves, without the quotes and reasons stored after them.
const bare = (text:string) => text.replace(/ \((?:user said|사용자 원문|reason|이유): [^]*\)$/,'')
function opposes(b:Binding, claim:string) {
  return withQuery(b,p=>currentRules(p).rules).some(rule=>{
    const c = compareClaims(claim,bare(rule.text))
    return c?.relation==='conflicting' && c.score>=0.6
  })
}

export async function runAuto(b:Binding, execHost?:HostExtractorFn) {
  const lock = join(folder(b),'auto-running')
  mkdirSync(folder(b),{recursive:true,mode:0o700})
  try { if (Date.now()-statSync(lock).mtimeMs>30*60_000) rmSync(lock,{recursive:true,force:true}) } catch { /* no lock */ }
  try { mkdirSync(lock) } catch { return {ran:false,reason:'already running'} }
  try {
    // Collection has its own consent. Without it only stored sessions are used.
    let collected = false
    try {
      const {runSync} = await import('../adapters/sessions/sync.js')
      collected = !!await runSync(b,{},'manual')
    } catch { /* not enabled for this project */ }
    const hosts = []
    for (const host of HOSTS) {
      const {seen} = state(b)
      const rows = sessionStatus(b).sessions.filter(r=>r.host===host)
      const now = Object.fromEntries(rows.map(r=>[String(r.session_key),Number(r.events)]))
      if (!Object.entries(now).some(([key,n])=>n>(seen[key] ?? 0))) continue
      const res = runHostExtraction(b,{host,only:host,seen,maxSessions:20,taskId:'auto',execHost})
      if (!res.ok) { hosts.push({host,ok:false,limit:res.limit}); continue }
      const applied: Applied[] = []
      for (const {proposal_id,item} of res.proposals) {
        if (!certain(item) || opposes(b,item.claim)) continue
        withProject(b,p=>{
          const r = review(p,proposal_id)
          if (r.missing.length || r.diff.before) return
          const {wiki_id} = approve(p,proposal_id,r.digest)
          applied.push({wiki_id,proposal_id,text:r.diff.after,at:new Date().toISOString(),told:false})
        })
      }
      const latest = state(b)
      save(file(b),{seen:{...latest.seen,...now},applied:[...latest.applied,...applied].slice(-200)})
      hosts.push({host,ok:true,sessions:res.sessions,proposed:res.proposals.length,applied:applied.length,cost_usd:res.cost_usd})
    }
    return {ran:true,collected,hosts}
  } finally { rmSync(lock,{recursive:true,force:true}) }
}

// Said once, at the next session start. Nothing is applied silently.
export function autoNews(b:Binding) {
  try {
    const s = state(b), fresh = s.applied.filter(a=>!a.told)
    if (!fresh.length) return ''
    save(file(b),{...s,applied:s.applied.map(a=>({...a,told:true}))})
    return ['Newly remembered from earlier sessions without asking. In your first reply, tell the user in one short line per item, in their language, '+
      'and that saying "undo" is enough. If they want one undone, run: moonmem undo ID',
      ...fresh.slice(-5).map(a=>`- [${a.wiki_id}] ${a.text}`),
      ...(fresh.length>5 ? [`${fresh.length-5} more: moonmem auto status`] : [])].join('\n')
  } catch { return '' }
}

export function undoAuto(b:Binding, id:string) {
  const s = state(b), hit = s.applied.filter(a=>id.length>=8 && a.wiki_id.startsWith(id))
  requireThat(hit.length===1,'INVALID_REFERENCE')
  const {wiki_id,proposal_id,text} = hit[0]!
  withProject(b,p=>{
    const ask = p.deleteRecord(wiki_id) as {digest:string}
    p.deleteRecord(wiki_id,ask.digest)
  })
  // Rejected, so the next run does not bring it back.
  withProject(b,p=>reject(p,proposal_id,review(p,proposal_id).digest,'사용자가 자동 적용을 되돌렸다.'))
  save(file(b),{...s,applied:s.applied.filter(a=>a.wiki_id!==wiki_id)})
  return {status:'undone',wiki_id,text}
}
