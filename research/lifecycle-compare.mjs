import assert from 'node:assert/strict'
import {cpSync,mkdirSync,mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {join,resolve,basename} from 'node:path'
import {install,pack,run} from '../scripts/package-lib.mjs'
import {lifecycle} from '../test/fixtures/lifecycle.mjs'

const base='f205dc7be33d1b3e3309e90a91f11d2d88760ed7'
const cwd=process.cwd()
const temp=mkdtempSync(resolve('p1-compare-'))
const env={...process.env,HOME:temp,USERPROFILE:temp,npm_config_offline:'true',
  npm_config_cache:join(temp,'cache'),MOONSHOT_MEMORY_HOME:join(temp,'data')}
delete env.MOONSHOT_MEMORY_BINDING
delete env.MOONSHOT_MEMORY_SHARE
delete env.NODE_PATH

function build(commit,name) {
  const dir=join(temp,name)
  mkdirSync(dir)
  const archive=join(dir,'source.tar')
  run(cwd,'git',['archive','-o',archive,commit,'src','docs/sot','README.md','tsconfig.json','package.json','package-lock.json'])
  run(dir,'tar',['-xf',archive])
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'package-lock.json'))),JSON.parse(readFileSync('package-lock.json')))
  cpSync('node_modules',join(dir,'node_modules'),{recursive:true,filter:file=>!basename(file).startsWith('.')})
  run(dir,process.execPath,[resolve('node_modules/typescript/bin/tsc')],env)
  const receipt=pack(dir,dir,commit,env)
  return install(dir,commit,receipt.sha256,join(temp,'versions'),env).entry
}

// Versioned upgrades change the entry point. Preserve the old setup until its own restore.
function upgrade(old,entry,name) {
  const root=join(temp,name)
  mkdirSync(root)
  const config=join(root,'.codex')
  const setup=(bin,...args)=>JSON.parse(run(root,process.execPath,[bin,'setup','codex',...args],
    {...env,HOME:root,USERPROFILE:root,CODEX_HOME:config,MOONSHOT_MEMORY_HOME:join(root,'data')}))
  const plan=setup(old,'--dry-run')
  setup(old,'--apply',plan.digest)
  const path=join(config,'config.toml'),before=readFileSync(path)
  assert.equal(setup(entry,'--dry-run').status,'conflict')
  assert.deepEqual(readFileSync(path),before)
  assert.equal(setup(old,'--restore',plan.digest).status,'restored')
  assert.equal(setup(entry,'--apply',setup(entry,'--dry-run').digest).status,'applied')
  assert.equal(setup(entry,'--diagnose').status,'configured')
  assert.ok(readFileSync(path,'utf8').includes(JSON.stringify(entry)))
}

try {
  const current=run(cwd,'git',['rev-parse','HEAD']).toString().trim()
  const old=build(base,'base')
  const release=join(temp,'base')
  const copy=install(release,base,JSON.parse(readFileSync(join(release,'release.json'))).sha256,
    join(temp,'second'),env).entry
  const next=build(current,'candidate')
  for(const [name,entry] of [['baseline',old],['candidate',next]]) {
    const counts=lifecycle(entry,join(temp,name+'-run'),entry===old)
    console.log(name,JSON.stringify(counts))
    upgrade(old,entry===old?copy:entry,name+'-upgrade')
    console.log(name,'upgrade PASS')
  }
} finally {
  rmSync(temp,{recursive:true,force:true,maxRetries:3})
}
