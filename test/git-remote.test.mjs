import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { base } from '../dist/domain/records.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'
import { recall } from '../dist/retrieval/query.js'
import { withQuery } from '../dist/store/recall-index.js'

test('explicit personal remote, reviewed restore, offline retry and diverged branches',async t=>{
  const {send,receive}=await import('../dist/adapters/git/remote.js')
  const root=mkdtempSync(join(tmpdir(),'p1-personal-'))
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
  // Name the bare repository explicitly so safe.bareRepository=explicit environments still pass.
  const bareGit=(...args)=>git(root,'--git-dir',bare,...args)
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
  assert.equal(bareGit('rev-parse','main'),start)
  assert.deepEqual(plan.manifest.missing_source_ids,[missing])
  assert.doesNotMatch(JSON.stringify(plan),/private-|remote\.git/)
  // A distinct checkout can still publish to the source repository.
  const product=join(root,'product')
  cpSync(resolve('dist'),join(product,'dist'),{recursive:true})
  cpSync(resolve('docs/sot'),join(product,'docs/sot'),{recursive:true})
  cpSync(resolve('package.json'),join(product,'package.json'))
  symlinkSync(resolve('node_modules'),join(product,'node_modules'),'junction')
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
  assert.equal(bareGit('rev-parse','main'),start)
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
  assert.equal(bareGit('rev-parse','main'),sent.head)
  assert.equal(git(left,'rev-parse','HEAD^'),start)
  assert.equal(push(preview().digest).status,'unchanged')
  for (const path of bareGit('diff','--name-only',start,sent.head).split('\n')) {
    assert.ok(path.startsWith('projects/'+src.project_id+'/packets/'+sent.packet_id+'/'))
    assert.doesNotMatch(bareGit('show',sent.head+':'+path),/private-|command_digest|session_id|topics/)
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
