import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync, renameSync, mkdtempSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep, dirname } from 'node:path'
import { homedir } from 'node:os'
import assert from 'node:assert/strict'

export const sha256=file=>createHash('sha256').update(readFileSync(file)).digest('hex')
export function run(cwd,cmd,args,env=process.env,timeout=180000) {
  const r=spawnSync(cmd,args,{cwd,env,windowsHide:true,timeout,maxBuffer:16*1024*1024})
  if (r.status!==0) {
    const code=/npm error code ([A-Z0-9_]+)/.exec(r.stderr?.toString() ?? '')?.[1]
    throw Error([cmd,...args.slice(0,3),'failed',code ?? r.error?.code ?? r.status].join(' '))
  }
  return r.stdout
}
export function npm(cwd,args,env=process.env,timeout) {
  return run(cwd,process.execPath,[process.env.npm_execpath,...args],env,timeout).toString()
}
export function pack(build,output,commit,env=process.env) {
  assert.match(commit,/^[0-9a-f]{40}$/)
  const [archive]=JSON.parse(npm(build,['pack','--cache',join(output,'cache'),'--ignore-scripts','--pack-destination',output,'--json'],env))
  assert.equal(archive.name,'moonshot-memory')
  const files={}
  for (const {path} of archive.files) {
    assert.match(path,/^(node_modules\/|dist\/.*\.js$|docs\/sot\/(index.sql|mcp-tools.v1.json)$|package.json$|README.md$|LICENSE$)/)
    if (!path.startsWith('node_modules/')) files[path]=sha256(join(build,path))
  }
  for (const key of ['dist/cli/main.js','docs/sot/index.sql','docs/sot/mcp-tools.v1.json']) assert.ok(files[key])
  const receipt={commit,version:archive.version,node:process.version,archive:archive.filename,
    sha256:sha256(join(output,archive.filename)),files}
  writeFileSync(join(output,'release.json'),JSON.stringify(receipt,null,2),{flag:'wx'})
  return receipt
}

function separate(a,b) {
  for (const rel of [relative(a,b),relative(b,a)])
    assert.ok(isAbsolute(rel) || rel==='..' || rel.startsWith('..'+sep),'overlapping directories')
}

export function install(folder,commit,expected,prefix,env=process.env) {
  assert.match(commit,/^[0-9a-f]{40}$/)
  assert.match(expected,/^[a-f0-9]{64}$/)
  const receipt=JSON.parse(readFileSync(join(folder,'release.json'),'utf8'))
  assert.equal(receipt.commit,commit)
  assert.equal(receipt.sha256,expected)
  assert.match(receipt.archive,/^moonshot-memory-[\w.-]+\.tgz$/)
  const archive=resolve(folder,receipt.archive)
  assert.equal(sha256(archive),expected)
  const memory=resolve(env.MOONSHOT_MEMORY_HOME || join(homedir(),'.moonshot-memory'))
  const share=env.MOONSHOT_MEMORY_SHARE
  function canonical(path) {
    if (existsSync(path)) return realpathSync.native(path)
    assert.notEqual(dirname(path),path)
    return join(canonical(dirname(path)),relative(dirname(path),path))
  }
  const target=join(canonical(resolve(prefix)),commit)
  for (const path of [memory,share].filter(Boolean)) separate(target,canonical(resolve(path)))
  const verify=dir=>{
    const pkg=join(dir,'node_modules','moonshot-memory')
    for (const path of ['dist/cli/main.js','docs/sot/index.sql','docs/sot/mcp-tools.v1.json']) assert.ok(receipt.files[path])
    for (const [path,digest] of Object.entries(receipt.files)) {
      assert.ok(!isAbsolute(path) && !path.includes('..'))
      assert.equal(sha256(join(pkg,path)),digest)
    }
    assert.ok(existsSync(join(dir,'node_modules','.bin',process.platform==='win32'?'moonmem.cmd':'moonmem')))
  }
  const installed={...receipt,target}
  if (!existsSync(target)) {
    mkdirSync(dirname(target),{recursive:true})
    const tmp=mkdtempSync(join(dirname(target),'.install-'))
    writeFileSync(join(tmp,'package.json'),'{"private":true,"name":"moonmem-local"}')
    // The first unpack of a new archive took over 3 minutes on Windows. A repeat took 24 seconds.
    npm(tmp,['install','--cache',join(dirname(target),'.npm-cache'),'--offline','--no-update-notifier',
      '--ignore-scripts','--no-audit','--no-fund',archive],env,900000)
    verify(tmp)
    writeFileSync(join(tmp,'installed.json'),JSON.stringify(installed,null,2))
    renameSync(tmp,target)
  }
  assert.deepEqual(JSON.parse(readFileSync(join(target,'installed.json'),'utf8')),installed)
  verify(target)
  return {target,commit,sha256:expected,memory,share,bin:join(target,'node_modules','.bin'),
    entry:join(target,'node_modules','moonshot-memory','dist','cli','main.js')}
}
