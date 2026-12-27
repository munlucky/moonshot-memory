import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { requireThat } from '../domain/records.js'
import { currentRules, pendingCount } from '../retrieval/standing-rules.js'
import { autoSettings, autoStatus, excludedFolder } from '../store/auto-loop.js'
import { korean, tr } from './language.js'
import { home, registeredBindings, type Binding } from '../store/bindings.js'
import { withProject } from '../store/project.js'
import { spoken } from '../store/sessions.js'
import { loadSyncState } from '../adapters/sessions/sync-state.js'
import { withQuery } from '../store/recall-index.js'
import { readNotes, readUsage, type HostRun, type Usage } from '../store/usage-log.js'

const DAY = 86400_000
const sum = (runs:HostRun[], key:'sessions'|'applied'|'asked'|'left'|'cost_usd') => runs.reduce((n,r)=>n+(r[key] ?? 0),0)
const attempt = <T>(read:()=>T) => { try { return read() } catch { return undefined } }

const REASONS:Record<string,string> = {protected:tr('호스트가 가린 입력','hidden by the agent'),private:tr('비공개로 표시된 입력','marked private'),unclassified:tr('글이 없는 입력','without text'),
  oversize:tr('너무 긴 입력','too long'),credential:tr('비밀 값','secret value'),personal:tr('개인정보','personal data')}
const LEFT_OUT:Record<string,string> = {CWD_DELETED_UNKNOWN:tr('폴더가 지워져 어느 프로젝트인지 모름','its folder is gone, so its project is unknown'),SOURCE_CHANGED:tr('같은 대화의 다른 파일과 이어지지 않음','does not continue the other file of its conversation'),
  EVENT_CONFLICT:tr('같은 대화의 다른 파일과 내용이 다름','differs from another file of its conversation'),CONFLICT:tr('저장한 내용과 다름','differs from what is stored'),
  PROJECT_CONFLICT:tr('여러 프로젝트가 섞임','several projects in one'),MIXED_SESSION:tr('여러 대화가 섞임','several conversations in one'),NO_PUBLIC_EVENTS:tr('대화가 없음','no conversation')}
const percent = (part:number, all:number) => all ? Math.floor(part/all*1000)/10 : 100
function tally(items:string[]) {
  const counts:Record<string,number> = {}
  for (const item of items) counts[item] = (counts[item] ?? 0)+1
  return counts
}

function project(binding:Binding, since:number, text:boolean) {
  const all = readUsage(binding.project_id), log = all.filter(e=>Date.parse(e.at)>=since)
  const of = <K extends Usage['type']>(type:K) => log.filter((e):e is Extract<Usage,{type:K}> => e.type===type)
  const runs = of('run'), hosts = runs.flatMap(r=>r.hosts), starts:Record<string,number> = {}
  for (const {host} of of('start')) starts[host] = (starts[host] ?? 0)+1
  const undone = of('undo')
  const status = attempt(()=>autoStatus(binding))
  // Learning right after a session does not collect, so it says nothing about the daily run.
  const last = all.filter(e=>e.type==='run' && !e.quick).at(-1)?.at ?? null
  const failed = of('card').filter(c=>!c.ok).length+runs.filter(r=>r.error).length+hosts.filter(h=>!h.ok).length
  const words = attempt(()=>existsSync(join(home(),'projects',binding.project_id,'sessions')) ? spoken(binding) : undefined)
  const unread = tally(words?.missing.map(m=>m.reason) ?? [])
  // Files the host still has but this project could not take in. They hold what the user said too.
  const uncollected = tally(attempt(()=>Object.values(loadSyncState(binding)?.files ?? {}))?.filter(f=>f.status==='held').map(f=>f.reason ?? 'UNKNOWN') ?? [])
  const signals = [
    ...(words && percent(words.readable,words.said)<95 ? [tr('내 말 중 읽을 수 있는 것 ','of your words can be read: ')+`${percent(words.readable,words.said)}% (${Object.entries(unread).map(([r,n])=>`${REASONS[r] ?? r} ${n}`).join(', ')})`] : []),
    ...(undone.length ? [tr('되돌린 규칙 ','rules undone: ')+undone.length] : []),
    ...(failed ? [tr('실패한 자동 실행 ','failed runs: ')+failed+(hosts.some(h=>h.limit) ? tr(' (사용 한도 포함)',' (a usage limit among them)') : '')] : []),
    // A start after the last run's day begins a new one. An hour later there must be a trace of it.
    ...(status?.due && of('start').some(e=>Date.parse(e.at)<Date.now()-DAY/24 && Date.parse(e.at)>(last ? Date.parse(last)+DAY : 0))
      ? [tr('세션은 시작했는데 자동 실행이 없음','sessions start, but the daily run never happens')] : [])]
  return {project_id:binding.project_id,name:basename(binding.root),root:binding.root,excluded:excludedFolder(binding.root),
    said:words?.said ?? 0,readable:words?.readable ?? 0,by_agents:words?.by_agents ?? 0,unread,unread_items:words?.missing ?? [],uncollected,
    starts,runs:runs.length,failed,last_run:last,sessions_read:sum(hosts,'sessions'),applied:sum(hosts,'applied'),undone:undone.length,
    provisional:status?.provisional.length ?? 0,cards:of('card').filter(c=>c.ok).length,asked:sum(hosts,'asked'),left:sum(hosts,'left'),yes:of('yes').length,no:of('no').length,cost_usd:Number(sum(hosts,'cost_usd').toFixed(2)),
    rules:attempt(()=>withQuery(binding,p=>currentRules(p).rules.length)) ?? null,waiting:attempt(()=>withQuery(binding,pendingCount)) ?? 0,signals,
    ...(text && {provisional_text:status?.provisional.map(i=>`[${i.proposal_id.slice(0,8)}] ${i.text} (~${i.until.slice(0,10)})`) ?? [],applied_text:status?.applied.filter(a=>Date.parse(a.at)>=since).map(a=>a.text) ?? [],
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
  const total = (key:'said'|'readable'|'by_agents'|'applied'|'undone'|'provisional'|'cards'|'asked'|'left'|'yes'|'no'|'runs'|'failed'|'sessions_read') => projects.reduce((n,p)=>n+p[key],0)
  const totals = {said:total('said'),readable:total('readable'),by_agents:total('by_agents'),applied:total('applied'),undone:total('undone'),provisional:total('provisional'),cards:total('cards'),asked:total('asked'),left:total('left'),yes:total('yes'),no:total('no'),
    runs:total('runs'),failed:total('failed'),sessions_read:total('sessions_read'),
    active_days:new Set([...seen].flatMap(id=>readUsage(id).filter(e=>e.type==='start' && Date.parse(e.at)>=since).map(e=>e.at.slice(0,10)))).size}
  if (json) return {days:span,auto:on,all_projects,excluded,totals,notes,projects}
  const ko = korean(), where = (p:typeof projects[number]) => Object.entries(p.starts).map(([h,n])=>h+' '+n).join(', ') || 0
  const day = (at:string|null) => at ? new Date(at).toLocaleString('sv').slice(0,16) : ko ? '없음' : 'never'
  const head = ko ? [
    `최근 ${span}일 · 자동 학습 ${on ? '켜짐' : '꺼짐'} · ${all_projects ? '모든 프로젝트' : '직접 등록한 프로젝트'}${excluded.length ? ` · 제외 ${excluded.length}곳` : ''}`,
    `자동 적용 ${totals.applied}건 중 되돌림 ${totals.undone}건 · 임시 기억 ${totals.provisional}건 · 작업 카드 ${totals.cards}번 · 질문 ${totals.asked}건 (예 ${totals.yes}, 아니오 ${totals.no}) · 쓰지 않은 후보 ${totals.left}건 · 사용한 날 ${totals.active_days}일`,
    `읽을 수 있는 내 말 ${percent(totals.readable,totals.said)}% (${totals.said}개 중 ${totals.readable}개) · 에이전트가 쓴 입력 ${totals.by_agents}개는 배우지 않음`,
    `자동 실행 ${totals.runs}번, 실패 ${totals.failed}건 · 읽은 세션 ${totals.sessions_read}개`
  ] : [
    `Last ${span} days · learning ${on ? 'on' : 'off'} · ${all_projects ? 'all projects' : 'registered projects'}${excluded.length ? ` · ${excluded.length} left out` : ''}`,
    `Rules learned ${totals.applied}, undone ${totals.undone} · temporary ${totals.provisional} · work cards ${totals.cards} · questions ${totals.asked} (yes ${totals.yes}, no ${totals.no}) · left out ${totals.left} · days in use ${totals.active_days}`,
    `Your words that can be read ${percent(totals.readable,totals.said)}% (${totals.readable} of ${totals.said}) · ${totals.by_agents} prompts written by agents are not learned from`,
    `Runs ${totals.runs}, failed ${totals.failed} · sessions read ${totals.sessions_read}`
  ]
  const active = projects.filter(p=>p.runs || p.cards || p.undone || p.yes || p.no || Object.keys(p.starts).length)
  return [
    ...head,
    ...active.flatMap(p=>['',ko ? `${p.name} · 규칙 ${p.rules ?? '확인 불가'}개 · 세션 시작 ${where(p)}` : `${p.name} · rules ${p.rules ?? 'unknown'} · session starts ${where(p)}`,
      ko ? `  적용 ${p.applied}, 되돌림 ${p.undone}, 임시 ${p.provisional}, 카드 ${p.cards}, 질문 ${p.asked}, 쓰지 않음 ${p.left} · 하루 한 번 실행 ${day(p.last_run)}`
        : `  learned ${p.applied}, undone ${p.undone}, temporary ${p.provisional}, cards ${p.cards}, questions ${p.asked}, left out ${p.left} · last daily run ${day(p.last_run)}`,
      ...(p.said ? [ko ? `  읽을 수 있는 내 말 ${percent(p.readable,p.said)}% (${p.said}개 중 ${p.readable}개)` : `  your words that can be read ${percent(p.readable,p.said)}% (${p.readable} of ${p.said})`] : []),
      ...(text ? Object.entries(p.uncollected).map(([reason,n])=>(ko ? `  저장하지 못한 대화 파일 ${n}개: ` : `  conversation files not stored, ${n}: `)+(LEFT_OUT[reason] ?? reason)) : []),
      ...(text ? p.unread_items.map(m=>`  ${ko ? '못 읽음' : 'not readable'}: ${m.at.slice(0,10)} ${m.host} ${REASONS[m.reason] ?? m.reason} · moonmem session show ${m.session_key} --from ${m.seq}`) : []),
      ...(p.waiting ? [ko ? `  에이전트가 남긴 제안 ${p.waiting}건 (적용 안 됨) · 보려면 moonmem review --interactive` : `  proposals by agents, not in effect: ${p.waiting} · moonmem review --interactive`] : []),
      ...p.signals.map(s=>(ko ? '  확인 필요: ' : '  look at: ')+s),
      ...(p.provisional_text ?? []).map(t=>(ko ? '  ? 임시: ' : '  ? temporary: ')+t),...(p.applied_text ?? []).map(t=>'  + '+t),...(p.undone_text ?? []).map(t=>(ko ? '  - 되돌림: ' : '  - undone: ')+t)]),
    ...(projects.length>active.length ? ['',(ko ? '사용 기록 없음 · ' : 'Not used · ')+projects.filter(p=>!active.includes(p)).map(p=>p.name).join(', ')] : []),
    ...(notes.length ? ['',ko ? '사용 중 남긴 말' : 'What you said about it',...notes.map(n=>`  ${n.at.slice(0,10)} ${n.name ?? '-'} · ${n.text}`)] : [])
  ].join('\n')
}
