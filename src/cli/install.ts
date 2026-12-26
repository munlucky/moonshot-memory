import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { onboardingRoots } from '../adapters/sessions/onboarding-scope.js'
import { scheduleSync, scheduledTarget } from '../adapters/sessions/schedule.js'
import { loadSyncState } from '../adapters/sessions/sync-state.js'
import { Fault, requireThat } from '../domain/records.js'
import { autoSettings, excludedFolder, setAuto } from '../store/auto-loop.js'
import { home, registeredBindings, type Binding } from '../store/bindings.js'
import { checkout, enroll } from './auto-project.js'
import { tr } from './language.js'
import { applyRemoval, planRemoval } from './remove.js'
import { CODEX_APPROVAL, detectHosts, parseYesNo, setup, type OnboardingIO } from './setup.js'

type Options={yes?:boolean,json?:boolean,'dry-run'?:boolean}
type Operation='install'|'uninstall'
type HostPlan={host:string,status:string,files:{file:string,state:string}[],digest?:string}
type Execute=Parameters<typeof scheduleSync>[3]
const errorCode=(error:unknown)=>error instanceof Fault ? error.code : 'STORE_ERROR'

function previewHosts() {
  const hosts:HostPlan[]=[]
  for (const [host,found] of Object.entries(detectHosts())) {
    if (!found) continue
    try {
      const plan=setup(host,{'dry-run':true})
      requireThat('files' in plan)
      hosts.push({host,status:plan.status,files:plan.files,digest:'digest' in plan ? plan.digest : undefined})
    } catch { hosts.push({host,status:'conflict',files:[]}) }
  }
  return hosts
}

function installPlan() {
  const hosts=previewHosts()
  const git=checkout()
  const {entries}=onboardingRoots()
  const {on,all_projects,excluded}=autoSettings()
  const root=git && !excludedFolder(process.cwd(),excluded) ? git.root : undefined
  const lines=[
    tr('발견한 에이전트 · ','Agents found · ')+(hosts.map(h=>h.host).join(', ') || tr('없음','none')),
    ...hosts.map(({host,status,files})=>host+' · '+(status==='configured' ? tr('이미 설정됨','already set up') :
      status==='conflict' ? tr('충돌로 건너뜀','skipped, its settings conflict') : files.filter(f=>f.state!=='matched').map(f=>f.file).join(', '))),
    tr('모든 Git 프로젝트에서 자동 학습을 켭니다.','Learning is turned on in every Git project.')+(root ? tr(' 현재 프로젝트 ',' Current project ')+root : ''),
    ...(excluded.length ? [tr('제외할 폴더 · ','Folders left out · ')+excluded.join(', ')] : []),
    tr('읽을 세션 폴더 · ','Session folders to read · ')+(entries.map(e=>e.root).join(', ') || tr('아직 없음','none yet')),
    tr('세션이 조용해지면 그 대화를 Claude는 Claude로만, Codex는 Codex로만 보냅니다. 내 사용량에서 차감됩니다.',
      'When a session goes quiet, its conversation is sent once more to the same agent: Claude to Claude only, Codex to Codex only. It counts against your own usage.'),
    tr('거기서 내가 말한 규칙을 배우고 다음 세션이 이어받을 작업 카드를 만듭니다. 각각 프로젝트마다 하루 12번까지입니다.',
      'From it come the rules you stated and a work card for the next session. Each happens at most 12 times a day per project.'),
    tr('처음 한 번은 지난 대화도 읽어 답변 방식, 작업 방식, 반복한 교정만 임시 기억으로 씁니다. 확인하지 않으면 21일 뒤 사라집니다.',
      'The first time, older conversations are read too. Only how you like to work is kept, as temporary memory that ends after 21 days unless you confirm it.'),
    tr('Qwen은 로컬에만 저장합니다. AGY는 자동 수집하지 않습니다.','Qwen conversations are only stored here. Antigravity conversations are not collected.'),
    tr('저장 위치 · ','Stored in · ')+home()+tr(' (auto.json, 프로젝트별 수집 설정과 기억)',' (settings and memory, nothing in your repositories)'),
    tr('제거하려면 moonmem uninstall을 실행하세요.','To remove it, run moonmem uninstall.')
  ]
  const result={hosts,root,excluded,folders:entries.map(e=>e.root),auto:on && all_projects ? 'already_on':'enable',
    project:root ? 'register' : 'skipped'}
  return {lines,result,apply() {
    for (const h of hosts) {
      if (!h.digest) continue
      try { h.status=setup(h.host,{apply:h.digest}).status }
      catch (e) { h.status=errorCode(e)==='CONFLICT' ? 'conflict' : 'failed' }
    }
    const done=hosts.map(h=>h.host+' '+({applied:tr('완료','done'),configured:tr('이미 설정됨','already set up'),conflict:tr('충돌로 건너뜀','skipped, its settings conflict')}[h.status] ?? tr('실패','failed')))
    try {
      setAuto(true,{all_projects:true})
      done.push(result.auto==='already_on'?tr('자동 학습 이미 켜짐','learning already on'):tr('자동 학습 켬','learning on'))
      result.auto='on'
    } catch (e) {
      result.auto='failed'
      done.push(tr('자동 학습 실패(','learning failed (')+errorCode(e)+')')
    }
    if (root && result.auto==='on') {
      try {
        result.project=enroll(root,entries).status
        const label:Record<string,string>={enabled:tr('수집 켬','on'),active:tr('이미 수집 중','already on'),paused:tr('일시중지 유지','still paused'),
          disabled:tr('비활성 유지','still off'),no_sources:tr('세션 폴더 대기','waits for the first session')}
        done.push(tr('현재 프로젝트 ','this project ')+label[result.project])
      } catch (e) {
        result.project='failed'
        done.push(tr('프로젝트 설정 실패(','this project failed (')+errorCode(e)+')')
      }
    } else result.project='skipped'
    const failed=hosts.some(h=>h.status==='failed') || result.auto==='failed' || result.project==='failed'
    const codex=hosts.some(h=>h.host==='codex' && ['configured','applied'].includes(h.status))
    return {failed,summary:[done.join(', '),...(codex?[CODEX_APPROVAL]:[]),
      (failed?tr('다시 시도하려면 moonmem install. ','To try again, run moonmem install. '):'')+tr('제거하려면 moonmem uninstall을 실행하세요.','To remove it, run moonmem uninstall.')]}
  }}
}

function uninstallPlan(execute?:Execute) {
  const items=planRemoval()
  const tasks:{binding:Binding,digest?:string,status:string}[]=[]
  for (const binding of registeredBindings()) {
    try {
      const saved=loadSyncState(binding)
      if (saved?.schedule?.target!==scheduledTarget(binding)) continue
      const plan=scheduleSync(binding,'unschedule')
      requireThat('digest' in plan)
      tasks.push({binding,digest:plan.digest,status:'remove'})
    } catch { tasks.push({binding,status:'failed'}) }
  }
  const lines=[
    tr('자동 학습을 끄고 다음 설정을 제거합니다.','Learning is turned off and these settings are removed.'),
    ...items.map(i=>i.file+' · '+i.kind+(i.status==='edited'?tr(' (수정되어 유지)',' (edited, stays)'):i.status==='failed'?tr(' (확인 실패)',' (could not be checked)'):'')),
    ...tasks.map(t=>tr('Windows 자정 예약 · ','Windows midnight task · ')+t.binding.root),
    tr('기억과 세션은 그대로 둡니다. ','The memory and the sessions stay. ')+home()
  ]
  const result={auto:autoSettings().on ? 'disable':'off',
    files:items.map(({change,...report})=>report),
    schedules:tasks.map(t=>({root:t.binding.root,status:t.status}))}
  return {result,lines,apply() {
    try { setAuto(false,{all_projects:false}); result.auto='off' }
    catch { result.auto='failed' }
    for (const task of tasks) if (task.digest) {
      try { scheduleSync(task.binding,'unschedule',task.digest,execute); task.status='removed' }
      catch { task.status='failed' }
    }
    applyRemoval(items)
    result.files=items.map(({change,...report})=>report)
    result.schedules=tasks.map(t=>({root:t.binding.root,status:t.status}))
    const failed=result.auto==='failed' || [...items,...tasks].some(i=>i.status==='failed')
    const kept=items.filter(i=>i.status==='edited').map(i=>i.file+' ('+i.kind+')')
    const errors=[...items.filter(i=>i.status==='failed').map(i=>i.file),
      ...tasks.filter(t=>t.status==='failed').map(t=>t.binding.root),
      ...(result.auto==='failed' ? [join(home(),'auto.json')] : [])]
    return {failed,summary:[
      (result.auto==='off'?tr('자동 학습 꺼짐. ','Learning is off. '):'')+tr('제거한 설정 ','Settings removed: ')+items.filter(i=>i.status==='removed').length+
        tr(', 해제한 예약 ',', tasks removed: ')+tasks.filter(t=>t.status==='removed').length+tr('. 기억과 세션 보관 위치 · ','. The memory stays in ')+home(),
      ...(kept.length?[tr('수정되어 유지 · ','Edited, so kept · ')+kept.join(', ')]:[]),
      ...(errors.length?[tr('실패 · ','Failed · ')+errors.join(', ')+tr(' 확인 후 moonmem uninstall을 다시 실행하세요.',' Check them and run moonmem uninstall again.')]:[])
    ]}
  }}
}

function terminal(json?:boolean):OnboardingIO {
  const out=json ? process.stderr : process.stdout
  return {write:text=>out.write(text),async ask(prompt) {
    const rl=createInterface({input:process.stdin,output:out})
    try {
      out.write(prompt)
      for await (const line of rl) return line
    } finally { rl.close() }
  }}
}

export async function installCommand(operation:Operation,options:Options,io?:OnboardingIO,execute?:Execute) {
  const dry=options['dry-run']
  if (!dry && !options.yes && !io && !process.stdin.isTTY) {
    process.exitCode=2
    const message=tr('터미널이 없으면 --yes가 필요합니다. 미리 보려면 --dry-run을 쓰세요.','Without a terminal it needs --yes. Use --dry-run to see the changes first.')
    return options.json ? {code:'CONFIRMATION_REQUIRED',message} : message
  }
  const out=io ?? terminal(options.json)
  const plan=operation==='install' ? installPlan() : uninstallPlan(execute)
  const report=(status:string,summary:string[]=[])=>({operation,status,memory_home:home(),
    plan:plan.lines,...plan.result,summary})
  if (!options.json || (!dry && !options.yes)) out.write(plan.lines.join('\n')+'\n')
  if (dry) return options.json ? report('preview') : undefined
  if (!options.yes && !parseYesNo(await out.ask((operation==='install'?tr('설치할까요?','Install?'):tr('제거할까요?','Remove?'))+' [y/N] ')))
    return options.json ? report('cancelled') : tr('변경하지 않았습니다.','Nothing was changed.')
  const {failed,summary}=plan.apply()
  if (failed) process.exitCode=4
  return options.json ? report(failed?'partial':operation==='install'?'installed':'uninstalled',summary) : summary.join('\n')
}
