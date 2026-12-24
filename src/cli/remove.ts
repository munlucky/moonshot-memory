import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { inputDigest, requireThat } from '../domain/records.js'
import { boundRoots, home } from '../store/bindings.js'
import { sessionStartHook } from '../store/session-extract-bridge.js'
import { closing, memberSpan, ownAgy, ownGroup } from './setup-hook.js'
import { commit, configure, hostGuide, paths, projectConfig, read, signature, type SetupReceipt } from './setup.js'

const cli=fileURLToPath(new URL('./main.js',import.meta.url))
type Kind='MCP'|'guide'|'SessionStart'|'pin'
type Change={file:string,before:string,after:string|null}
export type Removal={host:string,file:string,kind:Kind,status:'remove'|'removed'|'edited'|'failed',change?:Change}

// Receipts contain hashes and insertion lengths, never copies of the user's settings.
// They tell which containers setup created. An entry without one was added by hand from hook-config
// or by another data home. It still runs moonmem, so it goes too, but nothing around it does.
const byHand={file:'',before:'',after:'',created:false,start:0,length:0} as SetupReceipt
function receipts() {
  const dir=join(home(),'setup')
  const result=new Map<string,SetupReceipt[]>()
  if (!existsSync(dir)) return result
  const files=readdirSync(dir).filter(name=>/^[a-f0-9]{64}\.json$/.test(name))
    .map(name=>({name,time:statSync(join(dir,name)).mtimeMs})).sort((a,b)=>a.time-b.time)
  for (const {name} of files) {
    const items:SetupReceipt[]=JSON.parse(read(join(dir,name))!)
    const host=['codex','claude','agy','qwen'].find(h=>inputDigest(h,items)+'.json'===name)
    requireThat(host && Array.isArray(items),'CONFLICT',3)
    for (const [index,item] of items.entries()) {
      if (item.before===item.after) continue
      const key=host+':'+item.file+(host==='qwen' && index===2 ? ':hook' : '')
      if (!item.previous) result.set(key,[item])
      else result.set(key,[...result.get(key)??[],item])
    }
  }
  return result
}

const parse=(text:string)=>JSON.parse(text.replace(/^\uFEFF/,''))
function cut(text:string,start:number,end:number,preferLeft=false) {
  const left=text.slice(0,start), right=text.slice(end)
  if (preferLeft && /,\s*$/.test(left)) return left.replace(/,(\s*)$/,'$1')+right
  if (/^\s*,/.test(right)) return left+right.replace(/^(\s*),/,'$1')
  return left.replace(/,(\s*)$/,'$1')+right
}

// Locate the direct member, including its key, without stringifying siblings or large numbers.
function field(text:string,open:number,key:string,bracket:string) {
  const span=memberSpan(text,open+1,key)
  if (!span || text[span.value]!==bracket) return
  const end=closing(text,span.value+1)
  if (end!==undefined) return {...span,end:end+1}
}

function groupAt(text:string,open:number,index:number) {
  let depth=0
  for (const token of text.slice(open+1).matchAll(/"(?:\\.|[^"\\])*"|[{}[\],]/g)) {
    const value=token[0]
    if (depth===0 && value===',') index--
    if (value==='{' || value==='[') {
      if (!depth && !index && value==='{') return open+1+token.index
      depth++
    } else if (value==='}' || value===']') depth--
  }
}

function removeJson(text:string,kind:Kind,host:string,server:unknown,receipt:SetupReceipt) {
  const data=parse(text)
  const root=text.indexOf('{')
  let result:string
  if (kind==='MCP') {
    if (!isDeepStrictEqual(data.mcpServers?.moonmem,server)) return
    const owner=field(text,root,'mcpServers','{')
    const item=owner && field(text,owner.value,'moonmem','{')
    if (!owner || !item) return
    // setup inserts either a single compact member or the entire missing container.
    const addedParent=receipt.created || (!receipt.previous && receipt.length>('"moonmem":'+JSON.stringify(server)).length+1)
    const remove=addedParent && Object.keys(data.mcpServers).length===1 ? owner : item
    result=cut(text,remove.start,remove.end)
    if (parse(result).mcpServers?.moonmem!==undefined) return
  } else if (host==='agy') {
    const item=field(text,root,'moonmem','{')
    if (!item || !ownAgy(data.moonmem)) return
    result=cut(text,item.start,item.end,true)
  } else {
    if (host!=='codex' && host!=='claude' && host!=='qwen') return
    const group=sessionStartHook(host)
    const groups:unknown[]=data.hooks?.SessionStart
    if (!Array.isArray(groups) || groups.filter(g=>ownGroup(host,g)).length!==1) return
    const index=groups.findIndex(g=>ownGroup(host,g))
    const hooks=field(text,root,'hooks','{')
    const list=hooks && field(text,hooks.value,'SessionStart','[')
    if (!hooks || !list) return
    const start=groupAt(text,list.value,index)
    const end=start!==undefined ? closing(text,start+1) : undefined
    if (start===undefined || end===undefined || !isDeepStrictEqual(parse(text.slice(start,end+1)),groups[index])) return
    const size=JSON.stringify(group).length
    if (groups.length===1 && receipt.length>size+1) {
      const remove=Object.keys(data.hooks).length===1 && receipt.length>size+'"SessionStart":[]'.length+1 ? hooks : list
      result=cut(text,remove.start,remove.end)
    } else result=cut(text,start,end+1,true)
  }
  const empty=Object.keys(parse(result)).length===0
  return empty && receipt.created ? null : result
}

function removeBlock(text:string,block:string,kind:Kind,receipt:SetupReceipt) {
  const markers=kind==='guide' ? /<!--\s*moonmem\s*:\s*(?:start|end)\b/gi : /^\s*\[mcp_servers\.moonmem\]/gm
  if (text.match(markers)?.length!==(kind==='guide'?2:1)) return
  let start=text.indexOf(block)
  if (start<0 || (start && text[start-1]!=='\n' && !(start===1 && text[0]==='\uFEFF'))) return
  const tail=text.slice(start+block.length)
  if (tail && !/^\r?\n/.test(tail)) return
  // Extra TOML properties belong to the edited entry, up to the next table.
  if (kind==='MCP') {
    for (const line of tail.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break
      if (!/^\s*(#.*)?$/.test(line)) return
    }
  }
  if (receipt.length===block.length+2 && start && text[start-1]==='\n') start--
  const result=text.slice(0,start)+tail.replace(/^\r?\n/,'')
  return receipt.created && !result ? null : result
}

function undoPin(text:string,id:string,receipt:SetupReceipt) {
  if (!receipt.previous?.startsWith('release:')) return
  const old=cli.replace(/[a-f0-9]{40}(?=[\\/]node_modules[\\/]moonshot-memory[\\/]dist[\\/]cli[\\/]main\.js$)/,
    receipt.previous.slice('release:'.length))
  const args=(entry:string)=>'args = '+JSON.stringify([entry,'serve',id])
  const lines=text.split(/\r?\n/)
  if (old===cli || lines.filter(line=>line===args(cli)).length!==1) return
  const at=text.indexOf(args(cli))
  const section=text.slice(0,at).split(/\r?\n/).filter(line=>line.trimStart().startsWith('[')).at(-1)
  if (section?.trim()!=='[mcp_servers.moonmem]') return
  return text.slice(0,at)+args(old)+text.slice(at+args(cli).length)
}

export function planRemoval() {
  const history=receipts()
  const files:Removal[]=[]
  function plan(host:string,file:string,kind:Kind,id?:string) {
    const writes=history.get(host+':'+file+(host==='qwen' && kind==='SessionStart' ? ':hook' : ''))
    if (!writes && kind==='pin') return
    const initial=writes?.[0] ?? byHand, last=writes?.at(-1) ?? byHand
    const item:Removal={host,file,kind,status:'edited'}
    try {
      const previous=files.find(f=>f.file===file)?.change
      const before=previous ? previous.after : read(file)
      if (before===null || signature(before)===initial.before) return
      let after:string|null|undefined
      if (kind==='pin') {
        if (!before.includes(JSON.stringify([cli,'serve',id]))) {
          const prior=last.previous?.slice('release:'.length)
          if (prior && before.includes(prior)) return
        }
        after=undoPin(before,id!,last)
      }
      else if (kind==='guide') after=removeBlock(before,hostGuide(host),kind,initial)
      else if (kind==='SessionStart') after=removeJson(before,kind,host,null,initial)
      else {
        const args=[cli,'serve',...host==='qwen'?['--qwen']:[]]
        const expected=configure(host,file,null,args)!.after!
        after=host==='codex' ? removeBlock(before,expected.trimEnd(),kind,initial) :
          removeJson(before,kind,host,parse(expected).mcpServers.moonmem,initial)
      }
      if (after!==undefined) {
        // A blank pre-existing JSON file had no braces. Recover its exact whitespace.
        if (writes?.length===1 && !initial.previous && signature(before)===initial.after) {
          const original=before.slice(0,initial.start)+before.slice(initial.start+initial.length)
          if (signature(original)===initial.before) after=original
        }
        item.change={file,before,after}
        item.status='remove'
      } else if ((kind==='guide' && !/<!--\s*moonmem/i.test(before)) ||
        (kind==='MCP' && (host==='codex' ? !before.includes('moonmem') : !parse(before).mcpServers?.moonmem)) ||
        (kind==='SessionStart' && !before.replaceAll('\\\\','/').includes(join(home(),'hook.mjs').replaceAll('\\','/')))) return
    } catch { item.status='failed' }
    files.push(item)
  }
  for (const host of ['codex','claude','agy','qwen']) {
    const {files,hookFile}=paths(host)
    if (host==='qwen') plan(host,hookFile!,'SessionStart')
    plan(host,files[0]!,'MCP')
    plan(host,files[1]!,'guide')
    if (hookFile && host!=='qwen') plan(host,hookFile,'SessionStart')
  }
  for (const {root,binding_id} of boundRoots()) plan('codex',projectConfig(root),'pin',binding_id)
  return files
}

export function applyRemoval(items:Removal[]) {
  for (const item of items) if (item.change) {
    try { commit([item.change]); item.status='removed' }
    catch { item.status='failed' }
  }
}
