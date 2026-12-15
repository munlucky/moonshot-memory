import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { inputDigest, requireThat } from '../../domain/records.js'
import { home, type Binding } from '../../store/bindings.js'
import { activeSync, loadSyncState, saveSyncState, verifyBinding } from './sync-state.js'

type Operation='schedule'|'unschedule'
function action(binding:Binding) {
  const entry=fileURLToPath(new URL('../../cli/main.js',import.meta.url))
  return {
    name:'Moonmem-'+binding.binding_id,
    program:process.execPath,
    args:'"'+entry+'" session sync scheduled '+binding.binding_id,
    cwd:binding.root,
    time:'00:00'
  }
}

export function scheduledTarget(binding:Binding) {
  return inputDigest('scheduled checkout',[action(binding),home(),binding.project_id])
}

// Task Scheduler stores a local account as 'name' while WindowsIdentity reports 'COMPUTER\name'.
export const scheduleUserCheck=String.raw`function Test-MoonmemUser([string]$stored,[string]$current) {
  $stored -eq $current -or ($current.Contains('\') -and $stored -eq $current.Split('\')[-1])
}`

// Pass all paths as data. Never replace another task or request elevation.
const script=scheduleUserCheck+String.raw`
$ErrorActionPreference='Stop'
$a=$env:MOONMEM_ACTION | ConvertFrom-Json
$user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$task=Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $a.name
if ($task) {
  if ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $a.program -or
      $task.Actions[0].Arguments -cne $a.args -or $task.Actions[0].WorkingDirectory -ne $a.cwd -or
      !(Test-MoonmemUser $task.Principal.UserId $user) -or $task.Principal.RunLevel -ne 'Limited') { exit 3 }
}
if ($a.operation -eq 'inspect') {
  if (!$task) { exit 4 }
  $info=Get-ScheduledTaskInfo -InputObject $task
  $last=if ($info.LastRunTime.Year -gt 2000) { $info.LastRunTime.ToUniversalTime().ToString('o') }
  @{state=$task.State.ToString();last_run_at=$last;result=$info.LastTaskResult} | ConvertTo-Json -Compress
} elseif ($a.operation -eq 'unschedule') {
  if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
} elseif (!$task) {
  $action=New-ScheduledTaskAction -Execute $a.program -Argument $a.args -WorkingDirectory $a.cwd
  $trigger=New-ScheduledTaskTrigger -Daily -At ([DateTime]::Today)
  $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew
  $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $a.name -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
} else { exit 3 }
`

function windows(operation:Operation|'inspect',plan:ReturnType<typeof action>) {
  requireThat(process.platform==='win32' && process.env.SystemRoot,'SCHEDULER_UNAVAILABLE',3)
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const result=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',script],{
    windowsHide:true,timeout:30000,encoding:'utf8',env:{...process.env,MOONMEM_ACTION:JSON.stringify({...plan,operation})}
  })
  if (operation==='inspect') {
    if (result.status===4) return {registration:'missing'}
    if (result.status===3) return {registration:'conflict'}
    if (result.status!==0) return {registration:'unknown'}
    const info=JSON.parse(result.stdout)
    return {registration:'matched',state:info.state,last_run_at:info.last_run_at??null,result:info.result}
  }
  requireThat(result.status===0,result.status===3?'CONFLICT':'SCHEDULER_UNAVAILABLE',3)
}

export type ScheduleAction=ReturnType<typeof action>
export type ScheduleInspection=
  | {registration:'missing'}
  | {registration:'conflict'}
  | {registration:'unknown'}
  | {registration:'matched',state:string,last_run_at:string|null,result:number}

export type ScheduleDiagnosis={
  internal_approved:boolean
  target_matches:boolean
  os:ScheduleInspection
  aligned:boolean
  can_unschedule_managed:boolean
  execution:'NOT_RUN'
}

export function inspectSchedule(
  binding:Binding,
  inspect:(plan:ScheduleAction)=>ScheduleInspection=(plan)=>windows('inspect',plan) as ScheduleInspection
):ScheduleInspection {
  verifyBinding(binding)
  return inspect(action(binding))
}

export function diagnoseSchedule(
  binding:Binding,
  inspect?:(plan:ScheduleAction)=>ScheduleInspection
):ScheduleDiagnosis {
  verifyBinding(binding)
  const saved=loadSyncState(binding)
  const internal_approved=Boolean(saved?.schedule)
  const target_matches=saved?.schedule?saved.schedule.target===scheduledTarget(binding):false
  const os=inspectSchedule(binding,inspect)
  const aligned=(internal_approved && target_matches && os.registration==='matched') ||
    (!internal_approved && os.registration==='missing')
  const can_unschedule_managed=os.registration==='matched' || (os.registration==='missing' && internal_approved)
  return {internal_approved,target_matches,os,aligned,can_unschedule_managed,execution:'NOT_RUN'}
}

export function scheduleSync(binding:Binding,operation:Operation,apply?:string,
  execute:(op:Operation,plan:ScheduleAction)=>void=windows) {
  verifyBinding(binding)
  const saved=operation==='schedule'?activeSync(binding):loadSyncState(binding)
  const plan=action(binding)
  const digest=inputDigest('sync schedule',[operation,plan,home(),binding.project_id,
    saved?.manifest_digest,saved?.scope_digest,saved?.schedule])
  if (apply===undefined) return {status:'preview',operation,...plan,digest,execution:'NOT_RUN',
    scope_digest:saved?.scope_digest,catch_up:true,wake:false,account:'current_interactive_user'}
  requireThat(apply===digest,'CONFLICT',3)
  if (operation==='schedule') {
    requireThat(saved && !saved.schedule,'CONFLICT',3)
    execute(operation,plan)
    saveSyncState(binding,{...saved,schedule:{target:scheduledTarget(binding),registered_at:new Date().toISOString()}},saved,true)
  } else {
    // Execute OS unschedule first so conflicting/external OS tasks fail closed without mutating sync-state.json.
    execute(operation,plan)
    if (saved?.schedule) saveSyncState(binding,{...saved,schedule:undefined},saved)
  }
  return {status:operation==='schedule'?'registered':'unregistered',execution:'NOT_RUN'}
}
