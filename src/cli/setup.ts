import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { inputDigest, requireThat } from '../domain/records.js'
import { home } from '../store/bindings.js'
import { stage } from '../store/files.js'

// Exact 0616f38 output. Also used to restore upgrades without storing user text.
const previous0616f38 = [
  '<!-- moonmem:start -->',
  'For each work objective use memory_recall across tasks, then memory_read relevant IDs.',
  'Compare approved wiki and independent evidence with current code and instructions.',
  'Use memory_resume for continuity. Relay snapshots are historical. Never control Relay from memory.',
  'Keep the same task_id across sessions. Record actual checks with moonmem check.',
  'Tag checks with --topic and writes with topics. Use only known host, session_id and event_id for event.',
  'For user decisions propose with basis user_statement. At task boundaries use moonmem review --task to inspect pending work.',
  'Use memory_handoff for unfinished independent work and memory_propose for durable lessons or decisions.',
  'Distinguish observations, user statements and hypotheses. Leave review, approval and sharing to the user.',
  'Never store secrets, personal data or raw logs. On UNBOUND stop memory access and reconnect.',
  '<!-- moonmem:end -->'
].join('\n')

// Exact 0dfc409 output. Also used to restore upgrades without storing user text.
const previous0dfc409 = [
  '<!-- moonmem:start -->',
  'For past decisions (including decisions to resume), lessons or failures, use memory_recall once across tasks. It searches approved wiki and checks independently.',
  'Use one memory_read batch for up to five distinct selected wiki and directly related check IDs.',
  'For the current next action start with memory_resume. Without an open handoff report it unknown. Relay snapshots are historical. Never control Relay from memory.',
  'Separate user decisions, agent plans and independent checks. Compare with current code and instructions. Flag missing, changed or conflicting evidence and unverified execution.',
  'Distinguish partial failure from zero hits. Stop when answered or no new evidence appears. Narrow only for an unresolved fact with a new clue.',
  'On UNBOUND stop memory access and reconnect after fixing the binding. Never bypass denial, grant blanket access or expand retrieval to shell, host logs, L0 or other memory servers.',
  'Keep the same task_id across sessions. Record actual checks with moonmem check.',
  'Tag checks with --topic and writes with topics. Use only known host, session_id and event_id for event.',
  'For user decisions propose with basis user_statement. At task boundaries use moonmem review --task to inspect pending work.',
  'Use memory_handoff for unfinished independent work and memory_propose for durable lessons or decisions.',
  'Distinguish observations, user statements and hypotheses. Leave review, approval and sharing to the user.',
  'Never store secrets, personal data or raw logs.',
  '<!-- moonmem:end -->'
].join('\n')

const previousF205dc7 = [
  '<!-- moonmem:start -->',
  'For past decisions (including decisions to resume), lessons or failures, use memory_recall once across tasks. It searches approved wiki and checks independently.',
  'Use one memory_read batch for up to five distinct selected wiki and directly related check IDs.',
  'For the current next action start with memory_resume. Without an open handoff report it unknown. Relay snapshots are historical. Never control Relay from memory.',
  'For failure analysis or resume check history, call memory_episode_v1 only after memory_recall or memory_resume identifies one task via allowed record_ids (or explicit task_id when available). Never guess an ambiguous task or treat an episode as an open handoff.',
  'Separate user decisions, agent plans and independent checks. Compare with current code and instructions. Flag missing, changed or conflicting evidence and unverified execution.',
  'Distinguish partial failure from zero hits. Stop when answered or no new evidence appears. Narrow only for an unresolved fact with a new clue.',
  'On UNBOUND stop memory access and reconnect after fixing the binding. Never bypass denial, grant blanket access or expand retrieval to shell, host logs, L0 or other memory servers.',
  'Keep the same task_id across sessions. Record actual checks with moonmem check.',
  'Tag checks with --topic and writes with topics. Use only known host, session_id and event_id for event.',
  'For user decisions propose with basis user_statement. At task boundaries use moonmem review --task to inspect pending work.',
  'Use memory_handoff for unfinished independent work and memory_propose for durable lessons or decisions.',
  'Distinguish observations, user statements and hypotheses. Leave review, approval and sharing to the user.',
  'Never store secrets, personal data or raw logs.',
  '<!-- moonmem:end -->'
].join('\n')

function reuseGuide(qwen:boolean) {
  const guide=previousF205dc7.replace('For past decisions',
    'In a new session, check relevant existing memory before repeating prior work. For past decisions')
    .replace('At task boundaries use moonmem review --task to inspect pending work.',
      'Use moonmem status for project totals and moonmem review for pending proposals across tasks.')
    .replace('Flag missing','A matched comparison checks the recorded scope only. Flag missing')
  return qwen ? guide.replace(' (or explicit task_id when available)','')
    .replace('Separate user decisions', 'Use only required query inputs in Qwen. Call memory_resume with {}. Separate user decisions') : guide
}

const previousGuides = {
  'f205dc7': previousF205dc7,
  '0616f38': previous0616f38,
  '0dfc409': previous0dfc409
}

function paths(host: string) {
  const user = homedir()
  const codex = resolve(process.env.CODEX_HOME || join(user,'.codex'))
  const targets: Record<string,string[]> = {
    codex:[join(codex,'config.toml'),join(codex,'AGENTS.md')],
    claude:[join(user,'.claude.json'),join(user,'.claude','CLAUDE.md')],
    agy:[join(user,'.gemini','config','mcp_config.json'),join(user,'.gemini','GEMINI.md')],
    qwen:[join(user,'.qwen','settings.json'),join(user,'.qwen','QWEN.md')]
  }
  requireThat(Object.hasOwn(targets,host))
  return targets[host]!
}

function read(file:string) {
  const stat = lstatSync(file,{throwIfNoEntry:false})
  if (!stat) return null
  requireThat(stat.isFile(),'CONFLICT',3)
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(file))
}

function append(text:string, block:string, marker:RegExp) {
  const matches = text.match(marker)
  if (matches) return matches.length === 1 && text.includes(block) ? text : undefined
  return text + (text && !text.endsWith('\n') ? '\n' : '') + block + '\n'
}

function object(value:unknown): value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Claude can also have per-project mcpServers. Only edit the user-level object.
function serverOffset(text:string) {
  let depth = 0
  let offset: number | undefined
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]]/g)) {
    const value = token[0]
    if (value === '{' || value === '[') depth++
    else if (value === '}' || value === ']') depth--
    else if (depth === 1 && JSON.parse(value) === 'mcpServers') {
      const end = token.index + value.length
      const open = /^\s*:\s*\{/.exec(text.slice(end))
      if (!open) continue
      if (offset !== undefined) return
      offset = end + open[0].length
    }
  }
  return offset
}

function moonmemSpan(text:string, mcpOpenEnd:number): [number, number] | undefined {
  let depth = 1
  let span: [number, number] | undefined
  let capturing = false
  let objStart = -1
  const re = /"(?:\\.|[^"\\])*"|[{}[\]]/g
  re.lastIndex = mcpOpenEnd
  for (let match = re.exec(text); match; match = re.exec(text)) {
    const value = match[0]
    if (value === '{' || value === '[') {
      if (capturing && depth === 1 && value === '{' && objStart < 0) objStart = match.index
      depth++
    } else if (value === '}' || value === ']') {
      depth--
      if (capturing && depth === 1 && objStart >= 0) {
        if (span) return
        span = [objStart, match.index + 1]
        capturing = false
        objStart = -1
      }
      if (depth === 0) break
    } else if (depth === 1 && JSON.parse(value) === 'moonmem') {
      const end = match.index + value.length
      if (/^\s*:\s*\{/.test(text.slice(end))) {
        if (span || capturing) return
        capturing = true
      }
    }
  }
  return span
}

type Upgrade = {start:number, length:number, previous:keyof typeof previousGuides|'0dfc409-episodes-v1'}
type Change = {file:string, before:string|null, after:string|null, upgrade?:Upgrade}

function codexBlock(command:string, args:string[]) {
  return ['[mcp_servers.moonmem]','command = '+JSON.stringify(command),
    'args = '+JSON.stringify(args),'env_vars = ["MOONSHOT_MEMORY_BINDING"]',
    'env = { MOONSHOT_MEMORY_HOME = '+JSON.stringify(home())+' }'].join('\n')
}

function configure(host:string, file:string, before:string|null, args:string[]):Change|undefined {
  const text = before ?? ''
  const command = process.execPath
  const env = {MOONSHOT_MEMORY_HOME:home()}
  if (host === 'codex') {
    const block = codexBlock(command,args)
    const marker = /^\s*(?:\[\s*)?["']?mcp_servers["']?\s*(?:\.\s*["']?moonmem\b|=)/gm
    const matches = text.match(marker)
    if (!matches) return {file,before,after:append(text,block,marker)!}
    if (matches.length !== 1) return
    if (text.includes(block)) return {file,before,after:before}
    const legacy = codexBlock(command,[...args,'--episodes-v1'])
    const start = text.indexOf(legacy)
    if (start < 0 || (start > 0 && text[start-1] !== '\n' && !(start === 1 && text[0] === '\uFEFF'))) return
    const tail = start + legacy.length
    if (tail !== text.length && !/^\r?\n/.test(text.slice(tail))) return
    return {file,before,after:text.slice(0,start)+block+text.slice(tail),
      upgrade:{start,length:block.length,previous:'0dfc409-episodes-v1'}}
  }
  const server = {...(host === 'claude' && {type:'stdio'}),command,args,env}
  if (!text.trim()) return {file,before,after:text + JSON.stringify({mcpServers:{moonmem:server}},null,2)+'\n'}
  // Insert only at the owning object. Re-serializing unrelated settings can lose precision.
  const data = JSON.parse(text.replace(/^\uFEFF/,''))
  if (!object(data)) return
  const nested = Object.hasOwn(data,'mcpServers')
  const owner = nested ? data.mcpServers : data
  if (!object(owner)) return
  if (nested && Object.hasOwn(owner,'moonmem')) {
    if (isDeepStrictEqual(owner.moonmem,server)) return {file,before,after:before}
    const legacyServer = {...server,args:[...args,'--episodes-v1']}
    if (!isDeepStrictEqual(owner.moonmem,legacyServer)) return
    const offset = serverOffset(text)
    if (offset === undefined) return
    const span = moonmemSpan(text,offset)
    if (!span) return
    const [objStart,objEnd] = span
    const slice = text.slice(objStart,objEnd)
    const oldArgs = JSON.stringify(legacyServer.args)
    const newArgs = JSON.stringify(server.args)
    const rel = slice.indexOf(oldArgs)
    if (rel < 0 || slice.indexOf(oldArgs,rel+1) >= 0) return
    const start = objStart + rel
    const result = text.slice(0,start)+newArgs+text.slice(start+oldArgs.length)
    const parsed = JSON.parse(result.replace(/^\uFEFF/,''))
    if (isDeepStrictEqual(parsed.mcpServers?.moonmem,server)) {
      return {file,before,after:result,upgrade:{start,length:newArgs.length,previous:'0dfc409-episodes-v1'}}
    }
    return
  }
  const offset = nested ? serverOffset(text) : text.indexOf('{')+1
  if (offset === undefined) return
  const item = '"moonmem":'+JSON.stringify(server)
  const addition = (nested ? item : '"mcpServers":{'+item+'}') + (Object.keys(owner).length ? ',' : '')
  const result = text.slice(0,offset)+addition+text.slice(offset)
  const parsed = JSON.parse(result.replace(/^\uFEFF/,''))
  if (isDeepStrictEqual(parsed.mcpServers?.moonmem,server)) return {file,before,after:result}
}

function guide(file:string, before:string|null, instructions:string):Change|undefined {
  const text=before??''
  const marker=/<!--\s*moonmem\s*:\s*(?:start|end)\b/gi
  const markers=text.match(marker)
  if (!markers) return {file,before,after:append(text,instructions,marker)!}
  if (markers.length!==2) return
  const start=text.indexOf('<!-- moonmem:start -->')
  if (start<0 || (start>0 && text[start-1]!=='\n' && !(start===1 && text[0]==='\uFEFF'))) return
  const end=text.indexOf('<!-- moonmem:end -->',start)
  if (end<0) return
  const tail=end+'<!-- moonmem:end -->'.length
  if (tail!==text.length && !/^\r?\n/.test(text.slice(tail))) return
  const block=text.slice(start,tail)
  if (block===instructions) return {file,before,after:before}
  for (const [version, prior] of Object.entries(previousGuides) as Array<[keyof typeof previousGuides, string]>) {
    if (block===prior) {
      return {file,before,after:text.slice(0,start)+instructions+text.slice(tail),
        upgrade:{start,length:instructions.length,previous:version}}
    }
  }
}

const signature = (text:string|null) => inputDigest('setup-file',text)
function receipt({file,before,after,upgrade}:Change) {
  if (upgrade!==undefined) return {file,before:signature(before),after:signature(after),created:false,
    start:upgrade.start,length:upgrade.length,previous:upgrade.previous}
  const old = before ?? ''
  let start = 0
  while (start < old.length && old[start] === after![start]) start++
  return {file,before:signature(before),after:signature(after),created:before === null,
    start,length:after!.length-old.length}
}

function write(file:string, data:string|null) {
  if (data === null) return unlinkSync(file)
  mkdirSync(dirname(file),{recursive:true,mode:0o700})
  renameSync(stage(file,data),file)
}

function commit(changes:Change[]) {
  const done:Change[] = []
  try {
    for (const change of changes) {
      const {file,before,after} = change
      if (before === after) continue
      requireThat(read(file) === before,'CONFLICT',3)
      write(file,after)
      done.push(change)
    }
  } catch (error) {
    for (const {file,before,after} of done.reverse()) if (read(file) === after) write(file,before)
    throw error
  }
}

type SetupOptions={apply?:string,restore?:string,diagnose?:boolean,'dry-run'?:boolean}

export function setup(host:string, options:SetupOptions) {
  const {apply,restore,diagnose} = options
  requireThat([apply,restore,diagnose,options['dry-run']].filter(v=>v !== undefined).length <= 1)
  const files = paths(host)
  const directory = join(home(),'setup')
  const entry = fileURLToPath(new URL('./main.js',import.meta.url))
  const command='moonmem setup '+host
  const preview=command+' --dry-run'
  const qwen=host==='qwen'
  const instructions=reuseGuide(qwen)
  const capabilities={query_inputs:qwen?'required_only':'standard',
    episode_inputs:qwen?['record_ids']:['record_ids','task_id'],guide:files[1],config:files[0]}
  const checks={host,entry,capabilities,memory_home:home(),host_call:'NOT_RUN',roots:'NOT_RUN',
    instruction_loading:'NOT_RUN',tool_discovery:'NOT_RUN'}
  const args = [entry,'serve']
  if (host === 'qwen') args.push('--qwen')
  if (restore !== undefined) {
    requireThat(/^[a-f0-9]{64}$/.test(restore))
    const raw = read(join(directory,restore+'.json'))
    requireThat(raw,'CONFLICT',3)
    const entries:ReturnType<typeof receipt>[] = JSON.parse(raw)
    requireThat(inputDigest(host,entries) === restore && entries.length === files.length,'CONFLICT',3)
    const changes = files.map((file,i)=>{
      const item = entries[i]!
      const before = read(file)
      requireThat(file === item.file,'CONFLICT',3)
      if (signature(before) === item.before) return {file,before,after:before}
      requireThat(before !== null && signature(before) === item.after,'CONFLICT',3)
      const removed = item.previous==='f205dc7' ? previousF205dc7
        : item.previous==='0616f38' ? previous0616f38
        : item.previous==='0dfc409' ? previous0dfc409
        : item.previous==='0dfc409-episodes-v1'
          ? (host === 'codex' ? codexBlock(process.execPath,[...args,'--episodes-v1']) : JSON.stringify([...args,'--episodes-v1']))
        : ''
      const after = item.created ? null : before.slice(0,item.start)+removed+before.slice(item.start+item.length)
      requireThat(signature(after) === item.before,'CONFLICT',3)
      return {file,before,after}
    })
    commit(changes)
    return {...checks,status:'restored',next:preview}
  }
  const changes:Change[] = []
  const report = files.map((file,i)=>{
    const before = read(file)
    const change = i===0 ? configure(host,file,before,args) : guide(file,before,instructions)
    if (!change) return {file,state:'conflict'}
    changes.push(change)
    return {file,state:change.upgrade!==undefined?'upgrade':before===change.after?'matched':before===null?'create':'insert'}
  })
  const result = {...checks,files:report,operation:changes.some(c=>c.upgrade)?'upgrade':'install'}
  const conflict = changes.length !== files.length
  const configured=changes.every(c=>c.before === c.after)
  if (conflict || diagnose || configured) {
    requireThat(!conflict || apply === undefined,'CONFLICT',3)
    if (conflict) return {...checks,files:report,status:'conflict',
      next:'사용자 수정과 중복 등록을 확인하세요. 설치 경로 변경 시 이전 설치본의 --restore <digest>로 복원한 뒤 '+preview}
    if (configured) return {...checks,files:report,status:'configured',
      next:'프로젝트에서 moonmem bind와 moonmem doctor를 실행한 뒤 '+host+' 새 세션에서 지침과 도구 호출을 확인하세요.'}
    return {...result,status:'missing',next:preview}
  }
  const entries = changes.map(receipt)
  const digest = inputDigest(host,entries)
  if (apply === undefined) return {...result,status:'preview',digest,...(host === 'qwen' && {args}),
    instructions,next:command+' --apply '+digest}
  requireThat(apply === digest,'CONFLICT',3)
  write(join(directory,digest+'.json'),JSON.stringify(entries))
  commit(changes)
  return {...result,status:'applied',digest,restore:command+' --restore '+digest,next:command+' --diagnose'}
}
