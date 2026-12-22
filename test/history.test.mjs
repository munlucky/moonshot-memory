import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { history } from '../dist/cli/history.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'

test('history rejects stale scope and unverified sources, and reuses pending proposals',t=>{
  const cwd=process.cwd()
  const before=process.env.MOONSHOT_MEMORY_HOME
  const dir=mkdtempSync(resolve('p1-history-'))
  const root=join(dir,'moon-blog')
  process.env.MOONSHOT_MEMORY_HOME=join(dir,'home')
  t.after(()=>{
    process.chdir(cwd)
    if (before===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=before
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  mkdirSync(join(root,'tests'),{recursive:true})
  process.chdir(root)
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
    '-c','core.autocrlf=false','-c','commit.gpgSign=false',...args],{stdio:'pipe',encoding:'utf8'}).trim()
  git('init','-b','main')
  writeFileSync('AGENTS.md','fixture')
  const path='tests/editorial-receipt.test.ts'
  writeFileSync(path,'throw new Error("never execute")')
  git('add','.')
  git('commit','-qm','first')
  const b=bind(root)
  const source=git('rev-parse','HEAD')
  const input={task:'blog-editorial',source}
  const run=opts=>history(b,'register',{...input,...opts})
  const first=run()
  assert.equal(first.status,'review')
  assert.equal(run({source:'f'.repeat(40)}).held,'source_unverified')
  assert.throws(()=>run({source:'../invalid'}),/INVALID_INPUT/)
  assert.throws(()=>run({ids:'00000000-0000-0000-0000-000000000000'}),/INVALID_REFERENCE/)
  writeFileSync(path,'changed')
  assert.equal(run().held,'dirty')
  assert.throws(()=>run({apply:first.digest}),/CONFLICT/)
  writeFileSync(path,'throw new Error("never execute")')
  git('commit','--allow-empty','-qm','second')
  assert.throws(()=>run({apply:first.digest}),/CONFLICT/)
  assert.equal(withProject(b,p=>p.entries.size),0)
  const apply=run().digest
  const note=run({apply})
  assert.equal(note.status,'pending_review')
  assert.equal(run({apply}).proposal_id,note.proposal_id)
  assert.equal(withProject(b,p=>p.entries.size),2)
  assert.throws(()=>history(b,'isolate',{ids:note.evidence[0].id}),/CONFLICT/)
})
