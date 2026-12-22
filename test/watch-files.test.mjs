import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { discoverImports } from '../dist/domain/watch-imports.js'

function fixture(t) {
  const previous = process.cwd()
  const dir = fs.realpathSync.native(fs.mkdtempSync(resolve('watch-files-')))
  const root = join(dir,'project')
  const path = name => join(root,name)
  function save(name,text='1') {
    fs.mkdirSync(dirname(path(name)),{recursive:true})
    fs.writeFileSync(path(name),text)
  }
  save('run/rate.json')
  process.chdir(path('run'))
  t.after(()=>{
    process.chdir(previous)
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  function scan(code) {
    save('run/main.ts',code)
    return discoverImports(root,['main.ts'])
  }
  return {root,path,save,scan}
}

test('relative strings use check cwd through imports, with duplicate JSON leaves and no execution',t=>{
  const {save,root} = fixture(t)
  save('src/rate.json','2')
  save('run/요율 설정.json','3')
  save('src/multiply.cjs',[
    "throw Error('never execute')",
    "const rate = Number(require('node:fs').readFileSync('rate.json','utf8'))",
    "require('fs').readFileSync('./rate.json')",
    "require('fs').readFileSync('요율 설정.json')"
  ].join('\n'))
  save('run/main.ts',"import '../src/multiply.cjs'")
  const run = ()=>discoverImports(root,['main.ts'])
  const before = run()
  assert.deepEqual(before.issues,{})
  assert.deepEqual(before.added.sort(),['run/rate.json','run/요율 설정.json','src/multiply.cjs'])
  save('src/rate.json','4')
  assert.deepEqual(run().snapshots,before.snapshots)
  save('run/rate.json','5')
  assert.notDeepEqual(run().snapshots,before.snapshots)
})

test('only proven fs objects and readers supply paths',t=>{
  const {scan} = fixture(t)
  for (const expression of [
    "const f = require('fs'); f.readFileSync",
    "const {readFileSync} = require('node:fs'); readFileSync",
    "const {readFileSync: load} = require('fs'); load",
    "const load = require('fs').readFileSync; load",
    "const f = require('fs'); const load = f.readFileSync; load",
    "import f from 'node:fs'; f.readFileSync",
    "import * as files from 'fs'; files.readFileSync",
    "import * as ns from 'fs'; const {default:{readFileSync:load}}=ns; load",
    "import {readFileSync as load} from 'node:fs'; load",
    "import {readFileSync} from 'fs'; readFileSync"
  ]) {
    const result = scan(expression+"('rate.json','utf8')")
    assert.deepEqual(result.issues,{},expression)
    assert.deepEqual(result.added,['run/rate.json'],expression)
    assert.deepEqual(result.outside,{builtin:1,packages:0})
  }
  const unrelated = scan([
    "import fs, {writeFileSync} from 'fs'",
    "fs.statSync('rate.json'); writeFileSync('rate.json','')",
    "require('fs').appendFileSync('runs','x')",
    "let output = require('fs'); output.writeFileSync('runs','x')",
    "other.readFileSync('rate.json'); const text = \"fs.readFileSync('rate.json')\"",
    "// fs.readFileSync('rate.json')"
  ].join('\n'))
  assert.deepEqual(unrelated.issues,{})
  assert.deepEqual(unrelated.added,[])
})

test('awaited fs imports expose namespace reads and destructured aliases only',t=>{
  const {scan} = fixture(t)
  for (const expression of [
    "const fs = await import('node:fs'); fs.readFileSync",
    "const {readFileSync: load} = await import('fs'); load",
    "const fs = await import('fs'); fs.default.readFileSync",
    "(await import('node:fs')).readFileSync"
  ]) {
    const literal = scan(expression+"('rate.json')")
    assert.deepEqual(literal.added,['run/rate.json'],expression)
    assert.equal(literal.complete,true)
    assert.deepEqual(literal.outside,{builtin:1,packages:0})
    const dynamic = scan(expression+'(name)')
    assert.equal(dynamic.complete,false,expression)
    assert.deepEqual(dynamic.issues,{dynamic:1})
    assert.deepEqual(dynamic.added,[])
  }
  const write = scan("const fs = await import('node:fs'); fs.writeFileSync(name,'2')")
  assert.equal(write.complete,true)
  assert.deepEqual(write.added,[])
})

test('TypeScript import equals follows only builtin fs value bindings',t=>{
  const {scan} = fixture(t)
  for (const name of ['fs','node:fs']) {
    const prefix = `import files = require('${name}'); `
    const literal = scan(prefix+"files.readFileSync('rate.json')")
    assert.equal(literal.complete,true)
    assert.deepEqual(literal.added,['run/rate.json'])
    assert.deepEqual(literal.outside,{builtin:1,packages:0})
    for (const [code,issue] of [
      ['files.readFileSync(name)','dynamic'],
      ["function f(files){files.readFileSync('rate.json')}",'dynamic'],
      ["files.readFileSync('credentials.json')",'blocked']
    ]) {
      const result = scan(prefix+code)
      assert.equal(result.complete,false,code)
      assert.deepEqual(result.issues,{[issue]:1},code)
      assert.deepEqual(result.added,[],code)
    }
    const write = scan(prefix+"files.writeFileSync('rate.json','2')")
    assert.equal(write.complete,true)
    assert.deepEqual(write.added,[])
  }
  for (const code of [
    "import type files = require('fs'); type F = typeof files",
    "import files = require('other'); files.readFileSync('rate.json')"
  ]) {
    const result = scan(code)
    assert.equal(result.complete,true)
    assert.deepEqual(result.added,[])
  }
})

test('a mutable output binding does not obscure independent static reads',t=>{
  const {scan} = fixture(t)
  const output = "let output=require('fs'); output.writeFileSync('runs','x');"
  const input = "require('node:fs').readFileSync('rate.json')"
  for (const code of [output+input,input+';'+output]) {
    const result = scan(code)
    assert.deepEqual(result.issues,{})
    assert.deepEqual(result.added,['run/rate.json'])
  }
})

test('namespace default reads cannot silently disappear',t=>{
  const {scan} = fixture(t)
  const prefix = "import * as fs from 'node:fs'; fs.default.readFileSync"
  const dynamic = scan(prefix+'(name)')
  assert.deepEqual(dynamic.issues,{dynamic:1})
  assert.equal(dynamic.complete,false)
  assert.deepEqual(dynamic.added,[])
  const literal = scan(prefix+"('rate.json')")
  assert.equal(literal.complete,true)
  assert.deepEqual(literal.added,['run/rate.json'])
})

test('namespace default destructuring follows the module binding',t=>{
  const {scan} = fixture(t)
  const prefix = "import * as ns from 'node:fs'; const {default: fs}=ns; "
  const literal = scan(prefix+"fs.readFileSync('rate.json')")
  assert.deepEqual(literal.added,['run/rate.json'])
  assert.equal(literal.complete,true)
  const write = scan(prefix+"fs.writeFileSync('runs','x')")
  assert.deepEqual(write.added,[])
  assert.equal(write.complete,true)
  for (const code of ["fs.readFileSync(name)","function f(fs){fs.readFileSync('rate.json')}"]) {
    const result = scan(prefix+code)
    assert.deepEqual(result.issues,{dynamic:1})
    assert.deepEqual(result.added,[])
    assert.equal(result.complete,false)
  }
  const blocked = scan(prefix+"fs.readFileSync('credentials.json')")
  assert.deepEqual(blocked.issues,{blocked:1})
  assert.deepEqual(blocked.added,[])
})

test('shadowing, mutation and indirect reads cannot authorize a path',t=>{
  const {scan} = fixture(t)
  for (const code of [
    "function f(require){ require('fs').readFileSync('rate.json') }",
    "const fs=require('fs'); function f(fs){fs.readFileSync('rate.json')}",
    "function f(){const fs=require('fs')} fs.readFileSync('rate.json')",
    "import {readFileSync as read} from 'fs'; {const read = fake; read('rate.json')}",
    "let fs=require('fs'); fs=other; fs.readFileSync('rate.json')",
    "const fs=require('fs'); fs.readFileSync=fake; fs.readFileSync('rate.json')",
    "const {readFileSync:read}=require('fs'); read=fake; read('rate.json')",
    "require('fs')[method]('rate.json')",
    "require('fs').readFileSync(name)",
    "require('fs').readFileSync(new URL('./rate.json',import.meta.url))"
  ]) {
    const result = scan(code)
    assert.deepEqual(result.added,[],code)
    assert.deepEqual(result.issues,{dynamic:1},code)
  }
})

test('conditional, missing, unsupported and excessive reads make discovery incomplete',t=>{
  const {scan,save} = fixture(t)
  save('run/rate.js')
  const result = scan(`const fs=require('fs')
    if (ok) fs.readFileSync('rate.json')
    fs.readFileSync('absent.json')
    fs.readFileSync('rate')
    fs.readFileSync('rate.js')`)
  assert.deepEqual(result.issues,{conditional:1,missing:1,unsupported:2})
  assert.equal(result.complete,false)
  assert.deepEqual(result.added,['run/rate.json'])
  assert.deepEqual(scan("const fs=require('fs');"+"fs.readFileSync('rate.json');".repeat(4096)).issues,{references:1})
  save('run/rate.json',Buffer.alloc(1024*1024+1))
  assert.deepEqual(scan("require('fs').readFileSync('rate.json')").issues,{bytes:1})
})

test('blocked JSON and link traversals are neither opened nor reported',t=>{
  const {path,save,scan} = fixture(t)
  const names = ['../../private.json','../.git/config.json','.env.local.json','server.key.json',
    'credentials.json','service-account.json','private_key.json','token.json','nested/data.json']
  for (const name of names) save('run/'+name)
  save('run/nested/.git')
  fs.symlinkSync(dirname(path('run')),path('run/link'),'junction')
  fs.linkSync(path('../private.json'),path('run/alias.json'))
  names.push('link/run/rate.json','link/../rate.json','alias.json',path('run/rate.json'))
  scan('')
  const original = fs.openSync
  const opened = []
  fs.openSync = function(name,...args) {
    opened.push(name)
    return original.call(this,name,...args)
  }
  syncBuiltinESMExports()
  try {
    const result = scan(names.map(name=>"require('fs').readFileSync("+JSON.stringify(name)+")").join('\n'))
    assert.deepEqual(opened,[path('run/main.ts')])
    assert.deepEqual(result.added,[])
    assert.equal(result.complete,false)
    assert.equal(Object.values(result.issues).reduce((a,b)=>a+b,0),names.length)
    assert.doesNotMatch(JSON.stringify(result),/private|credentials|token|server|alias|nested|link|rate\.json/)
  } finally { fs.openSync = original; syncBuiltinESMExports() }
})
