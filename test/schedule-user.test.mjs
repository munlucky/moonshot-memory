import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { scheduleUserCheck } from '../dist/adapters/sessions/schedule.js'

// Task Scheduler reports a local principal as 'moon'; WindowsIdentity reports 'PC\moon'.
test('scheduled task user matches the current account with or without the computer prefix',
  {skip:process.platform!=='win32'}, () => {
  const cases=[['moon','PC\\moon',true],['PC\\moon','PC\\moon',true],['MOON','pc\\moon',true],['moon','moon',true],
    ['other','PC\\moon',false],['PC\\other','PC\\moon',false],['OTHER\\moon','PC\\moon',false],['','PC\\moon',false]]
  const calls=cases.map(([s,c])=>`Test-MoonmemUser '${s}' '${c}'`).join('\n')
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const r=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',scheduleUserCheck+'\n'+calls],{encoding:'utf8',windowsHide:true})
  assert.equal(r.status,0,r.stderr)
  assert.deepEqual(r.stdout.trim().split(/\r?\n/),cases.map(([,,expected])=>expected?'True':'False'))
})
