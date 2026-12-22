import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { discoverImports } from '../dist/domain/watch-imports.js'

const python = execFileSync(process.platform==='win32'?'py':'python3',
  [...(process.platform==='win32'?['-3']:[]),'-I','-S','-B','-c','import sys; print(sys.executable)'],
  {encoding:'utf8'}).trim()

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(resolve('python-watch-')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const root = join(dir,'프로젝트')
  const path = name=>join(root,name)
  function save(name,data='') {
    fs.mkdirSync(dirname(path(name)),{recursive:true})
    fs.writeFileSync(path(name),data)
  }
  return {path,save,root,scan:(...names)=>discoverImports(root,names.map(path),python)}
}

test('actual command fails after editing only the imported setting, snapshot changes',t=>{
  const {path,save,root,scan} = fixture(t)
  save('main.py','import config\nassert config.x == 1')
  save('config.py','x=1')
  const run = ()=>execFileSync(python,['-S','-B','main.py'],{cwd:root,stdio:'ignore'})
  run()
  const before = scan('main.py')
  assert.equal(before.complete,true)
  assert.deepEqual(before.added,['config.py'])
  save('config.py','x=2')
  assert.throws(run,e=>e.status===1)
  const after = scan('main.py')
  assert.deepEqual(after.snapshots[0],before.snapshots[0])
  assert.notEqual(after.snapshots[1].sha256,before.snapshots[1].sha256)
  assert.deepEqual(discoverImports(root,[path('main.py')]).issues,{python_required:1})
  save('main.js','export const x=1')
  assert.equal(discoverImports(root,[path('main.js')]).complete,true)
})

test('script and project roots, nested initializers, cycles, aliases and external names',t=>{
  const {save,scan} = fixture(t)
  save('도구/main.py','import local, shop.sub.calc as c\nimport math\nfrom third.party import a')
  save('도구/local.py','import shop')
  save('shop/__init__.py','from . import 설정')
  save('shop/설정.py','from .sub.calc import value')
  save('shop/sub/__init__.py','from .. import 설정')
  save('shop/sub/calc.py','from ..pkg import x as value')
  save('shop/pkg/__init__.py')
  save('shop/pkg/x.py','from ..설정 import rate')
  const r = scan('도구/main.py')
  assert.deepEqual(r.issues,{})
  assert.deepEqual(r.outside,{builtin:1,packages:1})
  assert.deepEqual(r.added.sort(),['도구/local.py','shop/__init__.py','shop/설정.py',
    'shop/sub/__init__.py','shop/sub/calc.py','shop/pkg/__init__.py','shop/pkg/x.py'].sort())
  save('shop/sub/leaf.py')
  assert.ok(scan('shop/sub/leaf.py').added.includes('shop/__init__.py'))
})

test('isolated helper reads bytes without evaluating project, dependencies or startup code',t=>{
  const {path,save,scan} = fixture(t)
  const effect = 'open('+JSON.stringify(path('effect'))+',"w").close()'
  for (const name of ['sitecustomize','usercustomize','ast','dep']) save(name+'.py',effect)
  save('main.py',effect+'\nimport dep\nraise RuntimeError("private")')
  const old = process.env.PYTHONPATH
  process.env.PYTHONPATH = path('')
  try {
    const r = scan('main.py')
    assert.equal(r.complete,true)
    assert.deepEqual(r.added,['dep.py'])
    assert.equal(fs.existsSync(path('effect')),false)
    assert.equal(fs.existsSync(path('__pycache__')),false)
  } finally {
    if (old===undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = old
  }
})

test('only Python uses the fixed helper, stdin matches the hashed snapshot and failure is opaque',t=>{
  const {save,scan,root,path} = fixture(t)
  const source = Buffer.from('message = "private"\r\n')
  save('main.py',source)
  save('main.ts','export const n=1')
  const original = childProcess.spawnSync
  const calls = []
  childProcess.spawnSync = (...args)=>{
    calls.push(args)
    return {error:new Error('private'),status:null,stderr:'private'}
  }
  syncBuiltinESMExports()
  try {
    assert.equal(scan('main.ts').complete,true)
    assert.equal(discoverImports(root,[path('main.py')]).complete,false)
    assert.equal(calls.length,0)
    const result = scan('main.py')
    assert.deepEqual(result.issues,{python_error:1})
    assert.doesNotMatch(JSON.stringify(result),/private/)
    assert.equal(calls.length,1)
    const [exe,args,options] = calls[0]
    assert.equal(exe,fs.realpathSync.native(python))
    assert.deepEqual(args.slice(0,4),['-I','-S','-B','-c'])
    assert.doesNotMatch(args.join(' '),/private|main\.py/)
    assert.deepEqual(options.input,source)
    assert.equal(options.maxBuffer,256*1024)
    assert.equal(options.timeout,2000)
    assert.equal(options.cwd,dirname(exe))
  } finally {
    childProcess.spawnSync = original
    syncBuiltinESMExports()
  }
})

test('unresolved references and invalid source fail closed without source diagnostics',t=>{
  const {save,scan} = fixture(t)
  save('pkg/__init__.py')
  save('pkg/sub/__init__.py')
  for (const [source,reason] of [
    ['from .sub import absent','missing'],['import sys as s\ns.path.clear()','dynamic'],
    ['from . import absent','missing'],['from ..bad import x','missing'],
    ['import pkg.missing','missing'],['from math import *','unsupported'],
    ['if flag:\n import math','conditional'],['def f():\n import os','conditional'],
    ['try:\n import optional\nexcept: pass','conditional'],
    ['import importlib as i\ni.import_module("private")','dynamic'],
    ['from importlib import import_module as f\nf(name)','dynamic'],
    ['loader=__import__\nloader(name)','dynamic'],['import sys\nsys.path.append("private")','dynamic'],
    ['private = (','parse'],[Buffer.from([255]),'parse'],['# coding: latin-1\npass','parse']
  ]) {
    save('pkg/run.py',source)
    const r = scan('pkg/run.py')
    assert.equal(r.complete,false)
    assert.ok(r.issues[reason],JSON.stringify(r.issues))
    assert.doesNotMatch(JSON.stringify(r),/private|SyntaxError|Traceback|python\.exe/)
  }
})

test('ambiguous roots, packages, namespace and native candidates',t=>{
  const {save,scan} = fixture(t)
  save('app/main.py','import duplicate, collision, ns.child, native, math')
  for (const name of ['duplicate.py','app/duplicate.py','collision.py','collision/__init__.py',
    'ns/child.py','native.pyd','math.py']) save(name)
  const r = scan('app/main.py')
  assert.deepEqual(r.issues,{ambiguous:3,unsupported:2})
  assert.deepEqual(r.added,[])
})

test('shared protection blocks links, nested checkout and protected names',t=>{
  const {save,scan,path,root} = fixture(t)
  save('main.py','import alias, linked, nested, credentials, node_modules')
  save('../hidden.py')
  fs.linkSync(path('../hidden.py'),path('alias.py'))
  fs.symlinkSync(dirname(root),path('linked'),'junction')
  save('nested/.git')
  save('nested/__init__.py')
  save('credentials.py')
  save('node_modules/__init__.py')
  const r = scan('main.py')
  assert.deepEqual(r.issues,{blocked:5})
  assert.deepEqual(r.added,[])
  assert.doesNotMatch(JSON.stringify(r),/hidden|credentials/)
})

test('reject untrusted interpreter paths before spawning, classify broken runtime',t=>{
  const {save,path,root} = fixture(t)
  save('main.py')
  save('local.exe')
  save('../outside.cmd')
  save('../outside.bat')
  fs.symlinkSync(root,path('../redirect'),'junction')
  const scan = exe=>discoverImports(root,[path('main.py')],exe)
  for (const exe of ['','python','./python.exe',path('local.exe'),path('../redirect/local.exe'),
    path('../outside.cmd'),path('../outside.bat'),path('../missing.exe')]) {
    assert.throws(()=>scan(exe),/INVALID_INPUT/)
  }
  assert.deepEqual(scan(process.execPath).issues,{python_error:1})
})

test('source bytes, shared reference count and process budget are bounded',t=>{
  const {save,scan} = fixture(t)
  save('main.py',Buffer.alloc(1024*1024+1))
  assert.deepEqual(scan('main.py').issues,{bytes:1})
  save('main.py','import os\n'.repeat(4097))
  assert.deepEqual(scan('main.py').issues,{references:1})
  save('main.py','import os')
  save('a.js','import "fs";'.repeat(4096))
  assert.ok(scan('a.js','main.py').issues.references)
  const names = Array.from({length:65},(_,i)=>'m'+i+'.py')
  for (const name of names) save(name)
  assert.ok(scan(...names).issues.python_limit)
})
