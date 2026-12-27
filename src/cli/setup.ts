import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { Fault, inputDigest, requireThat } from '../domain/records.js'
import { bind, boundRoots, current, home, type Binding } from '../store/bindings.js'
import { replaceFile, stage } from '../store/files.js'
import { installLauncher } from '../store/session-extract-bridge.js'
import { launcherReady, registerHook } from './setup-hook.js'
import {
  discoverOnboardingScope, formatOnboardingScopePreview, resolveHostHomes, writeScopeManifest,
  type HostHomeOverrides, type OnboardingScopePreview
} from '../adapters/sessions/onboarding-scope.js'
import { loadSyncState } from '../adapters/sessions/sync-state.js'
import type { startSync as startSyncType } from '../adapters/sessions/sync.js'
import type { scheduleSync as scheduleSyncType } from '../adapters/sessions/schedule.js'
import { tr } from './language.js'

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

// Exact 613ae5a output, still current for Qwen and agy.
function reuseGuide(qwen:boolean) {
  const guide=previousF205dc7.replace('For past decisions',
    'In a new session, check relevant existing memory before repeating prior work. For past decisions')
    .replace('At task boundaries use moonmem review --task to inspect pending work.',
      'Use moonmem status for project totals and moonmem review for pending proposals across tasks.')
    .replace('Flag missing','A matched comparison checks the recorded scope only. Flag missing')
  return qwen ? guide.replace(' (or explicit task_id when available)','')
    .replace('Separate user decisions', 'Use only required query inputs in Qwen. Call memory_resume with {}. Separate user decisions') : guide
}

// Measured with Claude Code and Codex: without an explicit moment to act, stated rules were rarely proposed.
const PROPOSE_RULE = 'Before ending a turn, check whether the user stated a rule or preference that should hold beyond this task. ' +
  'If so, call memory_propose once for each such rule with basis user_statement, quoting their sentence in its original language, ' +
  'even when the task itself is done. One-off instructions for the current change are not rules.'

export function hostGuide(host:string) {
  const guide = reuseGuide(host==='qwen')
  return host==='claude' || host==='codex' ? guide.replace('<!-- moonmem:start -->\n','<!-- moonmem:start -->\n'+PROPOSE_RULE+'\n') : guide
}

const previousGuides = {
  '613ae5a': reuseGuide(false),
  'f205dc7': previousF205dc7,
  '0616f38': previous0616f38,
  '0dfc409': previous0dfc409
}

export function paths(host: string, overrides?: HostHomeOverrides) {
  const homes = resolveHostHomes(overrides)
  const targets: Record<string,string[]> = {
    codex:[join(homes.codexHome,'config.toml'),join(homes.codexHome,'AGENTS.md')],
    claude:[join(homes.userHome,'.claude.json'),join(homes.claudeHome,'CLAUDE.md')],
    agy:[join(homes.agyHome,'config','mcp_config.json'),join(homes.agyHome,'GEMINI.md')],
    qwen:[join(homes.qwenHome,'settings.json'),join(homes.qwenHome,'QWEN.md')]
  }
  requireThat(Object.hasOwn(targets,host))
  const hooks:Record<string,string> = {codex:join(homes.codexHome,'hooks.json'),claude:join(homes.claudeHome,'settings.json'),
    qwen:targets.qwen![0]!,agy:join(homes.agyHome,'config','hooks.json')}
  return {files:targets[host]!,hookFile:hooks[host]}
}

export function read(file:string) {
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

type Upgrade = {start:number, length:number, previous:keyof typeof previousGuides|'0dfc409-episodes-v1'|`release:${string}`}
type Change = {file:string, before:string|null, after:string|null, upgrade?:Upgrade}

function codexBlock(command:string, args:string[]) {
  return ['[mcp_servers.moonmem]','command = '+JSON.stringify(command),
    'args = '+JSON.stringify(args),'env_vars = ["MOONSHOT_MEMORY_BINDING"]',
    'env = { MOONSHOT_MEMORY_HOME = '+JSON.stringify(home())+' }'].join('\n')
}

// Releases sit side by side in folders named by commit. A registration that differs from
// this release only by that name was written by setup and moves without losing user edits.
function releases(text:string, entry:string) {
  const own = /[\\/]([0-9a-f]{40})[\\/]node_modules[\\/]moonshot-memory[\\/]dist[\\/]cli[\\/]main\.js$/.exec(entry)?.[1]
  if (!own) return []
  const [head,tail] = JSON.stringify(entry).split(own) as [string,string]
  const found:Array<{start:number, after:string, previous:`release:${string}`}> = []
  for (let at = text.indexOf(head); at >= 0; at = text.indexOf(head,at+1)) {
    const start = at+head.length
    const old = text.slice(start,start+own.length)
    if (old !== own && /^[0-9a-f]{40}$/.test(old) && text.startsWith(tail,start+own.length))
      found.push({start,after:text.slice(0,start)+own+text.slice(start+own.length),previous:`release:${old}`})
  }
  return found
}

function moved(host:string, file:string, before:string|null, args:string[]):Change|undefined {
  const matches = releases(before ?? '',args[0]!).filter(({after})=>{
    const change = configure(host,file,after,args)
    return change && change.before === change.after
  })
  if (matches.length !== 1) return
  const {start,after,previous} = matches[0]!
  return {file,before,after,upgrade:{start,length:40,previous}}
}

// A bound project can pin Codex to one release in its own config, which overrides the user entry.
export const projectConfig = (root:string) => join(root,'.codex','config.toml')
function pins(entry:string):Change[] {
  let roots:ReturnType<typeof boundRoots>
  try { roots = boundRoots() } catch { return [] }
  return roots.flatMap(({root,binding_id}) => {
    const file = projectConfig(root)
    let before:string|null
    try { before = read(file) } catch { return [] }
    if (before === null) return []
    const line = 'args = '+JSON.stringify([entry,'serve',binding_id])
    const matches = releases(before,entry).filter(({after})=>after.split(/\r?\n/).filter(row=>row === line).length === 1)
    if (matches.length !== 1) return []
    const {start,after,previous} = matches[0]!
    return [{file,before,after,upgrade:{start,length:40,previous}}]
  })
}

export function configure(host:string, file:string, before:string|null, args:string[]):Change|undefined {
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
  let data:unknown
  try { data = JSON.parse(text.replace(/^\uFEFF/,'')) } catch { return }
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

export const signature = (text:string|null) => inputDigest('setup-file',text)
export type SetupReceipt = ReturnType<typeof receipt>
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
  replaceFile(stage(file,data),file)
}

export function commit(changes:Change[]) {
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

export const CODEX_APPROVAL = tr('Codex는 승인한 훅만 실행합니다. Codex에서 /hooks를 열어 SessionStart 훅을 한 번 승인하세요.',
  'Codex runs only hooks you approved. Open /hooks in Codex and approve the SessionStart hook once.')

type SetupOptions={apply?:string,restore?:string,diagnose?:boolean,'dry-run'?:boolean}

function setupWithHomes(host:string, options:SetupOptions, overrides?:HostHomeOverrides) {
  const {apply,restore,diagnose} = options
  requireThat([apply,restore,diagnose,options['dry-run']].filter(v=>v !== undefined).length <= 1)
  const {files,hookFile} = paths(host, overrides)
  const directory = join(home(),'setup')
  const entry = fileURLToPath(new URL('./main.js',import.meta.url))
  const command='moonmem setup '+host
  const preview=command+' --dry-run'
  const qwen=host==='qwen'
  const instructions=hostGuide(host)
  const capabilities={query_inputs:qwen?'required_only':'standard',
    episode_inputs:qwen?['record_ids']:['record_ids','task_id'],guide:files[1],config:files[0]}
  const checks={host,entry,capabilities,memory_home:home(),host_call:'NOT_RUN',roots:'NOT_RUN',
    instruction_loading:'NOT_RUN',tool_discovery:'NOT_RUN',
    ...(hookFile && {session_hook:{file:hookFile,run:'NOT_RUN',...(host === 'codex' && {
      approval:CODEX_APPROVAL})}})}
  const args = [entry,'serve']
  if (host === 'qwen') args.push('--qwen')
  if (restore !== undefined) {
    requireThat(/^[a-f0-9]{64}$/.test(restore))
    const raw = read(join(directory,restore+'.json'))
    requireThat(raw,'CONFLICT',3)
    const entries:ReturnType<typeof receipt>[] = JSON.parse(raw)
    requireThat(inputDigest(host,entries) === restore && entries.length >= files.length,'CONFLICT',3)
    // Only a setup that added the hook has it in the receipt, right after the two managed files.
    const managed = hookFile && entries[files.length]?.file === hookFile ? [...files,hookFile] : files
    const extra = entries.slice(managed.length).map(item=>item.file)
    const allowed = new Set(extra.length && host === 'codex' ? boundRoots().map(({root})=>projectConfig(root)) : [])
    requireThat(extra.every(file=>allowed.has(file)),'CONFLICT',3)
    const changes:Change[] = []
    for (const [i,file] of Array.from([...managed,...extra].entries()).reverse()) {
      const item = entries[i]!
      const prior = changes.find(c=>c.file===file)
      const before = prior ? prior.after : read(file)
      requireThat(file === item.file,'CONFLICT',3)
      if (signature(before) === item.before || (host==='qwen' && i===2 && signature(before)===entries[0]!.before)) continue
      requireThat(before !== null && signature(before) === item.after,'CONFLICT',3)
      const removed = item.previous?.startsWith('release:') ? item.previous.slice('release:'.length)
        : item.previous==='613ae5a' ? previousGuides['613ae5a']
        : item.previous==='f205dc7' ? previousF205dc7
        : item.previous==='0616f38' ? previous0616f38
        : item.previous==='0dfc409' ? previous0dfc409
        : item.previous==='0dfc409-episodes-v1'
          ? (host === 'codex' ? codexBlock(process.execPath,[...args,'--episodes-v1']) : JSON.stringify([...args,'--episodes-v1']))
        : ''
      const after = item.created ? null : before.slice(0,item.start)+removed+before.slice(item.start+item.length)
      requireThat(signature(after) === item.before,'CONFLICT',3)
      changes.push({file,before,after})
    }
    commit(changes)
    return {...checks,status:'restored',next:preview}
  }
  const changes:Change[] = []
  const report = files.map((file,i)=>{
    const before = read(file)
    const change = i===0 ? configure(host,file,before,args) ?? moved(host,file,before,args) : guide(file,before,instructions)
    if (!change) return {file,state:'conflict'}
    changes.push(change)
    return {file,state:change.upgrade!==undefined?'upgrade':before===change.after?'matched':before===null?'create':'insert'}
  })
  if (hookFile && (host === 'claude' || host === 'codex' || host === 'agy' || host === 'qwen')) {
    // Qwen keeps MCP and SessionStart in the same file.
    const before = qwen ? changes.find(c=>c.file===hookFile)?.after ?? read(hookFile) : read(hookFile)
    const after = registerHook(host,before)
    // Hosts rewrite this file for unrelated settings. Without a change it stays out of the receipt, so it cannot block a restore.
    if (after !== undefined && after !== before) changes.push({file:hookFile,before,after})
    report.push({file:hookFile,state:after === undefined?'conflict':after === before?'matched':before === null?'create':'insert'})
    if (after === before && !launcherReady()) report.push({file:join(home(),'hook.mjs'),state:'create'})
  }
  const conflict = report.some(({state})=>state === 'conflict')
  if (host === 'codex') for (const pin of pins(entry)) {
    changes.push(pin)
    report.push({file:pin.file,state:'upgrade'})
  }
  const result = {...checks,files:report,operation:changes.some(c=>c.upgrade)?'upgrade':'install'}
  const configured=report.every(({state})=>state === 'matched')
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
  // The session hook follows the release that was set up last.
  if (hookFile || existsSync(join(home(),'hook.mjs'))) installLauncher(entry)
  return {...result,status:'applied',digest,restore:command+' --restore '+digest,next:command+' --diagnose'}
}

export function setup(host:string, options:SetupOptions) {
  return setupWithHomes(host, options)
}

export type OnboardingIO = {
  ask: (prompt: string) => Promise<string | undefined>
  write: (text: string) => void
}

export type HostDetectionEntry = {
  host: 'codex' | 'claude' | 'agy' | 'qwen'
  detected: boolean
  status: string
  applied: boolean
  restore?: string
}

export type InteractiveSetupOptions = {
  io: OnboardingIO
  cwd?: string
  root?: string
  project?: string
  userHome?: string
  codexHome?: string
  claudeHome?: string
  qwenHome?: string
  agyHome?: string
  startSyncFn?: typeof startSyncType
  scheduleSyncFn?: typeof scheduleSyncType
  bindFn?: typeof bind
  currentBindingFn?: typeof current
  setupHostFn?: (host: string, options: SetupOptions) => ReturnType<typeof setup>
}

export type InteractiveSetupResult = {
  hosts: HostDetectionEntry[]
  binding: {
    project_id: string
    binding_id: string
    root: string
    action: 'reused' | 'created'
  }
  preview: OnboardingScopePreview
  consent: boolean
  scope_created: boolean
  scope_path: string | null
  sync_executed: boolean
  sync?: {
    status: string
    scope_digest: string | null
    stored_sessions: number
    added_events: number
    deferred: number
    held: number
    excluded: number
    unchanged_files: number
    proposed: number
  }
  schedule: {
    status: 'registered' | 'retained' | 'skipped' | 'unavailable' | 'conflict' | 'unsupported_platform'
    reason?: string
  }
}

export function parseYesNo(answer: string | undefined): boolean {
  if (!answer) return false
  const normalized = answer.trim().toLowerCase()
  return normalized === 'y' || normalized === 'yes' || normalized === '예' || normalized === '네'
}

export function detectHosts(overrides?: HostHomeOverrides): Record<'codex' | 'claude' | 'agy' | 'qwen', boolean> {
  const homes = resolveHostHomes(overrides)
  return {
    codex: existsSync(homes.codexHome),
    claude: existsSync(homes.claudeHome) || existsSync(join(homes.userHome, '.claude.json')),
    agy: existsSync(homes.agyHome),
    qwen: existsSync(homes.qwenHome)
  }
}

async function resolveProjectBinding(options: InteractiveSetupOptions): Promise<{ binding: Binding, action: 'reused' | 'created' } | undefined> {
  const bindFn = options.bindFn ?? bind
  const canTryCurrent =
    options.root === undefined &&
    options.project === undefined &&
    (options.currentBindingFn !== undefined || !options.cwd || resolve(options.cwd) === resolve(process.cwd()))

  if (canTryCurrent) {
    const currentFn = options.currentBindingFn ?? current
    try {
      return { binding: currentFn(), action: 'reused' }
    } catch (error) {
      if (!(error instanceof Fault) || error.code !== 'UNBOUND') throw error
    }
  }

  if (options.root !== undefined) {
    return { binding: bindFn(options.root, options.project), action: 'created' }
  }
  if (options.cwd !== undefined) {
    return { binding: bindFn(options.cwd, options.project), action: 'created' }
  }
  try {
    return { binding: bindFn(undefined, options.project), action: 'created' }
  } catch (error) {
    if (error instanceof Fault && (error.code === 'INVALID_CHECKOUT' || error.code === 'INVALID_INPUT')) {
      const folder = process.cwd()
      if (!parseYesNo(await options.io.ask(`Git 루트를 확인할 수 없습니다. 현재 폴더를 프로젝트로 등록할까요? ${folder} [y/N]: `))) return
      return { binding: bindFn(folder, options.project), action: 'created' }
    }
    throw error
  }
}

export async function interactiveSetup(options: InteractiveSetupOptions): Promise<InteractiveSetupResult | { status: 'cancelled', consent: false, hosts: HostDetectionEntry[] }> {
  const { io } = options
  const hostOverrides: HostHomeOverrides | undefined =
    options.userHome || options.codexHome || options.claudeHome || options.qwenHome || options.agyHome
      ? {
          userHome: options.userHome,
          codexHome: options.codexHome,
          claudeHome: options.claudeHome,
          qwenHome: options.qwenHome,
          agyHome: options.agyHome
        }
      : undefined
  const setupHostFn = options.setupHostFn ?? ((host: string, opts: SetupOptions) => setupWithHomes(host, opts, hostOverrides))

  io.write('=== Moonshot Memory 대화형 초기 설정 ===\n')

  // 1. Host detection & optional MCP/guide setup
  const detectedMap = detectHosts(hostOverrides)
  const hosts: HostDetectionEntry[] = []
  io.write('\n[1/4] 호스트 감지 및 설정 상태:\n')
  for (const host of ['codex', 'claude', 'agy', 'qwen'] as const) {
    const diag = setupHostFn(host, { diagnose: true })
    const detected = detectedMap[host]
    hosts.push({ host, detected, status: diag.status, applied: false })
    const detectLabel = detected ? '감지됨' : '미감지'
    io.write(`  - ${host}: ${detectLabel} (${diag.status})\n`)
  }

  const missingDetected = hosts.filter(h => h.detected && h.status === 'missing')
  if (missingDetected.length) {
    const names = missingDetected.map(h => h.host).join(', ')
    const answer = await io.ask(`감지된 미설정 호스트(${names})의 MCP·지침·세션 시작 훅 설정을 지금 적용할까요? [y/N]: `)
    if (parseYesNo(answer)) {
      for (const item of missingDetected) {
        const plan = setupHostFn(item.host, { 'dry-run': true })
        if (plan.status === 'preview' && 'digest' in plan && typeof plan.digest === 'string') {
          const applied = setupHostFn(item.host, { apply: plan.digest })
          if (applied.status === 'applied') {
            item.status = 'applied'
            item.applied = true
            if ('restore' in applied && typeof applied.restore === 'string') {
              item.restore = applied.restore
            }
            io.write(`  적용 완료: ${item.host} (복원: ${item.restore ?? `moonmem setup ${item.host} --restore <digest>`})\n`)
            if (item.host === 'codex') io.write(`  ${CODEX_APPROVAL}\n`)
          }
        }
      }
    } else {
      io.write('  호스트 설정 적용을 건너뛰었습니다.\n')
    }
  }

  const conflictHosts = hosts.filter(h => h.status === 'conflict')
  if (conflictHosts.length) {
    io.write(`  주의: 충돌 상태인 호스트(${conflictHosts.map(h => h.host).join(', ')})는 자동 변경하지 않았습니다. moonmem setup <host> --diagnose로 확인하세요.\n`)
  }

  // 2. Project bind (or reuse existing binding)
  io.write('\n[2/4] 프로젝트 바인딩:\n')
  const resolved = await resolveProjectBinding(options)
  if (!resolved) {
    io.write('폴더 등록과 세션 수집을 취소했습니다.\n')
    return { status: 'cancelled', consent: false, hosts }
  }
  const { binding, action: bindingAction } = resolved
  io.write(`  상태: ${bindingAction === 'reused' ? '기존 바인딩 재사용' : '새 바인딩 생성'}\n`)
  io.write(`  루트: ${binding.root}\n`)
  io.write(`  project_id: ${binding.project_id}\n`)
  io.write(`  binding_id: ${binding.binding_id}\n`)

  // 3. Read-only scope discovery & preview
  io.write('\n[3/4] 수집 가능 범위 탐색:\n')
  const preview = discoverOnboardingScope(binding, hostOverrides)
  io.write(formatOnboardingScopePreview(preview))

  if (!preview.entries.length) {
    io.write('수집 가능한 호스트 세션 경로가 없어 범위 파일 생성과 초기 동기화를 건너뛰었습니다.\n')
    return {
      hosts,
      binding: {
        project_id: binding.project_id,
        binding_id: binding.binding_id,
        root: binding.root,
        action: bindingAction
      },
      preview,
      consent: false,
      scope_created: false,
      scope_path: null,
      sync_executed: false,
      schedule: { status: 'skipped', reason: 'NO_COLLECTABLE_SOURCES' }
    }
  }

  // 4. Explicit consent -> atomic scope file creation -> initial one-time startSync -> optional schedule
  const previous = loadSyncState(binding)
  const resume = previous?.status === 'paused'
  const scheduled = !!previous?.schedule
  const scopeChanged = scheduled && (!isDeepStrictEqual(previous.entries, preview.entries) ||
    previous.manifest_path !== preview.scope_path)
  if (scopeChanged) io.write('기존 예약 범위가 다릅니다. 예약을 먼저 해제한 후 범위를 변경하세요.\n')
  const question = resume
    ? scheduled
      ? '수집 일시중지를 해제하고 기존 자정 예약을 재개한 뒤 지금 동기화할까요? [y/N]: '
      : '수집 일시중지를 해제하고 위 범위로 동기화할까요? [y/N]: '
    : scheduled
      ? '기존 자정 예약을 유지하고 지금 동기화할까요? [y/N]: '
      : '위 범위로 수집 범위 파일을 생성하고 최초 1회 동기화를 실행할까요? [y/N]: '
  const consent = !scopeChanged && parseYesNo(await io.ask(question))
  if (!consent) {
    io.write('기존 설정을 유지하고 동기화를 건너뛰었습니다.\n')
    return {
      hosts,
      binding: {
        project_id: binding.project_id,
        binding_id: binding.binding_id,
        root: binding.root,
        action: bindingAction
      },
      preview,
      consent: false,
      scope_created: false,
      scope_path: null,
      sync_executed: false,
      schedule: { status: scheduled ? 'retained' : 'skipped', reason: scopeChanged ? 'SCOPE_CHANGED' : 'DECLINED' }
    }
  }

  requireThat(isDeepStrictEqual(previous, loadSyncState(binding)), 'SYNC_STATE_CHANGED', 3)
  const scopePath = scheduled ? preview.scope_path : writeScopeManifest(binding, preview.entries)
  io.write('\n[4/4] 수집 범위 확인 및 동기화 실행\n')
  io.write(`  범위 파일: ${scopePath}\n`)

  const startSyncFn = options.startSyncFn ?? (await import('../adapters/sessions/sync.js')).startSync
  const syncPlan = await startSyncFn(binding, scopePath)
  requireThat(syncPlan.status === 'preview' && 'digest' in syncPlan, 'CONFLICT', 3)
  requireThat(syncPlan.schedule === scheduled && isDeepStrictEqual(previous, loadSyncState(binding)), 'SYNC_STATE_CHANGED', 3)
  const syncApplied = await startSyncFn(binding, scopePath, syncPlan.digest)
  requireThat(syncApplied.status === 'enabled' && 'run' in syncApplied, 'CONFLICT', 3)
  const run = syncApplied.run
  const syncSummary = {
    status: run.status,
    scope_digest: run.scope_digest,
    stored_sessions: run.stored_sessions,
    added_events: run.added_events,
    deferred: run.deferred,
    held: run.held,
    excluded: run.excluded,
    unchanged_files: run.unchanged_files,
    proposed: run.boundaries.proposal_ids.length
  }

  io.write(
    `  ${previous ? '동기화 결과' : '최초 동기화 완료'}: 상태=${syncSummary.status}, 저장 세션 ${syncSummary.stored_sessions}건, ` +
    `신규 사건 ${syncSummary.added_events}건, 제외 ${syncSummary.excluded}건, 보류 ${syncSummary.held}건, 미완료 ${syncSummary.deferred}건, ` +
    `신규 검토 제안 ${syncSummary.proposed}건\n`
  )

  let schedule: InteractiveSetupResult['schedule']
  if (scheduled) {
    schedule = { status: 'retained' }
    io.write(resume ? '  기존 예약 수집을 재개했습니다.\n' : '  기존 예약 설정을 유지했습니다.\n')
  } else if (process.platform === 'win32' || options.scheduleSyncFn) {
    const schedAnswer = await io.ask('매일 자정(00:00) 자동 동기화 예약을 등록할까요? [y/N]: ')
    if (parseYesNo(schedAnswer)) {
      const scheduleSyncFn = options.scheduleSyncFn ?? (await import('../adapters/sessions/schedule.js')).scheduleSync
      try {
        const schedPlan = scheduleSyncFn(binding, 'schedule')
        if (schedPlan.status === 'preview' && 'digest' in schedPlan && typeof schedPlan.digest === 'string') {
          const appliedSched = scheduleSyncFn(binding, 'schedule', schedPlan.digest)
          schedule = { status: appliedSched.status === 'registered' ? 'registered' : 'unavailable' }
          io.write('  매일 자정(00:00) 자동 동기화 예약이 등록되었습니다.\n')
        } else {
          schedule = { status: 'unavailable', reason: 'PREVIEW_FAILED' }
        }
      } catch (error) {
        const code = error instanceof Fault ? error.code : 'SCHEDULER_UNAVAILABLE'
        schedule = { status: code === 'CONFLICT' ? 'conflict' : 'unavailable', reason: code }
        io.write(`  예약 등록을 건너뛰었습니다 (${code}). 수동으로 moonmem session sync schedule --dry-run을 확인하세요.\n`)
      }
    } else {
      schedule = { status: 'skipped', reason: 'DECLINED' }
      io.write('  자동 예약을 건너뛰었습니다. 필요할 때 moonmem session sync run으로 수동 실행할 수 있습니다.\n')
    }
  } else {
    schedule = { status: 'unsupported_platform' }
    io.write('  참고: 자동 자정 예약은 현재 Windows 작업 스케줄러만 지원합니다. 수동 실행: moonmem session sync run\n')
  }

  io.write('\n=== 설정 요약 ===\n')
  io.write(`  프로젝트: ${binding.project_id} (${binding.root})\n`)
  io.write(`  범위 파일: ${scopePath}\n`)
  io.write(`  이번 동기화: 세션 ${syncSummary.stored_sessions}건 / 사건 ${syncSummary.added_events}건 / 신규 검토 제안 ${syncSummary.proposed}건\n`)
  io.write(`  예약 상태: ${schedule.status}\n`)
  io.write('  다음 명령: moonmem status --summary | moonmem review | moonmem session sync status\n')

  return {
    hosts,
    binding: {
      project_id: binding.project_id,
      binding_id: binding.binding_id,
      root: binding.root,
      action: bindingAction
    },
    preview,
    consent: true,
    scope_created: !scheduled,
    scope_path: scopePath,
    sync_executed: true,
    sync: syncSummary,
    schedule
  }
}
