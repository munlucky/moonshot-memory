import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { prepare, runHook } from '../dist/cli/hook.js'
import { prepared } from '../dist/cli/prepared.js'
import { bind, PERSONAL_ID } from '../dist/store/bindings.js'
import { readUsage } from '../dist/store/usage-log.js'
import { withProject } from '../dist/store/project.js'
import { handoff } from '../dist/domain/handoffs.js'
import { propose } from '../dist/domain/knowledge.js'
import { promote } from '../dist/store/everywhere.js'
import { folders } from '../dist/store/recall-catalog.js'
import { installLauncher } from '../dist/store/session-extract-bridge.js'
import { RECENT_MS } from '../dist/store/work-card.js'

const cli=resolve('dist/cli/main.js')
const save=(file,value)=>writeFileSync(file,JSON.stringify(value))
const read=file=>JSON.parse(readFileSync(file,'utf8'))
function setup(t) {
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'moonmem-ready-')))
  const root=join(dir,'repo'), home=join(dir,'home'), old=process.cwd(), env={...process.env}, arg=process.argv[1]
  t.after(()=>{
    process.chdir(old)
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env,env)
    process.argv[1]=arg
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  process.argv[1]=cli
  // Change the values, not the object. A child started without env does not see a replaced object in every Node 24 release.
  Object.assign(process.env,{MOONSHOT_MEMORY_HOME:home,HOME:dir,USERPROFILE:dir,CI:'',CLAUDECODE:'',
    CLAUDE_CODE_ENTRYPOINT:'',CLAUDE_CODE_SESSION_ATTENDED:'',MOONSHOT_MEMORY_BINDING:''})
  mkdirSync(root)
  process.chdir(root)
  const git=(...args)=>execFileSync('git',['-c','user.name=t','-c','user.email=t@t',...args],{encoding:'utf8'}).trim()
  git('init','-q')
  git('commit','-qm','first','--allow-empty')
  const b=bind(root), project=join(home,'projects',b.project_id)
  withProject(b,p=>handoff(p,{task_id:'t',request_id:'1',progress:'p',next_action:'n',goal:'Unique goal',evidence_ids:[]}))
  const get=()=>prepared(b,'claude','person',cli)
  const warm=async()=>{
    await prepare('claude','person',cli)
    assert.match(get(),/Unique goal/)
  }
  const cache=join(home,'prepared-hooks')
  const file=()=>join(cache,readdirSync(cache)[0])
  const start=(host='claude',input={},cwd=root)=>execFileSync(process.execPath,[cli,'hook-context','--host',host],{input:JSON.stringify(input),cwd,encoding:'utf8'})
  return {root,home,project,b,git,get,warm,file,start,dir}
}

test('invalidate changed inputs and reuse equivalent settings and checkout states',async t=>{
  const {root,home,project,b,git,get,warm,start,dir}=setup(t)
  promote(b.project_id,b.binding_id,'Always use a personal rule.')
  git('worktree','add','-q','--detach',join(dir,'linked'))
  installLauncher(cli)
  const check=async(label,change,hit=false)=>{
    await warm()
    change()
    assert.equal(get()!==undefined,hit,label)
    assert.equal(await runHook('claude'),(await runHook('claude',true)).text,label)
  }
  let n=0
  const touch=(file,hit=false)=>check(file,()=>{
    // A time before the creation of a folder also moves its creation on macOS, and then .git counts as another
    // repository. Git itself only moves the time forward. Change nothing but the time here.
    const forward=process.platform==='darwin' && file===join(root,'.git')
    const time=new Date(Date.now()+(forward ? 1 : -1)*(10000+1000*n++))
    utimesSync(file,time,time)
  },hit)
  for (const id of [b.project_id,PERSONAL_ID]) {
    const path=join(home,'projects',id)
    for (const folder of Object.values(folders)) await touch(join(path,folder))
    const collection=join(path,'collection')
    mkdirSync(collection,{recursive:true})
    await check(id+' rejected',()=>save(join(collection,'rejected-proposals.json'),[]))
  }
  await touch(join(home,'bindings.json'),true)
  await touch(join(home,'release.json'),true)
  await check('release path',()=>save(join(home,'release.json'),{cli:'other'}))
  await check('binding content',()=>save(join(home,'bindings.json'),[{...b,relay:[]}]))
  await check('auto',()=>save(join(home,'auto.json'),{on:false}))
  await check('remote',()=>save(join(home,'remote.json'),{schema_version:1,on:true,projects:{},url:'local',device:'a',others:true}))
  await check('state',()=>save(join(project,'auto-state.json'),{seen:{},applied:[]}))
  const card={host:'claude',at:new Date().toISOString(),head:git('rev-parse','HEAD'),goal:'card',next:['go'],done:[],dead_ends:[],decided:[]}
  await check('local cards',()=>save(join(project,'work-cards.json'),{cards:[card]}))
  await check('remote cards',()=>save(join(project,'work-cards-remote.json'),[{...card,goal:'remote'}]))
  for (const f of ['.git','.git/HEAD','.git/config','.git/worktrees/linked/gitdir','.git/worktrees/linked/commondir',
    '.git/'+git('symbolic-ref','HEAD')]) await touch(join(root,f),true)
  await check('new HEAD',()=>git('commit','-qm','second','--allow-empty'))
  assert.match(get() ?? start(),/1 commit since/)
  await check('pack current ref',()=>git('pack-refs','--all'),true)
  await touch(join(root,'.git/packed-refs'),true)
  await check('switch branch',()=>git('switch','-qc','earlier','HEAD~1'))
  await check('unrelated worktree',()=>git('-C',join(dir,'linked'),'commit','-qm','linked','--allow-empty'),true)
  const lock=join(root,'.git/index.lock')
  await check('index lock',()=>{writeFileSync(lock,'');rmSync(lock)},true)
  const remote=join(home,'remote.json')
  await check('last_ok',()=>save(remote,{...read(remote),last_ok:new Date().toISOString()}),true)
  for (const f of ['work-cards-remote.json','auto-state.json']) {
    const file=join(project,f)
    await check(f,()=>save(file,read(file)),true)
  }
  for (const patch of [{error:{since:new Date().toISOString(),code:'offline'}},{others:false},{on:false}])
    await check(JSON.stringify(patch),()=>save(remote,{...read(remote),...patch}))
  await check('shallow',()=>writeFileSync(join(root,'.git/shallow'),card.head+'\n'))
  await check('replace',()=>git('replace',card.head,git('rev-parse','@{-1}')))
  await check('grafts',()=>writeFileSync(join(root,'.git/info/grafts'),card.head+'\n'))
  for (const name of ['CLAUDECODE','CLAUDE_CODE_ENTRYPOINT','CLAUDE_CODE_SESSION_ATTENDED','CI','PATH',
      'MOONSHOT_MEMORY_BINDING','MOONSHOT_MEMORY_STRICT_RECALL','GIT_TRACE2']) {
    const old=process.env[name]
    await check(name,()=>{process.env[name]=name==='PATH' ? old+(process.platform==='win32'?';':':')+dir : name==='GIT_TRACE2' ? '0' : '1'},name!=='MOONSHOT_MEMORY_STRICT_RECALL')
    if (old===undefined) delete process.env[name]
    else process.env[name]=old
  }
  await warm()
  assert.equal(prepared(b,'codex','maybe',cli),undefined)
  const sub=join(root,'sub')
  mkdirSync(sub)
  process.chdir(sub)
  assert.ok(get())
  assert.equal(await runHook('claude'),(await runHook('claude',true)).text)
  process.chdir(root)
  process.env.MOONSHOT_MEMORY_HOME=join(dir,'empty')
  assert.equal(get(),undefined)
  assert.equal(start(),'')
})

test('expiry is exclusive at the first millisecond of changed output',async t=>{
  const {home,project,warm,get,file}=setup(t)
  const first=read(join(project,'handoffs',readdirSync(join(project,'handoffs'))[0]))
  const now=Date.now()
  const clock=t.mock.method(Date,'now',()=>now)
  const boundary=async until=>{
    await warm()
    assert.equal(read(file()).value.until,until)
    clock.mock.mockImplementation(()=>until-1)
    assert.ok(get())
    clock.mock.mockImplementation(()=>until)
    assert.equal(get(),undefined)
    clock.mock.mockImplementation(()=>now)
  }
  await boundary(Date.parse(first.recorded_at)+RECENT_MS+1)
  save(join(project,'work-cards.json'),{cards:[{at:new Date(now-RECENT_MS+60000).toISOString(),host:'qwen',goal:'card',done:[],dead_ends:[],next:[],decided:[]}]})
  await boundary(now+60001)
  save(join(project,'auto-state.json'),{applied:[],provisional:[{proposal_id:first.id,until:new Date(now+30000).toISOString()}]})
  await boundary(now+30000)
  const remote={schema_version:1,on:true,device:'a',url:'local',projects:{},error:{code:'FAIL',since:new Date(now-86400000+1000).toISOString()}}
  save(join(home,'remote.json'),remote)
  await boundary(now+1001)
  remote.error.told=new Date(now-86400000+5000).toISOString()
  save(join(home,'remote.json'),remote)
  await boundary(now+5000)
})

test('bad, old, edited or misplaced results cannot cross a binding or exclusion',async t=>{
  const {root,dir,home,get,warm,file,start,b}=setup(t)
  await warm()
  const expected=get()+'\n', cache=file(), original=read(cache)
  if (process.geteuid) assert.equal(statSync(cache).mode&0o777,0o600)
  assert.equal(start(),expected)
  assert.equal(readUsage(b.project_id).length,1)
  for (const value of ['{',JSON.stringify({version:0,text:'bad'}),JSON.stringify({...original,value:{...original.value,text:'bad'}})]) {
    writeFileSync(cache,value)
    assert.equal(get(),undefined)
    assert.equal(start(),expected)
  }
  save(cache,original)
  assert.equal(start('claude',{},dir),'')
  save(join(home,'auto.json'),{on:false,excluded:[root]})
  assert.equal(start(),'')
  save(join(home,'auto.json'),{on:false})
  await warm()
  renameSync(join(root,'.git'),join(dir,'old'))
  execFileSync('git',['init','-q'])
  assert.equal(get(),undefined)
  assert.equal(start(),'')
})

test('concurrent starts claim news, questions and remote errors once and log every start',async t=>{
  const {b,home,project,warm,get}=setup(t)
  const {proposal_id}=withProject(b,p=>propose(p,{task_id:'t',request_id:'q',kind:'decision',basis:'user_statement',claim:'Always ask.',evidence_ids:[]}))
  await warm()
  const state=join(project,'auto-state.json'), remote=join(home,'remote.json')
  save(state,{applied:[{wiki_id:'one',text:'new rule',told:false}],questions:[{proposal_id,asked:false}]})
  save(remote,{schema_version:1,on:true,url:'local',device:'a',projects:{},error:{code:'FAIL',since:'2025-01-01T00:00:00Z'}})
  await prepare('claude','person',cli)
  assert.equal(get(),undefined)
  assert.equal(read(state).applied[0].told,false)
  assert.equal(read(remote).error.told,undefined)
  const batch=()=>Promise.all(Array.from({length:4},()=>promisify(execFile)(process.execPath,[cli,'hook-context','--host','claude'])))
  const out=await batch()
  for (const part of ['Newly remembered','Always ask.','private repository']) assert.equal(out.filter(r=>r.stdout.includes(part)).length,1,part)
  assert.equal(read(state).questions[0].asked,true)
  assert.equal(read(state).applied[0].shown,1)
  assert.ok(read(remote).error.told)
  await warm()
  for (const {stdout} of await batch()) assert.equal(stdout,get()+'\n')
  assert.equal(readUsage(b.project_id).length,8)
})

test('launcher and stdin re-evaluate the reader and Antigravity workspace',async t=>{
  const {dir,root,home,start}=setup(t)
  installLauncher(cli)
  for (const host of ['agy','codex','qwen']) {
    await prepare(host,'maybe',cli)
    const out=start(host,{cwd:root})
    assert.match(out,/Unique goal/)
    assert.equal(execFileSync(process.execPath,[join(home,'hook.mjs'),'--host',host],{input:JSON.stringify({cwd:root}),encoding:'utf8'}),out)
  }
  const transcript_path=join(dir,'synthetic.jsonl')
  save(transcript_path,{type:'session_meta',payload:{source:'exec'}})
  assert.doesNotMatch(start('codex',{transcript_path}),/keeps the goal/)
  const brain=join(dir,'.gemini/antigravity/brain/main/.system_generated/subagents')
  mkdirSync(brain,{recursive:true})
  save(join(brain,'child-001.json'),{})
  assert.doesNotMatch(start('agy',{cwd:root,conversationId:'child-001'}),/keeps the goal/)
  assert.equal(start('agy',{cwd:dir}),'{}\n')
})

test('an in-place edit is invisible on a hit but is checked again on the next preparation',async t=>{
  const {warm,project,start,get}=setup(t)
  await warm()
  const expected=get()
  const folder=join(project,'handoffs')
  const file=join(folder,readdirSync(folder)[0])
  writeFileSync(file,'{')
  assert.equal(get(),expected)
  assert.equal(start(),expected+'\n')
  await prepare('claude','person',cli).catch(()=>{})
  assert.notEqual(get(),expected)
  assert.doesNotMatch(start(),/Unique goal/)
})

test('a session-end card child restores the hook after a handoff, across cwd and PATH',async t=>{
  const {dir,home,root,b,project,git,get}=setup(t)
  installLauncher(cli)
  const sub=join(root,'sub')
  mkdirSync(sub)
  const env={...process.env,MOONSHOT_MEMORY_TRACE:'1'}
  delete env.NODE_TEST_CONTEXT
  delete env.MOONSHOT_MEMORY_AUTO_CHILD
  const initial=execFileSync(process.execPath,[join(home,'hook.mjs'),'--host','claude'],
    {cwd:sub,env,encoding:'utf8',stdio:['ignore','pipe','pipe']})
  assert.match(initial,/In this session, run node/)
  for (let i=0;i<200 && !get();i++) await new Promise(resolve=>setTimeout(resolve,25))
  assert.equal(get()+'\n',initial)
  withProject(b,p=>handoff(p,{task_id:'next',request_id:'new',goal:'Just saved',progress:'p',next_action:'n',evidence_ids:[]}))
  save(join(project,'work-cards.json'),{cards:[{host:'claude',at:new Date().toISOString(),head:git('rev-parse','HEAD'),
    goal:'Just ended',done:[],next:['continue'],dead_ends:[],decided:[]}],made:[],read:[]})
  assert.equal(get(),undefined)
  // Synthetic card already saved. Learning is off, so the actual child cannot invoke any model.
  const worker={...env,MOONSHOT_MEMORY_AUTO_CHILD:'1',CLAUDE_CODE_SESSION_ATTENDED:'0',MOONSHOT_MEMORY_STRICT_RECALL:'1'}
  const key=Object.keys(worker).find(k=>k.toLowerCase()==='path')
  worker[key]=join(home,'bin')+(process.platform==='win32'?';':':')+worker[key]
  execFileSync(process.execPath,[cli,'auto','card','ended','--json'],{cwd:root,env:worker,stdio:'pipe'})
  const ready=get()
  for (const part of ['Just saved','Just ended','In this session, run node']) assert.ok(ready?.includes(part),part)
  const {stdout,stderr}=await promisify(execFile)(process.execPath,[cli,'hook-context','--host','claude'],
    {cwd:sub,env:{...env,NODE_TEST_CONTEXT:'x'}})
  assert.equal(stdout,ready+'\n')
  const trace=JSON.parse(stderr.trim().split('\n').find(s=>s.startsWith('{')))
  assert.ok(!('service' in trace.phases) && !('open' in trace.phases))
  assert.equal(ready,(await runHook('claude',true)).text)
  process.env.PATH=worker[key]
  assert.equal(get(),undefined)
  assert.doesNotMatch(await runHook('claude'),/In this session, run node/)
})
