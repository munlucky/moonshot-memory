import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const guard=fileURLToPath(new URL('../scripts/check-main-landing.mjs',import.meta.url))

test('landing guard checks exact base, one commit, merge parents and verified tree', t=>{
  const cwd=mkdtempSync(join(tmpdir(),'moonmem-landing-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:3}))
  function git(...args){
    return execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  }
  function save(text){
    writeFileSync(join(cwd,'example.txt'),text)
    git('add','example.txt')
    git('commit','-qm',text)
    return git('rev-parse','HEAD')
  }
  const run=(...args)=>spawnSync(process.execPath,[guard,...args],{cwd,encoding:'utf8',timeout:12000})
  git('init','-q','-b','main')
  git('config','user.name','Landing Guard Test')
  git('config','user.email','landing-guard@example.invalid')
  git('config','commit.gpgsign','false')
  git('config','core.hooksPath',join(cwd,'no-hooks'))
  const base=save('Test base')
  const first=save('Verified product')
  const noisy=save('Worker attempt')
  const accepted=run(base,first,'--snapshot',first)
  assert.equal(accepted.status,0,accepted.stderr)
  assert.match(accepted.stdout,/Landing check passed/)
  assert.match(run(base,noisy).stderr,/one non-merge commit/)
  assert.match(run(base,first,'--snapshot',noisy).stderr,/verified tree/)
  assert.match(run(base,first,'--snapshot').stderr,/Usage:/)
  git('reset','--hard',base)
  git('merge','--no-ff','-m','Synthetic merge',first)
  const merge=git('rev-parse','HEAD')
  assert.match(run(base,merge).stderr,/one non-merge commit/)
  assert.notEqual(run(first,first).status,0)
})
