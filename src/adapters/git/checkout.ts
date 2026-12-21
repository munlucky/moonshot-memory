import { execFile, spawnSync } from 'node:child_process'
import { requireThat } from '../../domain/records.js'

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
