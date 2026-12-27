import test from 'node:test'
import assert from 'node:assert/strict'
import fs,{writeFileSync,mkdirSync} from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {setup} from './auto-setup.mjs'
import {storeSession} from '../dist/store/sessions.js'
import {check} from '../dist/domain/check.js'
import {derive} from '../dist/store/episodes.js'
import {enableSync,runSync} from '../dist/adapters/sessions/sync.js'
function populate(binding, sessions, links) {
  const f = join(binding.root, 'app.txt')
  writeFileSync(f, 'v1\n')
  const keys = []
  const now = Date.now() - 86400_000
  for (let s = 0; s < sessions; s++) {
    const id = `sess-${s}`
    const events = Array.from({ length: 20 }, (_, i) => ({
      project_id: binding.project_id,
      role: i % 2 === 0 ? 'user' : 'assistant',
      visibility: 'public',
      observed_at: new Date(now + s * 60_000 + i * 1000).toISOString(),
      body: `Session ${s} message ${i}: discussing architecture and testing details for module ${s}.`
    }))
    const res = storeSession(binding, {
      project_id: binding.project_id,
      host: 'claude',
      session_id: id,
      start: 0,
      cursor: { format: 'jsonl', position: 1000, fingerprint: createHash('sha256').update(id).digest('hex') },
      events
    })
    keys.push(res.session_key)
  }
  for (let l = 0; l < links; l++) {
    const taskId = `task-${l}`
    const chk = check(binding, taskId, [f], [process.execPath, '-e', 'process.exit(0)'], undefined, `chk-${l}`)
    const input = { ranges: [{ session_key: keys[l], first_seq: 0, last_seq: 19 }], evidence_ids: [chk.evidence_id] }
    const preview = derive(binding, taskId, input)
    derive(binding, taskId, input, preview.digest)
  }
}


test('A11 an unchanged sync does not reopen settled segments',async t=>{
  const {binding}=setup(t)
  populate(binding,4,2)
  const path=join(binding.root,'scope.json'),root=join(binding.root,'empty')
  mkdirSync(root)
  writeFileSync(path,JSON.stringify([{source:'claude',root}]))
  enableSync(binding,path,enableSync(binding,path).digest)
  await runSync(binding,{},'manual')
  const read=fs.readFileSync
  let segments=0,links=0
  fs.readFileSync=function(path,...args){
    const file=String(path).replaceAll('\\','/')
    if(file.includes('/sessions/') && file.endsWith('.jsonl'))segments++
    if(file.includes('/session-links/') && file.endsWith('.json'))links++
    return read(path,...args)
  }
  syncBuiltinESMExports()
  try{
    const res=await runSync(binding,{},'manual')
    assert.equal(res.added_events,0)
    assert.deepEqual({segments,links},{segments:0,links:0})
    const project_id=binding.project_id
    storeSession(binding,{project_id,host:'claude',session_id:'late',start:0,
      cursor:{format:'jsonl',position:1,fingerprint:'f'.repeat(64)},
      events:[{project_id,role:'user',visibility:'public',body:'A later entry',observed_at:new Date().toISOString()}]})
    segments=0
    await runSync(binding,{},'manual')
    assert.equal(segments,1)
  }finally{fs.readFileSync=read;syncBuiltinESMExports()}
})
