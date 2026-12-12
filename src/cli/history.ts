import { basename, join, relative } from 'node:path'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { home, type Binding } from '../store/bindings.js'
import { stage } from '../store/files.js'
import { withProject, type Project } from '../store/project.js'
import { withQuery } from '../store/recall-index.js'
import { hash, inputDigest, requireThat, uuid } from '../domain/records.js'
import { check, compare } from '../domain/check.js'
import { propose, review } from '../domain/knowledge.js'
import { recall, read } from '../retrieval/query.js'
import { profiles, type Candidate } from './history-profiles.js'

const full=/^[a-f0-9]{40}$/
function git(root:string,args:string[],optional=false) {
  const result=spawnSync('git',['--no-optional-locks','-C',root,...args],{
    encoding:'utf8',timeout:15000,windowsHide:true,maxBuffer:16*1024*1024,
    env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)))})
  if (optional && result.status!==0) return ''
  requireThat(result.status===0,'INVALID_CHECKOUT',3)
  return result.stdout.trim()
}
const lines=(v:string)=>v.split('\n').filter(Boolean)
type Options={apply?:string,task?:string,source?:string,ids?:string,target?:string}
function sources(root:string,c:Candidate,main:string,override?:string) {
  if (override!==undefined) requireThat(full.test(override))
  const refs=override ? [override] : c.sources.length ? c.sources : [main]
  const commits=refs.map(ref=>git(root,['rev-parse','--verify',ref+'^{commit}'],true))
  const reachable=commits.every(sha=>full.test(sha) && git(root,['merge-base',main,sha],true)===sha)
  const files=c.files.map(path=>{
    const file=join(root,path)
    const blob=git(root,['rev-parse','--verify',main+':'+path],true)
    const regular=lstatSync(file,{throwIfNoEntry:false})?.isFile() && !relative(realpathSync.native(file),file)
    return {path,blob,sha256:regular && blob ? hash(readFileSync(file)) : undefined}
  })
  const touched=override && reachable ? git(root,['diff-tree','--root','--first-parent','-m','-r','--name-only','--no-commit-id',override,'--',...c.files]) : undefined
  return {commits,files,verified:reachable && files.every(f=>f.sha256) && (!override || !!touched)}
}

function report(p:Project,c:Candidate) {
  const rows=[...p.entries.values()].map(e=>e.record).filter(r=>r.task_id===c.task)
  const wiki=rows.filter(r=>r.kind==='wiki' && !p.superseded.has(r.id))
  const approved=new Set(rows.flatMap(r=>r.kind==='wiki'?r.refs.filter(x=>x.relation==='proposal').map(x=>x.dst):[]))
  const pending=rows.filter(r=>r.kind==='note' && !approved.has(r.id)).map(r=>r.id)
  const search=recall(p,{query:c.topic,limit:6})
  const hits=wiki.map(w=>{
    const ids=w.refs.filter(x=>x.relation==='evidence').map(x=>x.dst)
    const evidence=[]
    for (let i=0;i<ids.length;i+=5) evidence.push(...read(p,{ids:ids.slice(i,i+5)}).records)
    return {id:w.id,found:search.wiki.some(x=>x.id===w.id),source_ids:ids,
      evidence:evidence.map(r=>({id:r.id,comparison:r.comparison}))}
  })
  const open=p.db.prepare("SELECT id FROM docs WHERE task_id=? AND kind='handoff' AND NOT EXISTS (SELECT 1 FROM refs WHERE dst=docs.id AND relation IN ('previous','closes'))").all(c.task)
  return {task:c.task,topic:c.topic,pending,wiki:hits,open:open.map(row=>row.id),
    checks:rows.filter(r=>r.kind==='evidence').map(r=>r.id),related:search.wiki.map(r=>r.id)}
}

export function history(binding:Binding,action:string,options:Options) {
  const {root,project_id}=binding
  const name=basename(root)
  requireThat(Object.hasOwn(profiles,name) && !relative(root,realpathSync.native(process.cwd())) &&
    !relative(root,git(root,['rev-parse','--show-toplevel'])),'INVALID_CHECKOUT',3)
  const {boundary,candidates}=profiles[name]!
  const {apply,task,source,ids,target}=options
  if (action==='isolate') {
    requireThat(ids && [apply,task,source,target].every(x=>x===undefined))
    const keys=ids.split(',')
    requireThat(keys.every(id=>uuid.safeParse(id).success))
    const unavailable_ids=withQuery(binding,p=>{
      const missing:string[]=[]
      for(let i=0;i<keys.length;i+=5) missing.push(...read(p,{ids:keys.slice(i,i+5)}).unavailable_ids)
      return missing
    })
    requireThat(unavailable_ids.length===keys.length,'CONFLICT',3)
    return {project_id,unavailable_ids,status:'isolated'}
  }
  const main=git(root,['rev-parse','--verify','refs/heads/main'])
  const head=git(root,['rev-parse','--verify','HEAD'])
  const dirty=!!git(root,['status','--porcelain'])
  const scope={name,project_id,main,head,dirty,boundary}
  const directory=join(home(),'history')
  const file=join(directory,project_id+'.json')
  const prior=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):undefined
  requireThat(!prior || (prior.name===name && full.test(prior.main)),'CONFLICT',3)
  if (action==='scan' || action==='report') {
    requireThat([task,source,ids,target].every(x=>x===undefined))
    const results=withProject(binding,p=>candidates.map(c=>report(p,c)))
    if (action==='report') {
      requireThat(apply===undefined)
      return {...scope,results,last_scan:prior?.main,full_history_review:'NOT_RUN'}
    }
    const base=prior ? git(root,['merge-base',prior.main,main],true) : ''
    const commits=lines(git(root,['rev-list','--first-parent','--reverse',base ? base+'..'+main : main]))
    const digest=inputDigest('history-scan',[scope,prior?.main,commits])
    if (apply!==undefined) {
      requireThat(digest===apply && head===main && !dirty,'CONFLICT',3)
      mkdirSync(directory,{recursive:true,mode:0o700})
      renameSync(stage(file,JSON.stringify({name,main})+'\n'),file)
    }
    return {...scope,digest,base,rewritten:!!prior && base!==prior.main,commits,
      branch:git(root,['branch','--show-current']),
      worktrees:lines(git(root,['worktree','list','--porcelain'])).filter(s=>s.startsWith('worktree ')).length,
      unmerged:lines(git(root,['branch','--no-merged',main,'--format=%(objectname)'])),
      candidates:candidates.map((c,i)=>({...c,...results[i],...sources(root,c,main)}))}
  }
  const c=candidates.find(x=>x.task===task)
  requireThat(action==='register' && c && task)
  const evidence=ids?.split(',') ?? []
  requireThat(evidence.length<12 && evidence.every(id=>uuid.safeParse(id).success) && new Set(evidence).size===evidence.length)
  const provenance=sources(root,c,main,source)
  const claim=c.decision+' 출처 '+provenance.commits.join(', ')+' / '+c.files.join(', ')+'.'
  const compareExisting=(p:Project)=>{
    const existing=[]
    const matches=recall(p,{query:c.topic,limit:6})
    const ids=matches.wiki.map(w=>w.id)
    const details=ids.flatMap((id)=>read(p,{ids:[id]}).records)
    for (const {record:r} of p.entries.values()) {
      if (r.kind==='wiki' && !p.superseded.has(r.id) &&
        (r.task_id===task || r.summary.includes(c.topic) || r.topics?.includes(c.topic) ||
          details.some(hit=>hit.id===r.id && c.topic.split(' ').every(word=>hit.summary.includes(word)))))
        existing.push({id:r.id,summary:r.summary,source_ids:r.refs.filter(ref=>ref.relation==='evidence').map(ref=>ref.dst)})
    }
    for (const id of evidence) {
      const r=p.lookup(id)?.record
      requireThat(r?.kind==='evidence' && r.source==='check' && r.task_id===task && r.observed==='passed' &&
        compare(r,root).comparison==='matched' && r.watched.some(w=>c.files.includes(w.path)),'INVALID_REFERENCE')
    }
    return existing.sort((a,b)=>a.id.localeCompare(b.id))
  }
  const existing=withProject(binding,compareExisting)
  const duplicate=existing.find(w=>w.summary===claim || w.summary===c.decision || w.summary.startsWith(c.decision+' 출처 '))
  if (duplicate && !target) return {...scope,status:'duplicate',wiki_id:duplicate.id}
  const plan={...scope,task,provenance,claim,existing,target,evidence,behavior_tests:evidence.length?'linked':'NOT_RUN'}
  const digest=inputDigest('history-register',plan)
  const held=dirty?'dirty':head!==main?'not_main':!provenance.verified?'source_unverified':
    (target ? !existing.some(w=>w.id===target) : existing.length>0) ? 'review_existing' : undefined
  if (apply===undefined) return {...plan,status:held?'held':'review',held,digest}
  requireThat(apply===digest && !held,'CONFLICT',3)
  requireThat(!Object.keys(process.env).some(k=>/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/i.test(k)),'INVALID_CHECKOUT',3)
  const paths=c.files
  const label=c.topic+' 추적 파일과 main 일치 검사'
  const key='history-'+digest
  const previous=withProject(binding,p=>[...p.entries.values()].find(({record:r})=>
    r.kind==='note' && r.request_id===key)?.record)
  if (previous) return {status:'pending_review',...withProject(binding,p=>review(p,previous.id))}
  const result=check(binding,task,paths,['git','--no-optional-locks','diff','--quiet','--no-ext-diff','--no-textconv',main,'--',...paths],
    undefined,label,{topics:[c.topic]})
  requireThat(result.observed==='passed' && result.comparison==='matched' &&
    git(root,['rev-parse','HEAD'])===main && git(root,['rev-parse','refs/heads/main'])===main &&
    inputDigest('sources',sources(root,c,main,source))===inputDigest('sources',provenance),'CONFLICT',3)
  return withProject(binding,p=>{
    requireThat(inputDigest('existing',compareExisting(p))===inputDigest('existing',existing),'CONFLICT',3)
    const note=propose(p,{task_id:task,request_id:key,claim,kind:target?'correction':'decision',
      ...(target && {target_id:target}),basis:'observed',topics:[c.topic],evidence_ids:[...evidence,result.evidence_id]})
    return {status:note.status,...review(p,note.proposal_id)}
  })
}
