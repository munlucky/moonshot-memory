// Opt-in registration probes. Never reuse a real CLI home or print raw CLI output.
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { delimiter, resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { discover } from './host-discovery.mjs'
import { claudeCalls } from './claude-calls.mjs'
import { codexProbe, passBinding } from './codex-probe.mjs'

const entry = resolve('dist/cli/main.js')
const binary = process.argv[2]==='--claude-binary' ? resolve(process.argv[3]) : undefined
const opts = {
  codex: ['add','moonmem','--'],
  claude: ['add','--scope','local','--transport','stdio','moonmem','--'],
  agy: ['add','--type','stdio','moonmem'],
  qwen: ['add','--scope','user','--transport','stdio','moonmem']
}
const parent = mkdtempSync(resolve('p1-clients-'))
try {
  const retrieval = process.argv[2]==='--retrieval'
  if (retrieval) assert.ok(['agy','qwen','codex'].includes(process.argv[3]))
  for (const [name, args] of Object.entries(opts)) {
    if (retrieval && name!==process.argv[3]) continue
    if (binary && name!=='claude') continue
    if (process.argv.includes('--agy') && name!=='agy') continue
    if (process.argv.includes('--codex') && name!=='codex') continue
    if (process.argv.includes('--discover') && !['claude','agy'].includes(name)) continue
    const root = join(parent,name,'한글 프로젝트')
    const home = join(parent,name,'user')
    mkdirSync(root,{recursive:true})
    mkdirSync(home)
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(path|pathext|systemroot|windir|comspec|lang)$/i.test(k)))
    for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TMP','TEMP','TMPDIR',
      'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME']) env[key] = home
    env.CODEX_HOME = join(home,'.codex')
    env.CLAUDE_CONFIG_DIR = join(home,'.claude')
    env.MOONSHOT_MEMORY_HOME = join(home,'memory')
    if (binary) {
      assert.equal(process.platform,'win32')
      const bin = join(parent,'bin')
      mkdirSync(bin)
      copyFileSync(binary,join(bin,'claude.exe'))
      const path = Object.keys(env).find(k=>k.toUpperCase()==='PATH')
      env[path] = bin+delimiter+env[path]
      env.DISABLE_AUTOUPDATER = '1'
      if (!process.argv.includes('--default-traffic')) env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    }
    if (name==='codex') mkdirSync(env.CODEX_HOME)
    const run = (argv,cwd=root,input) => spawnSync(process.execPath,[entry,...argv],
      {cwd,env,input:JSON.stringify(input),timeout:15000,encoding:'utf8',windowsHide:true})
    if (retrieval) {
      const {compare} = await import('./retrieval-paths.mjs')
      await compare({name,entry,root,home,env,run},process.argv.slice(4))
      continue
    }
    assert.equal(run(['bind','--root','.']).status,0)
    const launch = (...tail) => run(['launch',name,'--',...tail])
    const version = launch('--version')
    if (version.status !== 0) {
      if (binary) throw Error('isolated Claude unavailable')
      console.log(name,'version unavailable, registration NOT_RUN',version.status)
      continue
    }
    const v = version.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? 'unknown'
    if (binary) console.log('isolated Claude',v)
    const before = launch('mcp','list')
    if (before.status !== 0 || before.stdout.includes('moonmem')) {
      if (binary) throw Error('isolated Claude preflight failed')
      console.log(name,v,'preflight blocked',before.status)
      continue
    }
    const added = launch('mcp',...args,process.execPath,entry,'serve',...name==='qwen'?['--qwen']:[])
    const listed = launch('mcp','list')
    if (process.argv.includes('--natural-preflight') && added.status===0) {
      const {qwenGate,outcome} = await import('./retrieval-paths.mjs')
      if (name==='qwen') {
        let server
        try {
          server=JSON.parse(readFileSync(join(home,'.qwen','settings.json'),'utf8')).mcpServers?.moonmem
        } catch {
          console.log(name,'config unavailable, prompt NOT_RUN')
          continue
        }
        const gate=qwenGate(server,entry,listed.stdout??'')
        if (gate!=='connected' || listed.status!==0) {
          console.log(name,listed.status===0?gate:outcome(listed),'prompt NOT_RUN')
          continue
        }
      }
      if (name==='codex') passBinding(env)
      // No real profile, sign-in, transcript, or output storage. A successful process
      // alone says nothing about retrieval, adoption, or the correctness of an answer.
      const prompt='지난번에 멈춘 작업에서 다음에 해야 할 일은 뭐야?'
      const flags=name==='codex'?['exec','--skip-git-repo-check','--ephemeral','-s','read-only',prompt]:
        name==='claude'?['-p',prompt,'--no-session-persistence','--permission-mode','dontAsk']:
        name==='agy'?['--print',prompt,'--print-timeout','10s']:['-p',prompt]
      const direct=spawnSync(name,flags,{cwd:root,env,timeout:15000,encoding:'utf8',windowsHide:true})
      for(const [route,result] of [['direct',direct],['launch',launch(...flags)]]) {
        console.log(name,route,{exit:result.status,status:outcome(result)})
      }
    }
    if (name==='codex' && process.argv.includes('--codex') && !process.argv.includes('--natural-preflight')) {
      assert.equal(added.status,0)
      await codexProbe(entry,env,root,run)
    }
    if (binary || process.argv.includes('--discover') || process.argv.includes('--agy')) {
      assert.equal(added.status,0)
      await discover(name,entry,env,root,!binary)
    }
    if (binary && !process.exitCode && process.argv.includes('--calls'))
      await claudeCalls(entry,env,root,run,join(parent,'bin','claude.exe'),process.argv.includes('--cross'))
    const files = readdirSync(home,{recursive:true}).filter(s=>/mcp.*json$|config.toml$|\.claude.json$/.test(s))
    const text = listed.stdout.replace(/\x1b\[[0-9;]*m/g,'')
    console.log(name,v,{add:added.status,list:listed.status,
      found:text.includes('moonmem'),health:text.split('\n').find(l=>l.includes('moonmem'))
        ?.match(/failed to connect|not connected|connected|pending|enabled|disabled|needs authentication/i)?.[0] ?? 'unreported',
      isolatedConfig:files.length>0})
  }
} finally {
  await rm(parent,{recursive:true,force:true,maxRetries:10,retryDelay:250})
}
