import { execFile, spawnSync } from 'node:child_process'
import { requireThat } from '../../domain/records.js'
import { gitLayout, wholeHistory } from './layout.js'

function options() {
  return {encoding:'utf8' as const,timeout:15000,windowsHide:true,maxBuffer:16*1024*1024,
    env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)))}
}

export function probeGit(root:string,args:string[]) {
  return new Promise<string>(resolve=>{
    execFile('git',['--no-optional-locks','-C',root,...args],options(),
      (error,stdout)=>resolve(error ? '' : stdout.trim()))
  })
}

export function git(root:string,args:string[],optional=false) {
  const result=spawnSync('git',['--no-optional-locks','-C',root,...args],options())
  if (optional && result.status!==0) return ''
  requireThat(result.status===0,'INVALID_CHECKOUT',3)
  return result.stdout.trim()
}

export function fullObjectId(value:unknown):value is string {
  return typeof value==='string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value)
}

// No revision expressions, replacement refs or network fetches for transcript metadata.
export function commitIds(root:string,ids:string[]) {
  const plain=gitLayout(root)
  const shape=plain && wholeHistory(plain) ? 'false\nsha1' : git(root,['rev-parse','--is-shallow-repository','--show-object-format'])
  requireThat(shape==='false\nsha1' || shape==='false\nsha256','INVALID_CHECKOUT',3)
  const input=ids.filter(id=>fullObjectId(id) && id.length===(shape.endsWith('sha1')?40:64))
  const commits=new Set<string>()
  if (!input.length) return commits
  const opts=options()
  const result=spawnSync('git',['--no-optional-locks','--no-replace-objects','-C',root,'cat-file','--batch-check'],{
    ...opts,env:{...opts.env,GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1'},input:input.join('\n')+'\n'
  })
  requireThat(result.status===0 && !result.stderr,'INVALID_CHECKOUT',3)
  const lines=result.stdout.trim().split(/\r?\n/)
  requireThat(lines.length===input.length,'INVALID_CHECKOUT',3)
  for (const [i,id] of input.entries()) {
    const [oid,type]=lines[i]!.split(' ')
    requireThat(oid===id && ['commit','tree','tag','blob','missing'].includes(type!),'INVALID_CHECKOUT',3)
    if (type==='commit') commits.add(id)
  }
  return commits
}
