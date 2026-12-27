import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {configure,interactiveSetup} from '../dist/cli/setup.js'

test('A14 setup preserves JSONC and handles other hosts',async t=>{
const temp = mkdtempSync(join(tmpdir(), 'moonmem-a14-'))
const oldHome = process.env.MOONSHOT_MEMORY_HOME

try {
  process.env.MOONSHOT_MEMORY_HOME = join(temp, 'mem-home')
  const qwenHome = join(temp, 'qwen')
  const claudeHome = join(temp, 'claude')
  const codexHome = join(temp, 'codex')
  const agyHome = join(temp, 'agy')
  const userHome = join(temp, 'user')
  for (const d of [qwenHome, claudeHome, codexHome, agyHome, userHome]) mkdirSync(d, { recursive: true })

  // Valid JSONC (commented settings.json), common in user configs
  const jsonc = '{\n  // User preference comment\n  "theme": "dark"\n}\n'
  const settingsPath = join(qwenHome, 'settings.json')
  writeFileSync(settingsPath, jsonc)

  assert.equal(configure('qwen', settingsPath, jsonc, ['entry.js','serve','--qwen']),undefined)
  await interactiveSetup({io:{ask:async ()=>'n',write:()=>{}},userHome,qwenHome,claudeHome,codexHome,agyHome})
  assert.equal(readFileSync(settingsPath,'utf8'),jsonc)
} finally {
  if (oldHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
  else process.env.MOONSHOT_MEMORY_HOME = oldHome
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
})
