import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A private copy, so that a test can damage the compiled code of its own package only.
function copy(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(),'moonmem-startup-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const pkg = join(dir,'pkg'), root = join(dir,'project')
  mkdirSync(root)
  for (const name of ['package.json','docs/sot/index.sql','docs/sot/mcp-tools.v1.json']) cpSync(name,join(pkg,name))
  cpSync('dist',join(pkg,'dist'),{recursive:true,filter:path=>!path.includes('.cache')})
  const env = {...process.env,MOONSHOT_MEMORY_HOME:join(dir,'home')}
  for (const name of ['MOONSHOT_MEMORY_BINDING','NODE_COMPILE_CACHE','NODE_DISABLE_COMPILE_CACHE']) delete env[name]
  const run = (args,more={}) => spawnSync(process.execPath,[join(pkg,'dist/cli/main.js'),...args],{cwd:root,env,encoding:'utf8',input:'',windowsHide:true,...more})
  assert.equal(run(['bind','--root','.','--json']).status,0)
  return {dir,pkg,run,cache:join(pkg,'dist/.cache')}
}
const files = dir => readdirSync(dir,{recursive:true}).map(name=>join(dir,name)).filter(path=>statSync(path).isFile())
const commands = [['status','--json'],['review','--json'],['recall','x','--json'],['resume','--json'],['status','--summary'],['hook-context','--json'],['review','--bad'],['recall']]
const answers = run => commands.map(args=>{ const {status,stdout,stderr} = run(args); return {status,stdout,stderr} })

test('compiled code is optional: missing, damaged and unusable copies give the same answers',t=>{
  const {pkg,run,cache} = copy(t)
  answers(run) // the first commands create the index
  rmSync(cache,{recursive:true,force:true})
  const first = answers(run)
  assert.equal(first[0].status,0,first[0].stdout+first[0].stderr)
  assert.ok(files(cache).length>=3)
  assert.deepEqual(answers(run),first)
  for (const path of files(cache)) {
    const bytes = readFileSync(path)
    writeFileSync(path,bytes.fill(0x5a,Math.min(64,bytes.length>>1)))
  }
  assert.deepEqual(answers(run),first)
  for (const path of files(cache)) writeFileSync(path,'')
  assert.deepEqual(answers(run),first)
  rmSync(cache,{recursive:true,force:true})
  writeFileSync(cache,'not a folder')
  assert.deepEqual(answers(run),first)
  assert.equal(readFileSync(cache,'utf8'),'not a folder')
  rmSync(cache)
  // A new release of the same length must not run the old code.
  answers(run)
  const path = join(pkg,'dist/cli/inspect.js')
  writeFileSync(path,readFileSync(path,'utf8').replaceAll('index_state','index_stale'))
  assert.match(run(['status','--json']).stdout,/index_stale/)
})

test('a link in place of the compiled code is not followed',t=>{
  const {dir,run,cache} = copy(t), other = join(dir,'other')
  rmSync(cache,{recursive:true,force:true})
  mkdirSync(other)
  symlinkSync(other,cache,'junction')
  assert.equal(run(['status','--json']).status,0)
  assert.deepEqual(readdirSync(other),[])
})

test('a file receives the same bytes as a pipe',t=>{
  const {dir,run} = copy(t)
  for (const args of [['--version'],['--help'],['status','--json'],['recall']]) {
    const path = join(dir,'out'), fd = openSync(path,'w')
    const {status} = run(args,{stdio:['ignore',fd,'pipe']})
    closeSync(fd)
    const piped = run(args)
    assert.equal(status,piped.status)
    assert.equal(readFileSync(path,'utf8'),piped.stdout)
    assert.ok(piped.stdout.endsWith('\n'))
  }
  assert.ok(existsSync(join(dir,'home')))
})
