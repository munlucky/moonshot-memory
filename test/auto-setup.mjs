import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { storeSession } from '../dist/store/sessions.js'
import { runAuto } from '../dist/store/auto-loop.js'

export const entry = resolve('dist/cli/main.js')
export function setup(t) {
  const temp = mkdtempSync(join(tmpdir(),'moonmem-auto-')), old = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(temp,'home'), root = join(temp,'project')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  mkdirSync(root)
  // The tests themselves may run inside an agent, whose marks must not leak in.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE/.test(k)))
  const raw = (...args) => spawnSync(process.execPath,[entry,...args],{cwd:root,encoding:'utf8',input:setup.input?JSON.stringify({cwd:root,...setup.input}):args.includes('agy')?JSON.stringify({cwd:root}):'',
    env:{...clean,...setup.extra,MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:'',MOONSHOT_MEMORY_AUTO_CHILD:'1'}})
  const cli = (...args) => {
    const r = raw(...args,'--json')
    assert.equal(r.status,0,args.join(' ')+r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }
  cli('init')
  const binding = {...cli('bind','--root',root),root}
  const say = (id,days,body,host='claude',start=0,role='user') => storeSession(binding,{project_id:binding.project_id,host,session_id:id,start,
    ...(start && {previous:createHash('sha256').update(id+(start-1)).digest('hex')}),
    cursor:{format:'jsonl',position:10+start,fingerprint:createHash('sha256').update(id+start).digest('hex')},
    events:[{project_id:binding.project_id,role,visibility:'public',observed_at:new Date(Date.now()-days*86400_000).toISOString(),body}]})
  const asked = []
  const run = answer => runAuto(binding,(host,system,transcript) => {
    asked.push([host,transcript])
    return {ok:true,limit:false,cost_usd:0,text:JSON.stringify(answer(transcript,host))}
  })
  return {raw,cli,binding,say,run,asked}
}
export const item = (type,claim,quote,extra={}) => ({type,claim,evidence_quotes:[quote],reason:'',...extra})

// The lines of the temporary section: id and text.
export const lines = text => [...(text.split('Unconfirmed temporary memory')[1] ?? '').matchAll(/^- \[([0-9a-f]{8})\] (.+)$/gm)].map(m => [m[1],m[2]])
