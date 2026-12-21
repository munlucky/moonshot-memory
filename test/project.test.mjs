import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, rmSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { requestId } from '../dist/domain/records.js'
import { forMcp, forServer } from '../dist/store/bindings.js'
import { fixture, input } from './fixtures/project.mjs'

function linked(t) {
  const f=fixture(t)
  const git=(...args)=>execFileSync('git',['-C',f.root,...args],{stdio:'pipe'})
  git('init','-q')
  git('-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','base')
  const other=join(f.dir,'linked tree')
  git('worktree','add','--detach',other)
  return {...f,other,git}
}

test('MCP checks live worktree ownership again after asynchronous Git probes',async t=>{
  const {root,other,env,run}=linked(t)
  const previous=process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME=env.MOONSHOT_MEMORY_HOME
  t.after(()=>{
    if(previous===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=previous
  })
  const owner=run(['bind','--root',root])
  const file=join(env.MOONSHOT_MEMORY_HOME,'bindings.json')
  const original=readFileSync(file)
  const all=JSON.parse(original)
  const pending=forMcp(owner.binding_id,root)
  all.find(b=>b.binding_id===owner.binding_id).project_id=randomUUID()
  writeFileSync(file,JSON.stringify(all))
  await assert.rejects(pending,{code:'UNBOUND'})
  writeFileSync(file,original)
  const peer=run(['bind','--root',other])
  assert.deepEqual(await forMcp(peer.binding_id,other),forServer(peer.binding_id,other))
  const peers=JSON.parse(readFileSync(file))
  peers.find(b=>b.binding_id===owner.binding_id).project_id=randomUUID()
  writeFileSync(file,JSON.stringify(peers))
  await assert.rejects(forMcp(peer.binding_id,other),{code:'UNBOUND'})
})

test('Git bind recognizes a linked checkout from below its root and rejects unrelated repositories',t=>{
  const {run,root,project_id,other,git,env}=linked(t)
  const sub=join(other,'sub')
  mkdirSync(sub)
  const original=run(['bind','--root',root])
  const linkedBinding=run(['bind'],undefined,0,sub)
  assert.equal(linkedBinding.project_id,project_id)
  assert.notEqual(linkedBinding.binding_id,original.binding_id)
  assert.deepEqual(run(['bind','--root',other]),linkedBinding)
  assert.equal(run(['doctor'],undefined,0,sub).binding_id,linkedBinding.binding_id)
  const impostor=join(root,'copy')
  mkdirSync(impostor)
  writeFileSync(join(impostor,'.git'),readFileSync(join(other,'.git')))
  assert.equal(run(['bind','--root',impostor],undefined,3).code,'CONFLICT')
  const nested=join(root,'linked tree')
  git('clone','-q',root,nested)
  assert.equal(run(['resume'],undefined,3,nested).code,'UNBOUND')
  assert.equal(run(['bind','--root',nested,'--project',project_id],undefined,3).code,'CONFLICT')
  assert.notEqual(run(['bind','--root',nested]).project_id,project_id)
  const file=join(env.MOONSHOT_MEMORY_HOME,'bindings.json')
  const all=JSON.parse(readFileSync(file))
  all.find(b=>b.binding_id===linkedBinding.binding_id).project_id=randomUUID()
  writeFileSync(file,JSON.stringify(all))
  assert.equal(run(['bind','--root',other],undefined,3).code,'CONFLICT')
  assert.equal(run(['resume'],undefined,3,sub).code,'UNBOUND')
})

test('removed linked checkout cannot disable survivors or lend its binding to a reused path',t=>{
  const {run,root,dir,other,git,project_id,env}=linked(t)
  const previous=process.env.MOONSHOT_MEMORY_HOME
  process.env.MOONSHOT_MEMORY_HOME=env.MOONSHOT_MEMORY_HOME
  t.after(()=>{
    if(previous===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=previous
  })
  const survivor=join(dir,'survivor')
  git('worktree','add','--detach',survivor)
  const register=cwd=>run(['bind'],undefined,0,cwd)
  const original=register(root), retired=register(other), live=register(survivor)
  const id=run(['handoff'],input('retained')).handoff_id
  const logs=join(dir,'logs'),scope=join(dir,'scope.json')
  mkdirSync(logs)
  writeFileSync(scope,JSON.stringify([{source:'codex',root:logs}]))
  const enable=['session','sync','enable','--source',scope]
  const preview=run([...enable,'--dry-run'],undefined,0,other)
  run([...enable,'--apply',preview.digest],undefined,0,other)
  const usable=()=>{
    for(const [cwd,b] of [[root,original],[survivor,live]]) {
      assert.equal(run(['resume'],undefined,0,cwd).handoffs[0].id,id)
      assert.deepEqual(register(cwd),b)
    }
  }
  const denied=()=>{
    assert.throws(()=>forServer(retired.binding_id),{code:'UNBOUND'})
    for(const args of [['resume'],['session','sync','run'],['session','sync','scheduled',retired.binding_id]])
      assert.equal(run(args,undefined,3,other).code,'UNBOUND')
    assert.equal(run(['bind','--root',other,'--project',project_id],undefined,3).code,'CONFLICT')
  }
  git('worktree','remove',other)
  usable()
  const fresh=join(dir,'fresh')
  git('worktree','add','--detach',fresh)
  assert.equal(register(fresh).project_id,project_id)
  assert.equal(run(['session','sync','status'],undefined,0,fresh).state,'disabled')
  mkdirSync(other)
  denied()
  git('init','-q',other)
  denied()
  usable()
  const independent=join(dir,'independent')
  renameSync(other,independent)
  assert.notEqual(register(independent).project_id,project_id)
  assert.equal(run(['resume'],undefined,0,independent).status,'none')
  assert.equal(run(['session','sync','status'],undefined,0,independent).state,'disabled')
  git('worktree','add','--detach',other)
  denied()
  usable()
})

test('legacy bind pins survivors without reviving a missing peer',t=>{
  const {root,other,env,git,run}=linked(t)
  const original=run(['bind'])
  run(['bind'],undefined,0,other)
  const file=join(env.MOONSHOT_MEMORY_HOME,'bindings.json')
  writeFileSync(file,JSON.stringify(JSON.parse(readFileSync(file)).map(({git,...b})=>b)))
  git('worktree','remove',other)
  assert.equal(run(['doctor']).binding_id,original.binding_id)
  assert.deepEqual(run(['bind']),original)
  git('worktree','add','--detach',other)
  assert.equal(run(['resume'],undefined,3,other).code,'UNBOUND')
  assert.equal(run(['bind'],undefined,3,other).code,'CONFLICT')
  assert.deepEqual(run(['bind','--root',root]),original)
})

test('sync permission and checkpoint belong to one checkout even with a shared project',t=>{
  const {run,root,project_id,other,dir}=linked(t)
  run(['bind','--root',other,'--project',project_id])
  const scope=join(dir,'scope.json'), logs=join(dir,'logs')
  mkdirSync(logs)
  writeFileSync(scope,JSON.stringify([{source:'codex',root:logs}]))
  const sync=(cwd,args,exit=0)=>run(['session','sync',...args],undefined,exit,cwd)
  const enable=['enable','--source',scope]
  const first=sync(root,[...enable,'--dry-run'])
  sync(root,[...enable,'--apply',first.digest])
  assert.equal(sync(other,['status']).state,'disabled')
  assert.equal(sync(other,['run'],3).code,'SYNC_DISABLED')
  assert.equal(sync(other,[...enable,'--apply',first.digest],3).code,'CONFLICT')
  const second=sync(other,[...enable,'--dry-run'])
  sync(other,[...enable,'--apply',second.digest])
  sync(other,['pause'])
  assert.equal(sync(root,['status']).state,'active')
  sync(root,['disable'])
  assert.equal(sync(other,['status']).state,'paused')
  run(['reindex'])
})

test('rebuilding without a prior index rejects changed handoff input and preserves the original file', t => {
  const {run,data} = fixture(t)
  const previous_id = run(['handoff'],input('first')).handoff_id
  const body = {...input('second'),previous_id,failed_attempts:['attempt']}
  const {handoff_id:id} = run(['handoff'],body)
  const file = join(data,'handoffs',id+'.json')
  const original = readFileSync(file,'utf8')
  const changed = JSON.stringify({...JSON.parse(original),next_action:'changed'})+'\n'
  writeFileSync(file,changed)
  rmSync(join(data,'index.sqlite'))
  assert.deepEqual(run(['reindex']),{records:1,diagnostics:['handoffs/'+id+'.json']})
  assert.equal(run(['resume']).handoffs[0].id,previous_id)
  assert.equal(run(['handoff'],body,3).code,'CONFLICT')
  assert.equal(readFileSync(file,'utf8'),changed)
  writeFileSync(file,original)
  assert.deepEqual(run(['reindex']),{records:2,diagnostics:[]})
  assert.equal(run(['handoff'],body).handoff_id,id)
})

test('idempotency, parallel branches, closure and restoration from immutable files', t => {
  const {run, data, db, project_id} = fixture(t)
  const parent = run(['handoff'],input('r')).handoff_id
  assert.equal(parent,requestId(project_id,'memory_handoff','r'))
  assert.equal(run(['handoff'],{failed_attempts:[],...input('r')}).handoff_id,parent)
  assert.equal(run(['handoff'],{...input('r'),progress:'different'},3).code,'CONFLICT')
  const branch = id => ({...input(id),previous_id:parent})
  const a = run(['handoff'],branch('a')).handoff_id
  const b = run(['handoff'],branch('b')).handoff_id
  assert.equal(run(['resume']).status,'choose_handoff')
  assert.equal(run(['resume','--head',a]).status,'ready')
  assert.equal(run(['handoff'],{...branch('c'),task_id:'T2'},2).code,'INVALID_REFERENCE')
  run(['close','--task','T1','--head',a])
  assert.equal(run(['handoff'],{...input('d'),previous_id:a},2).code,'INVALID_REFERENCE')
  const expected = run(['resume'])
  assert.equal(expected.handoffs[0].id,b)
  assert.equal(run(['reindex']).records,4)
  const sql = db()
  assert.equal(sql.prepare('SELECT count(*) n FROM refs').get().n,3)
  assert.equal(sql.prepare('SELECT count(*) n FROM search JOIN docs ON docs.rid=search.rowid').get().n,4)
  sql.close()
  renameSync(join(data,'index.sqlite'),join(data,'old.sqlite'))
  assert.deepEqual(run(['resume']),expected)
  run(['close','--task','T1','--head',b])
  assert.equal(run(['resume']).status,'none')
  assert.equal(run(['handoff'],input('r')).handoff_id,parent)
  assert.equal(run(['resume']).status,'none')
})

test('nearest binding, unbound cwd, same project worktrees, foreign IDs', t => {
  const {dir,root,run,project_id} = fixture(t)
  const id = run(['handoff'],input('r')).handoff_id
  assert.equal(run(['resume'],undefined,3,dir).code,'UNBOUND')
  const sibling = join(dir,'sibling')
  mkdirSync(sibling)
  run(['bind','--root',sibling,'--project',project_id])
  assert.equal(run(['resume'],undefined,0,sibling).handoffs[0].id,id)
  const child = join(root,'other')
  mkdirSync(child)
  run(['bind','--root',child])
  assert.equal(run(['resume','--head',id],undefined,0,child).status,'none')
  assert.equal(run(['handoff'],{...input('x'),previous_id:id},2,child).code,'INVALID_REFERENCE')
  assert.equal(run(['bind','--root',child,'--project',project_id],undefined,3).code,'CONFLICT')
  assert.equal(run(['handoff'],{...input('bad'),run_id:'R1'},2).code,'INVALID_INPUT')
})

test('project pending groups exact requests, preserves IDs and compares current files',t=>{
  const {root,run}=fixture(t)
  const file=join(root,'watched')
  writeFileSync(file,'one')
  const check=()=>run(['check','--task','T','--watch','watched','--',process.execPath,'-e','process.exit(0)']).evidence_id
  const ids=[check(),check()]
  const data={task_id:'T',kind:'decision',basis:'user_statement',claim:'출력 JSON',evidence_ids:ids}
  const add=(request_id,extra={})=>run(['propose'],{...data,request_id,...extra}).proposal_id
  const a=add('a'), b=add('b',{claim:'출력   ＪＳＯＮ',evidence_ids:[...ids].reverse()})
  assert.notEqual(a,b)
  assert.equal(add('a'),a)
  assert.equal(run(['propose'],{...data,request_id:'a',claim:'changed'},3).code,'CONFLICT')
  assert.deepEqual(run(['review','--task','T']).pending,[a])
  const queue=run(['review'])
  assert.deepEqual(queue.pending,[a])
  assert.deepEqual(queue.items[0].proposal_ids,[a,b])
  assert.equal(queue.items[0].evidence[0].comparison,'matched')
  assert.equal(run(['status']).pending,1)
  const other=run(['review',b])
  const wiki=run(['approve',a,'--digest',queue.items[0].digest]).wiki_id
  assert.equal(run(['approve',b,'--digest',other.digest]).wiki_id,wiki)
  assert.deepEqual(run(['review']).pending,[])
  writeFileSync(file,'two')
  assert.equal(run(['review',a]).evidence[0].comparison,'changed')
  assert.equal(run(['recall'],{query:'출력'}).wiki[0].comparison,'changed')
  writeFileSync(file,'one')
  assert.equal(run(['read'],{ids:[wiki]}).records[0].comparison,'matched')
  add('different',{evidence_ids:ids.slice(1)})
  assert.equal(run(['status']).pending,1)
})

test('close infers only a unique open independent head for the requested task',t=>{
  const {run}=fixture(t)
  const a=run(['handoff'],input('first')).handoff_id
  const b=run(['handoff'],input('second')).handoff_id
  assert.equal(run(['close','--task','T1'],undefined,3).code,'CONFLICT')
  assert.deepEqual(new Set(run(['status']).open_handoffs.map(h=>h.id)),new Set([a,b]))
  run(['close','--task','T1','--head',a])
  assert.equal(run(['close','--task','T1']).status,'closed')
  assert.equal(run(['resume']).status,'none')
  assert.equal(run(['close','--task','T1'],undefined,2).code,'INVALID_REFERENCE')
})
