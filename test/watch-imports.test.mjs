import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { discoverImports } from '../dist/domain/watch-imports.js'

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'moonmem-watch-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:3}))
  const root = join(home,'project')
  fs.mkdirSync(root)
  const file = name => join(root,name)
  function save(name,data='') {
    fs.mkdirSync(dirname(file(name)),{recursive:true})
    fs.writeFileSync(file(name),data)
  }
  return {root,file,save,scan:(...names)=>discoverImports(root,names.map(file))}
}

test('explicit arbitrary files are opaque, cwd paths become project relative, no outside roots',t=>{
  const {save,root,scan} = fixture(t)
  save('src/test.txt','require("./missing")')
  const cwd = process.cwd()
  try {
    process.chdir(join(root,'src'))
    const result = discoverImports(root,['test.txt','./test.txt'])
    assert.deepEqual(result.explicit,['src/test.txt'])
    assert.equal(result.complete,true)
    assert.throws(()=>discoverImports(root,[]),/INVALID_INPUT/)
    assert.throws(()=>scan('../other.js'),/INVALID_INPUT/)
  } finally { process.chdir(cwd) }
})

test('static module forms, JSON leaf, cycles, duplicate edges, UTF-8, no execution',t=>{
  const {save,scan} = fixture(t)
  save('main.mts',[
    "import type {T} from './types.ts'",
    "export * from './view.tsx'",
    "export {a} from './lib/index.mjs'",
    "import('./lib/index.mjs')",
    "import 'node:fs'; import 'fs'; import '@org/lib/sub'; import 'zod'",
    "// require('./missing')",
    'const s = "import x from \'./missing\'"',
    "throw Error('never run')"
  ].join('\n'))
  save('types.ts',"export type T = string; import data = require('./data.cts')")
  save('data.cts',"module.exports = require('./요율 설정.json')")
  save('view.tsx',"import './a.jsx'; export const X = <div />")
  save('a.jsx',"export default <i/>")
  save('lib/index.mjs',"import '../main.mts'; export const a = 1")
  const data = JSON.stringify({text:"require('./missing')",rate:10})
  save('요율 설정.json',data)
  const r = scan('main.mts','a.jsx')
  assert.deepEqual(r.issues,{})
  assert.equal(r.complete,true)
  assert.deepEqual(r.outside,{builtin:2,packages:2})
  assert.deepEqual(r.added.sort(),['data.cts','lib/index.mjs','types.ts','view.tsx','요율 설정.json'])
  assert.equal(r.snapshots.length,7)
  assert.equal(r.snapshots.find(f=>f.path==='요율 설정.json').sha256,createHash('sha256').update(data).digest('hex'))
})

test('Stage 0 fee source unchanged but rate hash changes',t=>{
  const {save,scan} = fixture(t)
  save('fee.cjs',"module.exports = amount => amount * require('./rate.json').rate\n")
  save('rate.json','{"rate":1}')
  const before = scan('fee.cjs')
  save('rate.json','{"rate":2}')
  const after = scan('fee.cjs')
  assert.equal(before.complete && after.complete,true)
  assert.equal(before.snapshots[0].sha256,after.snapshots[0].sha256)
  assert.notEqual(before.snapshots[1].sha256,after.snapshots[1].sha256)
})

test('extensionless and index candidates must be unique, no package resolution',t=>{
  const {save,scan} = fixture(t)
  save('main.js',"require('./lib'); require('./tools'); require('./args')")
  save('lib/index.js')
  save('tools.ts')
  save('args.json','{}')
  assert.deepEqual(scan('main.js').added.sort(),['args.json','lib/index.js','tools.ts'])
  save('lib.js')
  save('tools.js')
  save('args/package.json','{"main":"../tools.js"}')
  const r = scan('main.js')
  assert.deepEqual(r.issues,{ambiguous:3})
  assert.deepEqual(r.added,[])
})

test('shadowed require and TypeScript substitution do not guess a local file',t=>{
  const {save,scan} = fixture(t)
  save('loader.js',"function load(require) { return require('./hidden.json') }")
  save('hidden.json','{}')
  save('entry.ts',"import './foo.js'")
  save('foo.js')
  save('foo.ts')
  const r = scan('loader.js','entry.ts')
  assert.deepEqual(r.issues,{dynamic:1,ambiguous:1})
  assert.deepEqual(r.added,[])
})

test('partial local scope never reports complete',t=>{
  const {save,scan} = fixture(t)
  save('main.cjs',[
    "if (flag) require('./a.js')", "flag && import('./a.js')",
    "require(name)", "import('./'+x)", "require('#internal')", "require('@/alias')",
    "require('./absent')", "require('./other.py')", "require('./syntax.js')"
  ].join('\n'))
  save('a.js')
  save('syntax.js','export const =')
  save('tsconfig.json','{"compilerOptions":{"paths":{"@/*":["./*"]}}}')
  const r = scan('main.cjs')
  assert.equal(r.complete,false)
  assert.deepEqual(r.issues,{conditional:2,dynamic:2,unsupported:3,missing:1,parse:1})
  assert.deepEqual(r.added.sort(),['a.js','syntax.js'])
})

function openedBy(action) {
  const original = fs.openSync
  const opened = []
  fs.openSync = function(path,...args) {
    opened.push(path)
    return original.call(this,path,...args)
  }
  syncBuiltinESMExports()
  try { return {result:action(),opened} }
  finally { fs.openSync = original; syncBuiltinESMExports() }
}

test('blocked files, nested checkouts, links and escapes are never opened or disclosed',t=>{
  const {save,scan,file,root} = fixture(t)
  const blocked = ['../private.json','./.git/config.js','./node_modules/data.js','./.env.secret.json',
    './secret.pem.js','./secret.key.json','./cert.crt.js','./nested/private.js','./nested2/private.js',
    './outside/private.json','./loop/loop/a.js','./alias.json','./outside/../private.json']
  for (const name of blocked.slice(0,9)) save(name,'{}')
  save('nested/.git','gitdir: elsewhere')
  save('nested2/.git/HEAD')
  save('private.json','{}')
  fs.symlinkSync(dirname(root),file('outside'),'junction')
  fs.symlinkSync(root,file('loop'),'junction')
  fs.linkSync(file('../private.json'),file('alias.json'))
  save('main.js',blocked.map(name=>'require('+JSON.stringify(name)+')').join('\n'))
  save('warmup.js')
  scan('warmup.js')
  const {result,opened} = openedBy(()=>scan('main.js'))
  assert.deepEqual(opened,[file('main.js')])
  assert.deepEqual(result.issues,{blocked:blocked.length})
  assert.deepEqual(result.added,[])
  assert.doesNotMatch(JSON.stringify(result),/private|secret|cert|nested|outside\/|loop|alias|node_modules/)
})

test('file identity checked before reading a replaced file',t=>{
  const {file,save,scan} = fixture(t)
  save('input.txt','a')
  const original = fs.openSync
  fs.openSync = function(path,...args) {
    fs.renameSync(file('input.txt'),file('old'))
    fs.copyFileSync(file('old'),file('input.txt'))
    return original.call(this,path,...args)
  }
  syncBuiltinESMExports()
  try { assert.deepEqual(scan('input.txt').issues,{unstable:1}) }
  finally { fs.openSync = original; syncBuiltinESMExports() }
})

test('file and byte bounds apply before opening excess inputs',t=>{
  const {save,scan} = fixture(t)
  const names = Array.from({length:257},(_,i)=>i+'.txt')
  for (const name of names) save(name)
  assert.deepEqual(scan(...names).issues,{files:1})
  for (const name of names.slice(0,9)) save(name,Buffer.alloc(1024*1024))
  save('large.txt',Buffer.alloc(1024*1024+1))
  const {opened,result} = openedBy(()=>scan('large.txt',...names.slice(0,9)))
  assert.equal(opened.length,8)
  assert.deepEqual(result.issues,{bytes:2})
})

test('depth and reference bounds limit recursive discovery',t=>{
  const {save,scan} = fixture(t)
  for (let i=0;i<=33;i++) save(i+'.js',"require('./"+(i+1)+".js')")
  const deep = scan('0.js')
  assert.equal(deep.added.length,32)
  assert.deepEqual(deep.issues,{depth:1})
  save('wide.js',"require('fs');".repeat(4097))
  assert.deepEqual(scan('wide.js').issues,{references:1})
})
