import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { importPackets } from '../dist/adapters/git/share.js'
import { base } from '../dist/domain/records.js'
import { handoff } from '../dist/domain/handoffs.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { Project, withProject } from '../dist/store/project.js'
import { recall } from '../dist/retrieval/query.js'
import { withQuery } from '../dist/store/recall-index.js'

test('offline Git checkout, packet integrity, explicit trust and omitted evidence', t => {
  const root = mkdtempSync(resolve('p1-share-'))
  const before = process.env.MOONSHOT_MEMORY_HOME
  t.after(() => {
    if (before === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = before
    rmSync(root,{recursive:true,force:true})
  })
  const [a,b,share,clone] = ['A','B','공유 Git','clone'].map(name=>join(root,name))
  for (const dir of [a,b,share]) mkdirSync(dir)
  const git = (...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','user.name=Fixture',
    '-c','user.email=test@example.invalid','-c','commit.gpgSign=false',...args],
    {cwd:share,env:{...process.env,GIT_CONFIG_GLOBAL:join(root,'empty.gitconfig'),
      GIT_CONFIG_NOSYSTEM:'1'},stdio:'pipe'})
  git('init','-q')
  const cli = (cwd,code,...args)=>{
    const r = spawnSync(process.execPath,[resolve('dist/cli/main.js'),...args,'--json'],
      {cwd,encoding:'utf8',timeout:15000})
    assert.equal(r.status,code,r.stdout + r.stderr)
    return JSON.parse(r.stdout)
  }
  process.env.MOONSHOT_MEMORY_HOME = join(root,'homeA')
  const source = bind(a)
  const project = source.project_id
  const [first,second,h,w] = withProject(source,p=>{
    const ids = [1,0].map(exit_code=>{
      const e = base(project,'T1','캐시 검사')
      p.save({...e,kind:'evidence',source:'check',label:'캐시',refs:[],observed_at:e.recorded_at,
        exit_code,observed:exit_code?'failed':'passed',watched:[{path:'private.cjs',sha256:'1'.repeat(64)}]})
      return e.id
    })
    const {handoff_id} = handoff(p,{task_id:'T1',request_id:'one',progress:'수정',next_action:'재검사',evidence_ids:ids})
    const {proposal_id} = propose(p,{task_id:'T1',request_id:'two',kind:'lesson',claim:'캐시 경계 수정',
      basis:'observed',evidence_ids:ids})
    const {wiki_id} = approve(p,proposal_id,review(p,proposal_id).digest)
    return [...ids,handoff_id,wiki_id]
  })
  const send = (code,...args)=>cli(a,code,'export','--to',share,'--ids',[first,h,w].join(','),...args)
  const preview = send(0,'--dry-run')
  assert.deepEqual(preview.manifest.missing_source_ids,[second])
  assert.ok(!JSON.stringify(preview).includes('private.cjs'))
  assert.equal(send(3,'--digest','wrong').code,'CONFLICT')
  assert.ok(!existsSync(join(share,'projects')))
  assert.equal(send(0,'--digest',preview.digest).status,'exported')
  assert.equal(send(0,'--digest',preview.digest).status,'unchanged')
  git('add','projects')
  git('commit','-qm','fixture')
  git('clone','-q','--no-local','.',clone)
  process.env.MOONSHOT_MEMORY_HOME = join(root,'homeB')
  const receiver = bind(b,project)
  const receive = (code,...args)=>cli(b,code,'import','--from',clone,...args)
  const packet = join(clone,'projects',project,'packets',preview.manifest.packet_id)
  const file = join(packet,preview.manifest.records.at(-1).path)
  const bytes = readFileSync(file)
  writeFileSync(file,'bad')
  assert.equal(receive(2).code,'INVALID_PACKET')
  assert.equal(withProject(receiver,p=>p.entries.size),0)
  writeFileSync(file,bytes)
  const result = receive(0)
  assert.equal(result.saved.length,2)
  assert.equal(result.pending.length,1)
  const search = ()=>withProject(receiver,p=>recall(p,{query:'캐시'}),true)
  assert.deepEqual(search().wiki,[])
  assert.equal(receive(3,'--trust','wrong').code,'CONFLICT')
  const accepted = receive(0,'--trust',result.digest)
  assert.deepEqual(accepted.saved,[result.pending[0].id])
  assert.equal(accepted.skipped.length,2)
  assert.equal(receive(0).skipped.length,3)
  const restored = search()
  assert.deepEqual(restored.missing_source_ids,[second])
  assert.equal(restored.wiki[0].comparison,'unknown')
  assert.equal(restored.evidence[0].observed,'failed')
  assert.equal(restored.evidence[0].comparison,'unknown')
  assert.ok(restored.wiki[0].source_ids.includes(restored.evidence[0].id))
  assert.equal(cli(b,0,'resume','--task','T1').handoffs.length,1)

  // A published file survives a failed index transaction. Retry must reuse its ID.
  process.env.MOONSHOT_MEMORY_HOME = join(root,'interrupted')
  const interrupted = bind(b,project)
  assert.throws(()=>withProject(interrupted,p=>{
    p.db.exec("CREATE TRIGGER stop_import BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT,'stop'); END")
    importPackets(p,clone)
  }),/INDEX_PENDING/)
  const retry = receive(0)
  assert.equal(retry.skipped.length,1)
  assert.equal(retry.saved.length,1)
  assert.equal(retry.pending.length,1)

  process.env.MOONSHOT_MEMORY_HOME = join(root,'conflict')
  const conflict = bind(b,project)
  const e = preview.additions.find(r=>r.kind==='evidence')
  withProject(conflict,p=>p.save({...e,summary:'local'}))
  assert.deepEqual(receive(0).held,[e.id])
  assert.equal(withProject(conflict,p=>p.entries.get(e.id).record.summary),'local')
  git('commit','--allow-empty','-qm','advance')
  git('-C',clone,'fetch','-q')
  assert.equal(receive(3).code,'NOT_FAST_FORWARD')
  git('-C',clone,'merge','--ff-only','@{upstream}')
  assert.deepEqual(receive(0).held,[e.id])
  // New Git revision after a cached zero-result. The first recall after
  // normal import + trust must see both the newly shared wiki and its links.
  process.env.MOONSHOT_MEMORY_HOME = join(root,'homeB')
  const fresh = {query:'동기화전환'}
  const live = ()=>withQuery(receiver,p=>{
    assert.ok(!(p instanceof Project),'normal import must not force a full scan')
    return recall(p,fresh)
  })
  for(let i=0;i<2;i++) {
    const empty=live()
    assert.deepEqual(empty.evidence,[])
    assert.deepEqual(empty.wiki,[])
  }
  process.env.MOONSHOT_MEMORY_HOME = join(root,'homeA')
  const publish = withProject(source,p=>{
    const evidence_ids=[1,0].map(exit_code=>{
      const row=base(project,'T2','동기화전환 검사')
      p.save({...row,kind:'evidence',source:'check',label:'동기화전환',refs:[],observed_at:row.recorded_at,
        exit_code,observed:exit_code?'failed':'passed',watched:[]})
      return row.id
    })
    const {proposal_id}=propose(p,{task_id:'T2',request_id:'new-remote',kind:'lesson',
      claim:'동기화전환 근거',basis:'observed',evidence_ids})
    return [...evidence_ids,approve(p,proposal_id,review(p,proposal_id).digest).wiki_id]
  })
  const sendNew=(...args)=>cli(a,0,'export','--to',share,'--ids',publish.join(','),...args)
  assert.equal(sendNew('--digest',sendNew('--dry-run').digest).status,'exported')
  git('add','projects')
  git('commit','-qm','second checkout publication')
  git('-C',clone,'fetch','-q')
  git('-C',clone,'merge','--ff-only','@{upstream}')
  process.env.MOONSHOT_MEMORY_HOME = join(root,'homeB')
  assert.deepEqual(live().evidence,[]) // Git is transport, not implicit trust
  const update=receive(0)
  assert.equal(update.pending.length,1)
  assert.equal(live().wiki.length,0)
  receive(0,'--trust',update.digest)
  const firstAfterUpdate=live()
  assert.equal(firstAfterUpdate.wiki.length,1)
  assert.equal(firstAfterUpdate.evidence.length,2)
  assert.deepEqual(firstAfterUpdate,withProject(receiver,p=>recall(p,fresh)))
  assert.deepEqual(new Set(firstAfterUpdate.wiki[0].source_ids),new Set(firstAfterUpdate.evidence.map(x=>x.id)))

})

test('explicit personal remote, reviewed restore, offline retry and diverged branches',async t=>{
  const {send,receive}=await import('../dist/adapters/git/remote.js')
  const root=mkdtempSync(resolve('p1-personal-'))
  const prior=process.env.MOONSHOT_MEMORY_HOME
  t.after(()=>{
    if (prior===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=prior
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  const [a,b,left,right,bare]=['A','B','송신','수신','remote.git'].map(n=>join(root,n))
  for (const path of [a,b,left]) mkdirSync(path)
  const git=(cwd,...args)=>execFileSync('git',['-c','core.autocrlf=false','-c','commit.gpgSign=false',...args],
    {cwd,encoding:'utf8',stdio:'pipe',env:{...process.env,GIT_CONFIG_GLOBAL:join(root,'empty'),
      GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'file'}}).trim()
  const identity=cwd=>{
    git(cwd,'config','user.name','Fixture')
    git(cwd,'config','user.email','fixture@example.invalid')
  }
  git(root,'init','--bare','-b','main',bare)
  git(left,'init','-b','main')
  identity(left)
  writeFileSync(join(left,'.gitattributes'),'projects/** -text\n')
  git(left,'add','.gitattributes')
  git(left,'commit','-qm','initial')
  git(left,'remote','add','personal',bare)
  git(left,'push','-u','personal','main')
  git(root,'clone','--origin','personal',bare,right)
  identity(right)
  const start=git(left,'rev-parse','HEAD')
  const sourceHome=process.env.MOONSHOT_MEMORY_HOME=join(root,'homeA')
  const src=bind(a)
  const {ids,missing}=withProject(src,p=>{
    const checks=[1,0].map(exit_code=>{
      const e=base(src.project_id,'T','재사용 검사')
      p.save({...e,kind:'evidence',source:'check',label:'검사',refs:[],observed_at:e.recorded_at,
        observed:exit_code?'failed':'passed',exit_code,watched:[{path:'private-file',sha256:'1'.repeat(64)}],
        topics:['private-topic'],event:{host:'agy',session_id:'private-session',event_id:'e'+exit_code}})
      return e.id
    })
    const {proposal_id}=propose(p,{task_id:'T',request_id:'p',kind:'lesson',claim:'재사용 해결',
      basis:'observed',evidence_ids:checks,topics:['private-topic']})
    const wiki=approve(p,proposal_id,review(p,proposal_id).digest).wiki_id
    return {ids:[checks[0],wiki],missing:checks[1]}
  })
  const preview=()=>send(src,left,'personal',ids,true)
  const push=digest=>send(src,left,'personal',ids,false,digest)
  const cli=(cwd,...args)=>{
    const r=spawnSync(process.execPath,[resolve('dist/cli/main.js'),...args,'--json'],{cwd,encoding:'utf8',timeout:20000})
    assert.equal(r.status,0,r.stdout+r.stderr)
    return JSON.parse(r.stdout)
  }
  const plan=cli(a,'send','--to',left,'--remote','personal','--ids',ids.join(','),'--dry-run')
  assert.deepEqual(plan,JSON.parse(JSON.stringify(preview())))
  assert.equal(git(bare,'rev-parse','main'),start)
  assert.deepEqual(plan.manifest.missing_source_ids,[missing])
  assert.doesNotMatch(JSON.stringify(plan),/private-|remote\.git/)
  // A distinct checkout can still publish to the source repository.
  const product=join(root,'product')
  cpSync(resolve('dist'),join(product,'dist'),{recursive:true})
  cpSync(resolve('docs/sot'),join(product,'docs/sot'),{recursive:true})
  git(product,'init','-b','main')
  git(product,'remote','add','origin',bare)
  const built=await import(pathToFileURL(join(product,'dist/adapters/git/remote.js')).href)
  assert.throws(()=>built.send(src,left,'personal',ids,false,plan.digest),/INVALID_REMOTE/)
  git(a,'init','-b','main')
  git(a,'remote','add','origin','../remote.git')
  assert.throws(preview,/INVALID_REMOTE/)
  assert.throws(()=>push(plan.digest),/INVALID_REMOTE/)
  assert.throws(()=>receive(src,left,'personal'),/INVALID_REMOTE/)
  assert.equal(existsSync(join(left,'.git','FETCH_HEAD')),false)
  assert.equal(git(bare,'rev-parse','main'),start)
  git(a,'remote','set-url','origin',pathToFileURL(bare).href)
  assert.throws(preview,/INVALID_REMOTE/)
  git(a,'remote','set-url','origin','../other/remote.git')
  git(a,'remote','set-url','--push','origin',bare)
  assert.throws(preview,/INVALID_REMOTE/)
  git(a,'config','--unset','remote.origin.pushurl')
  assert.deepEqual(preview(),plan)
  git(a,'remote','set-url','origin','git@fixture.invalid:team/source.git')
  git(left,'remote','set-url','personal','https://fixture.invalid/team/source/')
  assert.throws(preview,/INVALID_REMOTE/)
  git(left,'remote','set-url','personal','https://fixture.invalid/personal/source.git')
  assert.ok(preview().digest)
  git(left,'remote','set-url','personal',bare)
  const offline=join(root,'offline.git')
  git(left,'remote','set-url','personal',offline)
  assert.throws(()=>push(plan.digest),/CONFLICT/)
  assert.throws(()=>push(preview().digest),/FETCH_FAILED/)
  assert.equal(git(left,'rev-parse','HEAD'),start)
  git(left,'remote','set-url','personal',bare)
  writeFileSync(join(left,'unrelated'),'unrelated')
  git(left,'add','unrelated')
  assert.throws(()=>push(plan.digest),/DIRTY_CHECKOUT/)
  assert.equal(git(left,'diff','--cached','--name-only'),'unrelated')
  git(left,'restore','--staged','unrelated')
  rmSync(join(left,'unrelated'))
  const sent=push(plan.digest)
  assert.equal(sent.status,'sent')
  assert.equal(git(bare,'rev-parse','main'),sent.head)
  assert.equal(git(left,'rev-parse','HEAD^'),start)
  assert.equal(push(preview().digest).status,'unchanged')
  for (const path of git(bare,'diff','--name-only',start,sent.head).split('\n')) {
    assert.ok(path.startsWith('projects/'+src.project_id+'/packets/'+sent.packet_id+'/'))
    assert.doesNotMatch(git(bare,'show',sent.head+':'+path),/private-|command_digest|session_id|topics/)
  }
  const destHome=process.env.MOONSHOT_MEMORY_HOME=join(root,'homeB')
  const dst=bind(b,src.project_id)
  const pull=trust=>receive(dst,right,'personal',trust)
  const reviewOnly=cli(b,'receive','--from',right,'--remote','personal')
  assert.equal(git(right,'rev-parse','HEAD'),sent.head)
  assert.equal(reviewOnly.pending.length,2)
  assert.deepEqual(reviewOnly.missing_source_ids,[missing])
  assert.equal(withProject(dst,p=>p.entries.size),0)
  assert.throws(()=>pull('wrong'),/CONFLICT/)
  assert.equal(pull(reviewOnly.digest).saved.length,2)
  assert.equal(pull().skipped.length,2)
  git(right,'remote','set-url','personal',offline)
  assert.throws(()=>pull(),/FETCH_FAILED/)
  assert.deepEqual(withQuery(dst,p=>recall(p,{query:'재사용'})).missing_source_ids,[missing])
  git(right,'remote','set-url','personal',bare)
  // A valid-looking path with invalid packet bytes must never reach the working tree.
  git(left,'switch','-c','invalid')
  const extra=join('projects',src.project_id,'packets',sent.packet_id,'records',missing+'.json')
  writeFileSync(join(left,extra),'{}')
  git(left,'add',extra)
  git(left,'commit','-qm','invalid addition')
  git(left,'push','personal','invalid')
  git(right,'switch','-c','invalid')
  assert.throws(()=>pull(),/INVALID_PACKET/)
  assert.equal(git(right,'rev-parse','HEAD'),sent.head)
  assert.ok(!existsSync(join(right,extra)))
  for (const cwd of [left,right]) git(cwd,'switch','main')
  git(right,'commit','--allow-empty','-qm','local')
  const local=git(right,'rev-parse','HEAD')
  process.env.MOONSHOT_MEMORY_HOME=sourceHome
  ids.push(missing)
  assert.equal(push(preview().digest).status,'sent')
  process.env.MOONSHOT_MEMORY_HOME=destHome
  assert.throws(()=>pull(),/NOT_FAST_FORWARD/)
  assert.equal(git(right,'rev-parse','HEAD'),local)
  assert.equal(withProject(dst,p=>p.entries.size),2)
})
