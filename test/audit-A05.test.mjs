import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {defaultExecHost} from '../dist/store/session-extract-bridge.js'

test('A05 Windows Codex shim on PATH',{skip:process.platform!=='win32'},async t=>{
const temp = mkdtempSync(join(tmpdir(), 'moonmem-a05-'))
const oldAppData = process.env.APPDATA
const oldPath = process.env.PATH

try {
  const emptyAppData = join(temp, 'appdata')
  const binDir = join(temp, 'bin')
  const workDir = join(temp, 'work')
  mkdirSync(emptyAppData, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  // A real npm layout. The shim must never be evaluated through a shell.
  for (const [name,pkg] of [['codex','@openai/codex'],['claude','@anthropic-ai/claude-code']]) {
    const dir=join(binDir,'node_modules',pkg)
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(binDir,name+'.cmd'),'@exit /b 1')
    writeFileSync(join(dir,'package.json'),JSON.stringify({name:pkg,bin:{[name]:'main.js'}}))
    const row=name==='codex' ? {type:'item.completed',item:{type:'agent_message',text:'[]'}} : {type:'result',result:'[]'}
    writeFileSync(join(dir,'main.js'),'console.log('+JSON.stringify(JSON.stringify(row))+');console.log(JSON.stringify({type:"turn.completed"}))')
  }
  process.env.APPDATA = emptyAppData
  process.env.PATH = binDir

  const res = defaultExecHost('codex', 'system prompt', 'transcript', workDir)
  assert.equal(res.ok,true)
  assert.equal(res.text,'[]')
  assert.ok(defaultExecHost('claude','system prompt','transcript',workDir).ok)
} finally {
  if (oldAppData === undefined) delete process.env.APPDATA
  else process.env.APPDATA = oldAppData
  if (oldPath === undefined) delete process.env.PATH
  else process.env.PATH = oldPath
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
})
