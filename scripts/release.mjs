import { join, resolve, dirname, relative, isAbsolute, sep } from 'node:path'
import { mkdirSync, realpathSync } from 'node:fs'
import assert from 'node:assert/strict'
import { install, pack, run, npm } from './package-lib.mjs'

const [action,commit,folder,expected,prefix]=process.argv.slice(2)
assert.ok(folder && commit)
if (action==='install') {
  assert.ok(prefix)
  console.log(JSON.stringify(install(folder,commit,expected,prefix)))
} else {
  assert.equal(action,'build')
  assert.match(commit,/^[a-f0-9]{40}$/)
  const git=(...args)=>run(process.cwd(),'git',args)
  const main=()=>assert.equal(git('rev-parse','refs/heads/main').toString().trim(),commit)
  main()
  const out=resolve(folder)
  const rel=relative(process.cwd(),join(realpathSync(dirname(out)),relative(dirname(out),out)))
  assert.ok(isAbsolute(rel)||rel.startsWith('..'+sep))
  mkdirSync(out)
  const build=join(out,'source')
  for (const row of git('ls-tree','-rz',commit).toString().split('\0').filter(Boolean))
    assert.match(row,/^100(644|755) blob /)
  // Stage 0 tests read their commit provenance through git, so the build is an
  // isolated clone checked out at the commit. Only tracked files are checked out
  // without line-ending conversion, and npm pack never includes .git.
  const source=resolve(git('rev-parse','--git-common-dir').toString().trim())
  run(out,'git',['clone','--quiet','--no-checkout','-c','core.autocrlf=false','-c','core.eol=lf','--',source,build])
  run(build,'git',['-c','advice.detachedHead=false','checkout','--quiet','--detach',commit])
  assert.equal(run(build,'git',['rev-parse','HEAD']).toString().trim(),commit)
  assert.equal(run(build,'git',['status','--porcelain','--untracked-files=all']).toString(),'')
  const env={...process.env,TEMP:out,TMP:out,TMPDIR:out}
  npm(build,['ci','--ignore-scripts','--no-fund','--no-audit'],env)
  run(build,'py',['-3','-B','docs/sot/verify.py'],env)
  // The full suite outgrew the 3 minute step limit; other steps keep it.
  for (const name of ['typecheck','test','test:stdio','test:package']) npm(build,['run',name],env,name==='test'?3600000:undefined)
  main()
  const {sha256,archive}=pack(build,out,commit,env)
  console.log(JSON.stringify({commit,sha256,archive}))
}
