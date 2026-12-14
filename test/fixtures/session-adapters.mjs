import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { bind } from '../../dist/store/bindings.js'

export const timestamp='2026-12-13T00:00:00.000Z'
export const marker='SYNTHETIC_SECRET_MARKER'
export const lines=rows=>rows.map(row=>JSON.stringify({timestamp,...row})+'\n').join('')
export function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'moonmem-adapters-'))
  const prior=process.env.MOONSHOT_MEMORY_HOME
  const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,'home')
  t.after(()=>{
    if (prior===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=prior
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const root=join(temp,'작업')
  mkdirSync(root)
  const binding=bind(root)
  function file(name,bytes) {
    const path=join(temp,name)
    writeFileSync(path,bytes)
    return path
  }
  function cli(host,source) {
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),'session','scan','--host',host,
      '--source',source,'--dry-run'],{cwd:root,encoding:'utf8',timeout:8000})
    assert.equal(r.status,0)
    assert.ok(!r.stdout.includes(marker) && !r.stderr.includes(marker))
    return JSON.parse(r.stdout)
  }
  return {temp,home,root,binding,file,cli}
}
export const meta=cwd=>({type:'session_meta',payload:{id:'session',cwd,runtime_workspace_roots:[cwd],base_instructions:marker}})
export const completed=item=>({type:'event_msg',payload:{type:'item_completed',item}})
export const response=payload=>({type:'response_item',payload})
export const stop={type:'event_msg',payload:{type:'task_complete',last_agent_message:marker}}
