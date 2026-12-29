import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A private copy, so that a test can change the kept code of its own package only.
function copy(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(),'moonmem-kept-code-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const pkg = join(dir,'pkg'), root = join(dir,'project'), cache = join(pkg,'dist/.cache')
  mkdirSync(root)
  for (const name of ['package.json','docs/sot/index.sql','docs/sot/mcp-tools.v1.json']) cpSync(name,join(pkg,name))
  cpSync('dist',join(pkg,'dist'),{recursive:true,filter:path=>!path.includes('.cache')})
  const env = {...process.env,MOONSHOT_MEMORY_HOME:join(dir,'home')}
  for (const name of ['MOONSHOT_MEMORY_BINDING','NODE_COMPILE_CACHE','NODE_DISABLE_COMPILE_CACHE']) delete env[name]
  const entry = join(pkg,'dist/cli/main.js')
  const options = {cwd:root,env,encoding:'utf8',input:'',windowsHide:true}
  const run = (args,more={}) => {
    const {status,stdout,stderr} = spawnSync(process.execPath,[entry,...args],{...options,env:{...env,...more}})
    return {status,stdout,stderr}
  }
  const kept = name => readdirSync(cache).filter(file=>file.startsWith(name) && file.endsWith('.bin')).map(file=>join(cache,file))
  return {pkg,root,env,entry,run,cache,kept}
}

test('a failed run leaves an entry only until the first good run, which is not written again',t=>{
  const {run,kept} = copy(t)
  assert.equal(run(['status','--json']).status,3) // no binding yet
  const [path] = kept('inspect-status-')
  const poor = readFileSync(path)
  assert.equal(run(['status','--json']).status,3)
  assert.deepEqual(readFileSync(path),poor)
  assert.equal(run(['bind','--root','.','--json']).status,0)
  const first = run(['status','--json'])
  assert.equal(first.status,0)
  const good = readFileSync(path)
  assert.ok(good.length>poor.length)
  assert.deepEqual(run(['status','--json']),first)
  assert.equal(run(['status','--bad']).status,2)
  assert.deepEqual(readFileSync(path),good)
})

test('the name of an entry never comes from free text',t=>{
  const {run,cache} = copy(t)
  assert.equal(run(['../../escape','--json']).status,2)
  assert.equal(run(['nonsense','--json']).status,2)
  assert.deepEqual(readdirSync(cache).map(name=>name.replace(/-v\d.*/,'')),['app-other'])
})

test('commands that start together leave one whole entry',async t=>{
  const {run,root,env,entry,cache,kept} = copy(t)
  assert.equal(run(['bind','--root','.','--json']).status,0)
  const expected = run(['resume','--json'])
  rmSync(cache,{recursive:true,force:true})
  const answers = await Promise.all(Array.from({length:6},()=>new Promise(done=>{
    const child = spawn(process.execPath,[entry,'resume','--json'],{cwd:root,env,windowsHide:true})
    let stdout = ''
    child.stdout.on('data',data=>{ stdout+=data })
    child.once('close',status=>done({status,stdout}))
    child.stdin.end()
  })))
  for (const answer of answers) assert.deepEqual(answer,{status:expected.status,stdout:expected.stdout})
  assert.equal(kept('query-resume-').length,1)
  assert.deepEqual(readdirSync(cache).filter(name=>name.endsWith('.tmp')),[])
  assert.deepEqual(run(['resume','--json']),expected)
})

test('without the cache, and with an entry of other code, the answers are the same',t=>{
  const {run,kept,cache} = copy(t)
  assert.equal(run(['bind','--root','.','--json']).status,0)
  const commands = [['resume','--json'],['review','--json'],['status','--summary']]
  const expected = commands.map(args=>run(args))
  const before = readdirSync(cache).map(name=>statSync(join(cache,name)).mtimeMs)
  assert.deepEqual(commands.map(args=>run(args,{NODE_DISABLE_COMPILE_CACHE:'1'})),expected)
  assert.deepEqual(readdirSync(cache).map(name=>statSync(join(cache,name)).mtimeMs),before)
  // The digest of an entry covers the source it was made from.
  writeFileSync(kept('query-resume-')[0],readFileSync(kept('inspect-review-')[0]))
  assert.deepEqual(commands.map(args=>run(args)),expected)
  // Code for other V8 flags is refused by V8 itself.
  assert.deepEqual(commands.map(args=>run(args,{NODE_OPTIONS:'--jitless'})),expected)
})
