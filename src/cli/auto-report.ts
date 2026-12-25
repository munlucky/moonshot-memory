import { basename } from 'node:path'
import { requireThat } from '../domain/records.js'
import { currentRules } from '../retrieval/standing-rules.js'
import { autoSettings, autoStatus, excludedFolder } from '../store/auto-loop.js'
import { registeredBindings, type Binding } from '../store/bindings.js'
import { withProject } from '../store/project.js'
import { withQuery } from '../store/recall-index.js'
import { readNotes, readUsage, type HostRun, type Usage } from '../store/usage-log.js'

const DAY = 86400_000
const sum = (runs:HostRun[], key:'sessions'|'applied'|'asked'|'cost_usd') => runs.reduce((n,r)=>n+(r[key] ?? 0),0)
const attempt = <T>(read:()=>T) => { try { return read() } catch { return undefined } }

function project(binding:Binding, since:number, text:boolean) {
  const all = readUsage(binding.project_id), log = all.filter(e=>Date.parse(e.at)>=since)
  const of = <K extends Usage['type']>(type:K) => log.filter((e):e is Extract<Usage,{type:K}> => e.type===type)
  const runs = of('run'), hosts = runs.flatMap(r=>r.hosts), starts:Record<string,number> = {}
  for (const {host} of of('start')) starts[host] = (starts[host] ?? 0)+1
  const undone = of('undo')
  const status = attempt(()=>autoStatus(binding))
  const last = all.filter(e=>e.type==='run').at(-1)?.at ?? null
  const failed = runs.filter(r=>r.error).length+hosts.filter(h=>!h.ok).length
  const signals = [
    ...(undone.length ? [`되돌린 규칙 ${undone.length}건`] : []),
    ...(failed ? [`실패한 자동 실행 ${failed}건${hosts.some(h=>h.limit) ? ' (사용 한도 포함)' : ''}`] : []),
    // A start after the last run's day begins a new one. An hour later there must be a trace of it.
    ...(status?.due && of('start').some(e=>Date.parse(e.at)<Date.now()-DAY/24 && Date.parse(e.at)>(last ? Date.parse(last)+DAY : 0))
      ? ['세션은 시작했는데 자동 실행이 없음'] : [])]
  return {project_id:binding.project_id,name:basename(binding.root),root:binding.root,excluded:excludedFolder(binding.root),
    starts,runs:runs.length,failed,last_run:last,sessions_read:sum(hosts,'sessions'),applied:sum(hosts,'applied'),undone:undone.length,
    asked:sum(hosts,'asked'),yes:of('yes').length,no:of('no').length,cost_usd:Number(sum(hosts,'cost_usd').toFixed(2)),
    rules:attempt(()=>withQuery(binding,p=>currentRules(p).rules.length)) ?? null,signals,
    ...(text && {applied_text:status?.applied.filter(a=>Date.parse(a.at)>=since).map(a=>a.text) ?? [],
      undone_text:attempt(()=>withProject(binding,p=>undone.flatMap(({proposal_id})=>{
        const note=p.entries.get(proposal_id)?.record
        return note?.kind==='note' ? [note.claim] : []
      }))) ?? []})}
}

export function autoReport({days,text}:{days?:string,text?:boolean}, json?:boolean) {
  const span = days===undefined ? 7 : Number(days)
  requireThat(Number.isInteger(span) && span>0 && span<=3650)
  const since = Date.now()-span*DAY, {on,all_projects,excluded} = autoSettings()
  const seen = new Set<string>(), projects:ReturnType<typeof project>[] = []
  for (const b of registeredBindings()) {
    if (seen.has(b.project_id)) continue
    seen.add(b.project_id)
    projects.push(project(b,since,!!text))
  }
  const notes = readNotes().filter(n=>Date.parse(n.at)>=since)
    .map(n=>({...n,name:projects.find(p=>p.project_id===n.project_id)?.name}))
  const total = (key:'applied'|'undone'|'asked'|'yes'|'no'|'runs'|'failed'|'sessions_read') => projects.reduce((n,p)=>n+p[key],0)
  const totals = {applied:total('applied'),undone:total('undone'),asked:total('asked'),yes:total('yes'),no:total('no'),
    runs:total('runs'),failed:total('failed'),sessions_read:total('sessions_read'),
    active_days:new Set([...seen].flatMap(id=>readUsage(id).filter(e=>e.type==='start' && Date.parse(e.at)>=since).map(e=>e.at.slice(0,10)))).size}
  if (json) return {days:span,auto:on,all_projects,excluded,totals,notes,projects}
  const active = projects.filter(p=>p.runs || p.undone || p.yes || p.no || Object.keys(p.starts).length)
  return [
    `최근 ${span}일 · 자동 수집 ${on ? '켜짐' : '꺼짐'} · ${all_projects ? '모든 프로젝트' : '직접 등록한 프로젝트'}${excluded.length ? ` · 제외 ${excluded.length}곳` : ''}`,
    `자동 적용 ${totals.applied}건 중 되돌림 ${totals.undone}건 · 질문 ${totals.asked}건 (예 ${totals.yes}, 아니오 ${totals.no}) · 사용한 날 ${totals.active_days}일`,
    `자동 실행 ${totals.runs}번, 실패 ${totals.failed}건 · 읽은 세션 ${totals.sessions_read}개`,
    ...active.flatMap(p=>['',`${p.name} · 규칙 ${p.rules ?? '확인 불가'}개 · 세션 시작 ${Object.entries(p.starts).map(([h,n])=>h+' '+n).join(', ') || 0}`,
      `  적용 ${p.applied}, 되돌림 ${p.undone}, 질문 ${p.asked} · 마지막 실행 ${p.last_run ? new Date(p.last_run).toLocaleString('sv').slice(0,16) : '없음'}`,
      ...p.signals.map(s=>'  확인 필요: '+s),
      ...(p.applied_text ?? []).map(t=>'  + '+t),...(p.undone_text ?? []).map(t=>'  - 되돌림: '+t)]),
    ...(projects.length>active.length ? ['',`사용 기록 없음 · ${projects.filter(p=>!active.includes(p)).map(p=>p.name).join(', ')}`] : []),
    ...(notes.length ? ['','사용 중 남긴 말',...notes.map(n=>`  ${n.at.slice(0,10)} ${n.name ?? '-'} · ${n.text}`)] : [])
  ].join('\n')
}
