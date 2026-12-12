import { join, resolve, dirname, relative, isAbsolute, sep } from 'node:path'
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs'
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
  for (const row of git('ls-tree','-rz',commit).toString().split('\0').filter(Boolean)) {
    const [meta,path]=row.split('\t')
    assert.match(meta,/^100(644|755) blob /)
    const file=join(build,path)
    mkdirSync(dirname(file),{recursive:true})
    writeFileSync(file,git('cat-file','blob',meta.split(' ')[2]),{flag:'wx'})
  }
  const env={...process.env,TEMP:out,TMP:out,TMPDIR:out}
  npm(build,['ci','--ignore-scripts','--no-fund','--no-audit'],env)
  run(build,'py',['-3','-B','docs/sot/verify.py'],env)
  for (const name of ['typecheck','test','test:stdio','test:package']) npm(build,['run',name],env)
  main()
  const {sha256,archive}=pack(build,out,commit,env)
  console.log(JSON.stringify({commit,sha256,archive}))
}
