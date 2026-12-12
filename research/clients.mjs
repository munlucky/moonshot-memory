// Opt-in registration probes. Never reuse a real CLI home or print raw CLI output.
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { delimiter, resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { discover } from './host-discovery.mjs'
import { claudeCalls } from './claude-calls.mjs'
import { codexProbe } from './codex-probe.mjs'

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
  for (const [name, args] of Object.entries(opts)) {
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
    const run = (argv,cwd=root) => spawnSync(process.execPath,[entry,...argv],
      {cwd,env,timeout:15000,encoding:'utf8',windowsHide:true})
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
    const added = launch('mcp',...args,process.execPath,entry,'serve')
    const listed = launch('mcp','list')
    if (name==='codex' && process.argv.includes('--codex')) {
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
