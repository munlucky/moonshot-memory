import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [A,B] = ['a'.repeat(40),'b'.repeat(40)]
const configs = {codex:'.codex/config.toml',claude:'.claude.json',agy:'.gemini/config/mcp_config.json',qwen:'.qwen/settings.json'}

function setup(t) {
  const root = mkdtempSync(resolve('p1-릴리스 '))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const entry = (sha,folder='rel') => join(root,folder,sha,'node_modules','moonshot-memory','dist','cli','main.js')
  for (const sha of [A,B]) {
    const target = join(root,'rel',sha,'node_modules','moonshot-memory')
    mkdirSync(join(target,'docs'),{recursive:true})
    cpSync(resolve('dist'),join(target,'dist'),{recursive:true})
    cpSync(resolve('docs/sot'),join(target,'docs/sot'),{recursive:true})
    cpSync(resolve('package.json'),join(target,'package.json'))
  }
  const env = {...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'.codex'),MOONSHOT_MEMORY_HOME:join(root,'data')}
  const run = (sha,args,status=0) => {
    const r = spawnSync(process.execPath,[entry(sha),...args],{env,cwd:root,encoding:'utf8'})
    assert.equal(r.status,status,r.stderr+r.stdout)
    return JSON.parse(r.stdout)
  }
  const install = (sha,host) => run(sha,['setup',host,'--apply',run(sha,['setup',host,'--dry-run']).digest])
  return {root,entry,run,install}
}

for (const [host,config] of Object.entries(configs)) test(host+' registration moves to another release and back',t=>{
  const {root,entry,run,install} = setup(t)
  install(A,host)
  const file = join(root,config)
  // Claude rewrites its own settings, so the registration keeps its meaning but not its layout.
  if (host!=='codex') {
    const data = JSON.parse(readFileSync(file,'utf8'))
    writeFileSync(file,JSON.stringify({note:entry(A),...data,projects:{x:{mcpServers:{moonmem:{command:'mine',args:[entry(A)]}}}}},null,2))
  }
  const before = readFileSync(file,'utf8')
  const plan = run(B,['setup',host,'--dry-run'])
  assert.deepEqual([plan.status,plan.operation,plan.files.map(f=>f.state)],['preview','upgrade',['upgrade','matched',...host==='codex'||host==='claude'?['matched']:[]]])
  run(B,['setup',host,'--apply',plan.digest])
  const after = readFileSync(file,'utf8')
  const literal = sha => JSON.stringify(entry(sha))
  const parts = before.split(literal(A))
  const index = host==='codex' ? 1 : 2
  assert.equal(after,parts.slice(0,index).join(literal(A))+literal(B)+parts.slice(index).join(literal(A)))
  assert.equal(run(B,['setup',host,'--diagnose']).status,'configured')
  assert.equal(run(B,['setup',host,'--restore',plan.digest]).status,'restored')
  assert.equal(readFileSync(file,'utf8'),before)

  // A changed argument or another folder is the user's own registration.
  for (const edited of [before.replaceAll('serve"','serve-x"'),before.replaceAll(literal(A),JSON.stringify(entry(A,'other')))]) {
    assert.notEqual(edited,before)
    writeFileSync(file,edited)
    assert.equal(run(B,['setup',host,'--dry-run']).status,'conflict')
    assert.equal(run(B,['setup',host,'--apply',plan.digest],3).code,'CONFLICT')
    assert.equal(readFileSync(file,'utf8'),edited)
  }
})

test('a project that pins Codex to an old release is reported, moved and restored',t=>{
  const {root,entry,run,install} = setup(t)
  const project = name => {
    const folder = join(root,name)
    mkdirSync(join(folder,'.codex'),{recursive:true})
    return {folder,file:join(folder,'.codex','config.toml'),id:run(A,['bind','--root',folder]).binding_id}
  }
  const one = project('하나'), two = project('two'), three = project('three')
  const pin = (sha,id) => '# mine\r\n[mcp_servers.moonmem]\r\nargs = '+JSON.stringify([entry(sha),'serve',id])+'\r\nstartup = 1\r\n'
  writeFileSync(one.file,pin(A,one.id))
  // Pins naming another binding, and unrelated project settings, stay untouched.
  writeFileSync(two.file,pin(A,one.id))
  writeFileSync(three.file,'model = "x"\n')
  install(B,'codex')
  assert.equal(readFileSync(one.file,'utf8'),pin(B,one.id))
  assert.equal(readFileSync(two.file,'utf8'),pin(A,one.id))
  assert.equal(readFileSync(three.file,'utf8'),'model = "x"\n')
  assert.equal(run(B,['setup','codex','--diagnose']).status,'configured')

  writeFileSync(one.file,pin(A,one.id))
  const found = run(B,['setup','codex','--diagnose'])
  assert.deepEqual([found.status,found.operation],['missing','upgrade'])
  assert.deepEqual(found.files.map(f=>f.state),['matched','matched','matched','upgrade'])
  assert.equal(found.files[3].file,one.file)
  const {digest} = run(B,['setup','codex','--dry-run'])
  run(B,['setup','codex','--apply',digest])
  assert.equal(readFileSync(one.file,'utf8'),pin(B,one.id))
  run(B,['setup','codex','--restore',digest])
  assert.equal(readFileSync(one.file,'utf8'),pin(A,one.id))
})
