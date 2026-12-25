import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { withQuery } from '../dist/store/recall-index.js'
import { openWork } from '../dist/domain/handoffs.js'

const entry = resolve('dist/cli/main.js')
function setup(t) {
  const temp = mkdtempSync(join(tmpdir(),'moonmem-work-')), old = process.env.MOONSHOT_MEMORY_HOME
  const home = process.env.MOONSHOT_MEMORY_HOME = join(temp,'home'), root = join(temp,'project')
  t.after(() => {
    if (old === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = old
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  mkdirSync(root)
  const raw = (args,input) => spawnSync(process.execPath,[entry,...args],{cwd:root,encoding:'utf8',input:input ? JSON.stringify(input) : '',
    env:{...process.env,MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:'',CLAUDE_CODE_ENTRYPOINT:'',CLAUDE_CODE_SESSION_ATTENDED:''}})
  const cli = (args,input) => {
    const r = raw([...args,'--json'],input)
    assert.equal(r.status,0,args.join(' ')+r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }
  cli(['init'])
  const binding = {...cli(['bind','--root',root]),root}
  let n = 0
  const save = (task_id,extra) => cli(['handoff'],{request_id:'h'+n++,task_id,progress:'Started.',next_action:'Write it.',evidence_ids:[],...extra}).handoff_id
  return {raw,cli,binding,save,hook:() => raw(['hook-context','--host','claude']).stdout}
}

test('each open task keeps its own goal and plan, first in the context, until it is closed',t => {
  const {cli,save,hook} = setup(t)
  const {proposal_id:id} = cli(['propose'],{request_id:'p',task_id:'x',kind:'preference',basis:'user_statement',claim:'Use tabs.',evidence_ids:[]})
  cli(['approve',id,'--digest',cli(['review',id]).digest])
  assert.ok(!hook().includes('Open work'))
  save('notes',{})
  assert.ok(!hook().includes('Open work'),'a handoff without a goal stays behind memory_resume')

  const first = save('login',{goal:'Ship the new login.',plan:['[done] Draw the form','Wire the API']})
  save('docs',{goal:'Rewrite the guide.'})
  // An update that repeats neither goal nor plan keeps both.
  const second = save('login',{previous_id:first,progress:'Form done.',next_action:'Call the API.'})
  const text = hook(), at = x => text.indexOf(x)
  for (const x of ['Goal: Ship the new login.','2. Wire the API','Next: Call the API.','Goal: Rewrite the guide.']) assert.ok(at(x)>0,x)
  assert.ok(text.startsWith('Moonshot Memory keeps the goal') && at('Open work')<at('Use tabs.') && at('Use tabs.')>at('Rewrite the guide.'))
  assert.equal(text.split('## login').length,2)

  // A new goal for one task leaves the other alone.
  save('login',{previous_id:second,goal:'Only fix the old login.'})
  assert.ok(hook().includes('Only fix the old login.') && !hook().includes('Ship the new login.') && hook().includes('Rewrite the guide.'))
  cli(['close','--task','login'])
  assert.ok(!hook().includes('login') && hook().includes('Rewrite the guide.'))
})

test('old and excess tasks do not crowd the context',t => {
  const {binding,save} = setup(t)
  for (let i=0;i<5;i++) save('task'+i,{goal:'목표 '+i+' '+'가'.repeat(150)})
  const show = (...args) => withQuery(binding,p => openWork(p,...args))
  assert.equal(show(4000).match(/^## /gm).length,3)
  assert.ok(show(4000).includes('More open tasks are not shown'))
  assert.ok(Buffer.byteLength(show())<=2700)
  assert.equal(show(2500,Date.now()+15*86400_000),'')
})
