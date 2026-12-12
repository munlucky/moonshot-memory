import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

test('offline npm pack, install, bin, contract files and uninstall in disposable prefix',t=>{
  const root = mkdtempSync(resolve('p1-package-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const cwd = join(root,'한글 설치')
  mkdirSync(cwd)
  writeFileSync(join(cwd,'package.json'),'{"name":"fixture","private":true}')
  const env = {...process.env,MOONSHOT_MEMORY_HOME:join(root,'memory'),
    npm_config_cache:join(root,'cache'),npm_config_offline:'true',
    npm_config_audit:'false',npm_config_fund:'false',npm_config_ignore_scripts:'true'}
  delete env.NODE_PATH
  function npm(where,...args) {
    const r = spawnSync(process.execPath,[process.env.npm_execpath,...args],{
      cwd:where,env,encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024})
    assert.equal(r.status,0,r.stderr)
    return r.stdout
  }
  const [archive] = JSON.parse(npm(process.cwd(),'pack','--pack-destination',root,'--json'))
  for (const {path} of archive.files) {
    assert.ok(/^(node_modules\/|dist\/.*\.js$|docs\/sot\/(index.sql|mcp-tools.v1.json)$|package.json$|README.md$)/.test(path),path)
  }
  npm(cwd,'install',join(root,archive.filename))
  const pkg = join(cwd,'node_modules','moonshot-memory')
  const bin = join(cwd,'node_modules','.bin',process.platform==='win32'?'moonmem.cmd':'moonmem')
  assert.ok(existsSync(bin))
  const local = createRequire(join(pkg,'package.json'))
  for (const name of ['@modelcontextprotocol/sdk/server/index.js','ajv/dist/2020.js','zod']) {
    assert.ok(local.resolve(name).startsWith(join(pkg,'node_modules') + (process.platform==='win32'?'\\':'/')))
  }
  for (const path of ['docs/sot/index.sql','docs/sot/mcp-tools.v1.json'])
    assert.deepEqual(readFileSync(join(pkg,path)),readFileSync(path))
  const run = (...args)=>JSON.parse(npm(cwd,'exec','--','moonmem',...args))
  assert.equal(run('init','--json').status,'initialized')
  const {binding_id} = run('bind','--root','.','--json')
  const doctor = run('doctor','--json')
  assert.equal(doctor.binding_id,binding_id)
  assert.equal(doctor.fts5,true)
  npm(cwd,'uninstall','moonshot-memory')
  assert.ok(!existsSync(pkg) && !existsSync(bin))
  assert.ok(existsSync(join(env.MOONSHOT_MEMORY_HOME,'bindings.json')))
})
