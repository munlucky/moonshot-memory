import { spawnSync } from 'node:child_process'
import { requireThat } from '../../domain/records.js'

export function git(root:string,args:string[],optional=false) {
  const result=spawnSync('git',['--no-optional-locks','-C',root,...args],{
    encoding:'utf8',timeout:15000,windowsHide:true,maxBuffer:16*1024*1024,
    env:Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)))})
  if (optional && result.status!==0) return ''
  requireThat(result.status===0,'INVALID_CHECKOUT',3)
  return result.stdout.trim()
}
