import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const entry = resolve('dist/cli/main.js')
const files = {codex:'.codex/hooks.json',claude:'.claude/settings.json'}

function setup(t,host) {
  const root = mkdtempSync(resolve('p1-훅 '))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const home = join(root,'data'), file = join(root,files[host])
  const env = {...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'.codex'),MOONSHOT_MEMORY_HOME:home}
  const raw = (args,status=0) => {
    const r = spawnSync(process.execPath,[entry,...args],{env,cwd:root,encoding:'utf8'})
    assert.equal(r.status,status,r.stderr+r.stdout)
    return JSON.parse(r.stdout)
  }
  const run = (args=[],status) => raw(['setup',host,...args],status)
  const put = text => { mkdirSync(dirname(file),{recursive:true}); writeFileSync(file,text) }
  const command = `node "${home.replaceAll('\\','/')}/hook.mjs" --host ${host}`
  return {home,file,raw,run,put,command,state:() => run().files[2].state,apply:() => run(['--apply',run().digest])}
}
const last = file => JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,'')).hooks.SessionStart.at(-1)

for (const host of ['codex','claude']) {
  test(host+' setup registers the session hook, keeps every other setting and removes only its own',t=>{
    const {home,file,raw,run,put,command} = setup(t,host)
    const other = '{"matcher":"startup|resume","hooks":[{"type":"command","command":"other \\"]}\\" x"}]}'
    for (const text of [null,'','{}','{ }\n','\uFEFF{"big":9007199254740993,"note":"hooks"}\r\n',
      '{"hooks":{}}','{"hooks":{"Stop":[]},"big":9007199254740993}','{"hooks":{"SessionStart":[]}}',
      '{"x":{"hooks":{"SessionStart":[1]}},"hooks":{"SessionStart":[\r\n  '+other+'\r\n  ],"Stop":[]},"big":9007199254740993}\r\n']) {
      if (text===null) rmSync(file,{force:true}); else put(text)
      const plan = run()
      assert.equal(plan.files[2].state,text===null?'create':'insert')
      assert.equal(text===null ? existsSync(file) : readFileSync(file,'utf8')!==text,false,'a preview writes nothing')
      const done = run(['--apply',plan.digest])
      assert.equal(done.status,'applied')
      assert.equal(done.session_hook.file,file)
      assert.equal(/\/hooks/.test(done.session_hook.approval??''),host==='codex')
      assert.deepEqual(last(file),{hooks:[{type:'command',command}]})
      const now = readFileSync(file,'utf8')
      if (text?.includes('9007199254740993')) assert.ok(now.includes('9007199254740993'))
      // Codex approves by position, so an existing hook stays first.
      if (text?.includes(other)) assert.ok(now.includes('[\r\n  '+other+','))
      assert.equal(JSON.parse(readFileSync(join(home,'release.json'),'utf8')).cli,entry)
      // The command a terminal runs follows the same pointer.
      const out = spawnSync(process.execPath,[join(home,'bin','moonmem.mjs'),'auto','status','--json'],{encoding:'utf8'})
      assert.equal(typeof JSON.parse(out.stdout).auto,'boolean')
      assert.equal(run(['--diagnose']).status,'configured')
      assert.equal(run(['--restore',plan.digest]).status,'restored')
      assert.equal(existsSync(file) ? readFileSync(file,'utf8') : null,text)
    }
    assert.ok(raw(['setup','qwen','--dry-run']).session_hook)
  })

  test(host+' setup leaves an existing or edited session hook alone',t=>{
    const {home,file,run,put,command,state,apply} = setup(t,host)
    const group = (handler={},extra={}) => ({...extra,hooks:[{type:'command',command,...handler}]})
    const hooks = (...SessionStart) => JSON.stringify({hooks:{SessionStart}},null,2)
    // Registered by hand from hook-config. Restore must not remove it, or stop because the host saved other settings.
    put(hooks(group({timeout:20})))
    assert.equal(state(),'matched')
    const {digest} = run()
    apply()
    const saved = JSON.stringify({theme:'dark',...JSON.parse(hooks(group({timeout:20})))})
    put(saved)
    assert.equal(run(['--restore',digest]).status,'restored')
    assert.equal(readFileSync(file,'utf8'),saved)

    apply()
    for (const text of [hooks(group({},{matcher:'startup'})),hooks(group({async:true})),hooks(group(),group()),
      hooks(group({command:command+' --quiet'})),hooks(group({command:`node "C:/old/main.js" hook-context --host ${host}`})),
      JSON.stringify({hooks:{Stop:[group()]}}),'{"hooks":[]}','{"hooks":{"SessionStart":{}}}','{"hooks":{},"hooks":{}}','{ broken','[]']) {
      put(text)
      assert.equal(run().status,'conflict',text)
      assert.equal(run(['--apply',digest],3).code,'CONFLICT')
      assert.equal(readFileSync(file,'utf8'),text)
    }

    // A registered hook whose start file is gone delivers nothing, so it is not configured.
    put(saved)
    assert.equal(run(['--diagnose']).status,'configured')
    rmSync(join(home,'hook.mjs'))
    assert.equal(run(['--diagnose']).status,'missing')
    apply()
    assert.equal(run(['--diagnose']).status,'configured')

    // Editing the added hook protects it from restore.
    rmSync(file)
    const plan = run()
    run(['--apply',plan.digest])
    const edited = readFileSync(file,'utf8').replace('"command",','"command", "timeout": 5,')
    put(edited)
    assert.equal(run(['--restore',plan.digest],3).code,'CONFLICT')
    assert.equal(readFileSync(file,'utf8'),edited)
  })
}