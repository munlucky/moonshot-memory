import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { characters } from '../dist/domain/characters.js'

const ucs2length = createRequire(import.meta.url)('ajv/dist/runtime/ucs2length').default

test('the character count equals the one of the schema library',()=>{
  const parts = ['','a','한','\u{1f600}','\ud83d','\ude00','é','\uffff']
  for (const a of parts) for (const b of parts) for (const c of parts) for (const d of parts)
    assert.equal(characters(a+b+c+d),ucs2length(a+b+c+d),JSON.stringify(a+b+c+d))
})

// A private copy, so that a test can damage the kept code of its own package only.
function copy(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(),'moonmem-server-start-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const pkg = join(dir,'pkg'), root = join(dir,'project'), entry = join(pkg,'dist/cli/main.js')
  mkdirSync(root)
  for (const name of ['package.json','docs/sot/index.sql','docs/sot/mcp-tools.v1.json']) cpSync(name,join(pkg,name))
  cpSync('dist',join(pkg,'dist'),{recursive:true,filter:path=>!path.includes('.cache')})
  const env = {...process.env,MOONSHOT_MEMORY_HOME:join(dir,'home')}
  for (const name of ['MOONSHOT_MEMORY_BINDING','NODE_COMPILE_CACHE','NODE_DISABLE_COMPILE_CACHE']) delete env[name]
  const bound = spawnSync(process.execPath,[entry,'bind','--root','.','--json'],{cwd:root,env,encoding:'utf8'})
  assert.equal(bound.status,0,bound.stderr)
  env.MOONSHOT_MEMORY_BINDING = JSON.parse(bound.stdout).binding_id
  const messages = [
    {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'t',version:'1'}}},
    {jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',id:2,method:'tools/list',params:{}},
    {jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'memory_handoff',arguments:{task_id:'T',request_id:'11111111-1111-4111-8111-111111111111',evidence_ids:[],progress:'저장함',next_action:'다음'}}},
    {jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'memory_recall',arguments:{query:'없는말'}}},
    {jsonrpc:'2.0',id:5,method:'tools/call',params:{name:7}},
    {jsonrpc:'2.0',id:6,method:'no/such'}
  ]
  const session = async (more={}) => {
    const child = spawn(process.execPath,[entry,'serve'],{cwd:root,env:{...env,...more},windowsHide:true})
    let out = '', err = ''
    child.stderr.on('data',d=>{ err+=d })
    const closed = new Promise(r=>child.once('close',r))
    const waiting = new Map()
    child.stdout.on('data',d=>{
      out += d
      for (const line of out.split('\n').slice(0,-1)) { const m=JSON.parse(line); waiting.get(m.id)?.(m) }
    })
    const answers = []
    for (const m of messages) {
      const answer = m.id && new Promise((r,no)=>{ waiting.set(m.id,r); closed.then(()=>no(Error('closed '+err))) })
      child.stdin.write(JSON.stringify(m)+'\n')
      if (answer) answers.push(await answer)
    }
    child.stdin.end()
    assert.equal(await closed,0,err)
    return answers
  }
  return {pkg,session,cache:join(pkg,'dist/.cache')}
}

test('kept server code is optional: missing, damaged, foreign and forbidden copies give the same answers',async t=>{
  const {pkg,session,cache} = copy(t), kept = () => readdirSync(cache).filter(name=>/^serve-.*\.bin$/.test(name))
  await session() // saves the record once
  rmSync(cache,{recursive:true,force:true})
  const first = await session()
  assert.equal(first[2].result.structuredContent?.status,'saved',JSON.stringify(first[2]))
  assert.ok(first[4].error)
  assert.equal(first[5].error.code,-32601)
  const [name] = kept(), path = join(cache,name), good = readFileSync(path)
  assert.deepEqual(readdirSync(cache).filter(name=>name.endsWith('.tmp')),[])
  assert.deepEqual(await session(),first)
  assert.deepEqual(readFileSync(path),good) // a complete copy is not written again
  for (const bytes of [Buffer.alloc(0),good.subarray(0,40),good.subarray(0,good.length>>1),Buffer.from(good).fill(0x5a,good.length>>1)]) {
    writeFileSync(path,bytes)
    assert.deepEqual(await session(),first)
    assert.ok(readFileSync(path).length>good.length/2)
  }
  rmSync(cache,{recursive:true})
  assert.deepEqual(await session({NODE_DISABLE_COMPILE_CACHE:'1'}),first)
  writeFileSync(cache,'not a folder')
  assert.deepEqual(await session(),first)
  assert.equal(readFileSync(cache,'utf8'),'not a folder')
  rmSync(cache)
  // A new release of the same length must not run the old code.
  await session()
  const code = join(pkg,'dist/cli/serve.js'), text = readFileSync(code,'utf8')
  assert.ok(text.includes('"moonmem"'))
  writeFileSync(code,text.replaceAll('"moonmem"','"moonmeM"'))
  assert.equal((await session())[0].result.serverInfo.name,'moonmeM')
})
