import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportRules } from '../dist/retrieval/rule-file.js'

test('removal checks for a conflicting side file before changing the last host block', t => {
  const root = mkdtempSync(join(tmpdir(),'moonmem-remove-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const host = join(root,'AGENTS.md'), side = join(root,'moonmem-rules.md')
  writeFileSync(host,'# Project\n')
  const rules = options => exportRules(root,'codex','Use tabs.',1,options)
  rules({apply:rules({}).digest})
  const before = readFileSync(host,'utf8')
  writeFileSync(side,'My notes\n')
  assert.throws(() => rules({remove:true}), {code:'CONFLICT'})
  assert.equal(readFileSync(side,'utf8'),'My notes\n')
  assert.equal(readFileSync(host,'utf8'),before)
})
