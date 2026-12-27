import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { Fault, inputDigest, requireThat } from '../domain/records.js'
import { replaceFile, stage } from '../store/files.js'

// The files each host always reads from the project folder.
const FILES = {claude:'CLAUDE.md',codex:'AGENTS.md'} as const
// Codex stops reading project instructions at 32 KiB, so rules past that point need the other route.
const CODEX_FILE_LIMIT = 32768
// A longer block goes to this file and the block keeps only a pointer to it.
export const RULES_FILE = 'moonmem-rules.md'
export const RULES_FILE_LIMIT = 24576
const SIDE_HEAD = '<!-- moonmem:rules-file: written by moonmem rules, edits are overwritten -->'
const sideText = (side:string) => SIDE_HEAD+'\n'+side+'\n'
export type RuleHost = keyof typeof FILES
export type RuleFile = {host:RuleHost, name:string, state:'absent'|'current'|'stale'|'conflict', whole:boolean}

const MARKER = /<!--\s*moonmem:rules:(?:start|end)\b/g
const BLOCK = /<!-- moonmem:rules:start ([0-9a-f]{12}) -->\r?\n([\s\S]*?)\r?\n<!-- moonmem:rules:end -->/
const lf = (text:string) => text.replace(/\r\n/g,'\n')
// Shows whether someone edited the block after moonmem wrote it. No other state is kept.
const mark = (body:string) => createHash('sha256').update(body).digest('hex').slice(0,12)

function load(root:string, host:RuleHost) {
  const file = join(root,FILES[host])
  const stat = lstatSync(file,{throwIfNoEntry:false})
  if (!stat) return {file,text:null,mode:0o644}
  requireThat(stat.isFile(),'CONFLICT',3)
  return {file,text:new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(file)),mode:stat.mode & 0o777}
}

function locate(text:string) {
  const markers = text.match(MARKER)?.length ?? 0
  if (!markers) return
  const match = BLOCK.exec(text)
  requireThat(markers===2 && match && match[1]===mark(lf(match[2]!)),'CONFLICT',3)
  return {start:match!.index,end:match!.index+match![0].length,body:lf(match![2]!)}
}

function loadSide(root:string) {
  const file = join(root,RULES_FILE)
  const stat = lstatSync(file,{throwIfNoEntry:false})
  if (!stat) return {file,text:null}
  requireThat(stat.isFile(),'CONFLICT',3)
  const text = lf(readFileSync(file,'utf8'))
  // Never replace or delete a file of the same name that moonmem did not write.
  requireThat(text.startsWith(SIDE_HEAD),'CONFLICT',3)
  return {file,text}
}

function writeSide(root:string, side:string|undefined) {
  const {file,text} = loadSide(root)
  if (side===undefined) {
    if (text!==null) unlinkSync(file)
    return
  }
  if (text===sideText(side)) return
  replaceFile(stage(file,sideText(side)),file)
}

const otherBlock = (root:string, host:string) => (Object.keys(FILES) as RuleHost[]).some(h => h!==host && !!load(root,h).text?.match(MARKER))

export function ruleFile(root:string, host:RuleHost, body:string, side?:string): RuleFile {
  const name = FILES[host]
  try {
    const {text} = load(root,host)
    const found = text===null ? undefined : locate(text)
    const sideOk = side===undefined || loadSide(root).text===sideText(side)
    return {host,name,state:!found ? 'absent' : found.body===body && sideOk ? 'current' : 'stale',
      whole:host!=='codex' || Buffer.byteLength(text ?? '')<=CODEX_FILE_LIMIT}
  } catch { return {host,name,state:'conflict',whole:false} }
}

function plan(root:string, host:RuleHost, body:string|undefined) {
  const {file,text,mode} = load(root,host)
  const before = text ?? ''
  const found = locate(before)
  const eol = before.includes('\r\n') ? '\r\n' : '\n'
  let after: string
  if (body===undefined) {
    if (!found) return {file,mode,before:text,after:text}
    const head = before.slice(0,found.start)
    const tail = before.slice(found.end).replace(/^\r?\n/,'')
    after = (head.endsWith(eol+eol) ? head.slice(0,-eol.length) : head)+tail
    return {file,mode,before:text,after:after || null}
  }
  // A rule that contains a marker would end the block early.
  requireThat(!body.match(MARKER),'CONFLICT',3)
  const block = ['<!-- moonmem:rules:start '+mark(body)+' -->',...body.split('\n'),'<!-- moonmem:rules:end -->'].join(eol)
  if (found) after = before.slice(0,found.start)+block+before.slice(found.end)
  else after = before+(before ? (before.endsWith('\n') ? '' : eol)+eol : '')+block+eol
  return {file,mode,before:text,after:found?.body===body ? text : after}
}

function write({file,mode,before,after}:ReturnType<typeof plan>) {
  if (before===after) return
  if (after===null) return unlinkSync(file)
  const temp = stage(file,after)
  chmodSync(temp,mode)
  replaceFile(temp,file)
}

export function exportRules(root:string, host:string, body:string, count:number, options:{apply?:string,remove?:boolean}, side?:string) {
  requireThat(Object.hasOwn(FILES,host) && !(options.remove && options.apply!==undefined))
  const change = plan(root,host as RuleHost,options.remove ? undefined : body)
  const command = 'moonmem rules '+host
  const base = {host,file:change.file}
  if (options.remove) {
    // Validate ownership before removing the last pointer to the shared file.
    const last = !otherBlock(root,host)
    if (last) loadSide(root)
    write(change)
    if (last) writeSide(root,undefined)
    return {...base,status:change.before===change.after ? 'absent' : 'removed'}
  }
  const sideBefore = loadSide(root).text
  const sideCurrent = sideBefore===(side===undefined ? sideBefore : sideText(side))
  if (change.before===change.after && sideCurrent) return {...base,rules:count,status:'current',next:command+' --remove'}
  const bytes = Buffer.byteLength(change.after!)
  const report = {...base,rules:count,bytes,...(host==='codex' && bytes>CODEX_FILE_LIMIT && {warning:'CODEX_FILE_LIMIT'})}
  const digest = inputDigest('rules-file',[host,change.file,change.before,change.after,sideBefore,side ?? null])
  if (options.apply===undefined) return {...report,status:'preview',digest,block:body,...(side!==undefined && {rules_file:RULES_FILE}),
    note:'이 파일은 저장소에 커밋될 수 있습니다. 적용하면 이후 승인과 정정 때 이 블록만 함께 갱신합니다.',
    next:command+' --apply '+digest}
  requireThat(options.apply===digest,'CONFLICT',3)
  writeSide(root,side)
  write(change)
  return {...report,status:'applied',next:command+' --remove'}
}

// Only a block the user already applied is kept in step. A failure never undoes an approval.
export function refreshRules(root:string, block:()=>{body:string, side?:string}) {
  const done: {file:string, status:string}[] = []
  for (const host of Object.keys(FILES) as RuleHost[]) {
    const name = FILES[host]
    try {
      const {text} = load(root,host)
      if (text===null || !text.match(MARKER)) continue
      const {body,side} = block()
      const change = plan(root,host,body)
      const sideCurrent = loadSide(root).text===(side===undefined ? null : sideText(side))
      if (change.before===change.after && sideCurrent) continue
      writeSide(root,side)
      write(change)
      done.push({file:name,status:'updated'})
    } catch (error) { done.push({file:name,status:error instanceof Fault ? error.code : 'STORE_ERROR'}) }
  }
  return done
}
