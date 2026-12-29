import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { relative, resolve, sep, basename, extname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createRequire } from 'node:module'
import type { discoverImports as Discover } from './watch-imports.js'
import { context, inputDigest, requestId, type Context, base, hash, requireThat, Fault, type Check, type RelayCheck } from './records.js'
import { inside, type Binding } from '../store/bindings.js'
import { withProject } from '../store/project.js'

// The JavaScript parser is large. Load it only for a check that follows imports.
const discoverImports: typeof Discover = (...args) =>
  (createRequire(import.meta.url)('./watch-imports.js') as typeof import('./watch-imports.js')).discoverImports(...args)

function read(root: string, path: string) {
  try {
    const file = resolve(root, path)
    if (!inside(root, file) || !inside(root, realpathSync.native(file))) return 'unknown'
    if (!statSync(file).isFile()) return 'unknown'
    return hash(readFileSync(file))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown'
  }
}

function revision(root: string, path: string) {
  try {
    const s = statSync(resolve(root, path), {bigint:true})
    return [s.dev, s.ino, s.ctimeNs, s.mtimeNs].join('/')
  } catch {
    return undefined
  }
}

export function compare(check: Check | RelayCheck, root: string, environment?: string, observations?: Map<string, string>) {
  return compareEvidence(check, root, environment, observations)
}

// Share only file observations for one projectStatus call, never the verdict for a check.
export function statusComparator(root: string, environment?: string) {
  const observations = new Map<string, string>()
  return (check: Check | RelayCheck) => compareEvidence(check, root, environment, observations)
}

function compareEvidence(check: Check | RelayCheck, root: string, environment?: string,
  observations?: Map<string, string>) {
  if (check.source === 'relay') return {comparison:'unknown',reason:'감시 해시 미제공',
    run_id:check.run_id,attempt_id:check.attempt_id,slice_id:check.slice_id,phase:check.phase}
  let unknown = !check.watched.length
  if (check.environment_digest) {
    if (!environment) unknown = true
    else if (environment !== check.environment_digest) return {comparison:'changed', reason:'환경 변경'}
  }
  for (const w of check.watched) {
    let now = observations?.get(w.path)
    if (now === undefined) {
      now = read(root, w.path)
      observations?.set(w.path, now)
    }
    if (now === 'unknown') unknown = true
    else if (now !== w.sha256) return {comparison:'changed', reason:'감시 파일 변경 또는 삭제'}
  }
  return unknown ? {comparison:'unknown', reason:'비교 범위 또는 읽기 결과 불충분'}
    : {comparison:'matched', reason:'기록한 비교 범위 일치'}
}

export function check(binding: Binding, task: string, paths: string[], command: string[],
  environment?: string, label = basename(command[0] ?? ''), origin:Context = {}, watchImports = false,
  pythonExecutable?:string) {
  requireThat(command[0] && label && [...label].length <= 1593 && task && [...task].length <= 128)
  requireThat(!environment || /^[a-f0-9]{64}$/.test(environment))
  requireThat(context.safeParse(origin).success)
  requireThat(!watchImports || (paths.length && paths.every(p=>p.length > 0)))
  requireThat(pythonExecutable === undefined || (watchImports && paths.some(p=>extname(p)==='.py')))
  const root = binding.root
  const id = origin.event ? requestId(binding.project_id,'check',inputDigest('event',origin.event)) : undefined
  const command_digest = id ? inputDigest('check',{task,paths,command,environment,label,origin,cwd:process.cwd(),
    ...(watchImports ? {watch_imports:true} : {}),
    ...(pythonExecutable !== undefined ? {python_executable:pythonExecutable} : {})}) : undefined
  function result(record:Check, discovery?:ReturnType<typeof discoverImports>) {
    return {evidence_id:record.id,observed:record.observed,exit_code:record.exit_code,
      ...compare(record,root,environment),
      ...(discovery?.issues.python_required && {reason:'Python 의존성 분석에 --python-executable 절대경로 필요'}),
      ...(discovery?.issues.python_error && {reason:'Python 분석기 실행 실패'}),
      ...(discovery?.issues.python_limit && {reason:'Python 분석 한도 초과'}),
      ...(watchImports ? {watch_imports:{
        replayed:!discovery, stored:record.watched.map(w=>w.path),
        ...(discovery && {explicit:discovery.explicit, added:discovery.added,
          issues:discovery.issues, outside:discovery.outside})
      }} : {})}
  }
  if (id) {
    const prior = withProject(binding,p=>{
      const old = p.lookup(id)?.record
      if (old) {
        requireThat(old.kind==='evidence' && old.source==='check' && old.command_digest===command_digest,'CONFLICT',3)
        return result(old)
      }
      p.requireFreshEvent(origin)
    })
    if (prior) return prior
  }
  // Use the exact bytes that produced the AST. Never resolve a retry against a new graph.
  const discovery = watchImports ? discoverImports(root,paths,pythonExecutable) : undefined
  const before = discovery?.snapshots ?? paths.map(p => {
    const file = resolve(p)
    requireThat(inside(root, file))
    const path = relative(root, file).split(sep).join('/')
    requireThat([...path].length <= 1600)
    const sha256 = read(root, path)
    return {path, sha256, stamp:sha256.length === 64 ? revision(root,path) : undefined}
  })
  // Never hold the project write lock while the child runs.
  const run = spawnSync(command[0]!, command.slice(1), {shell:false, stdio:'ignore'})
  requireThat(!run.error && run.status !== null, 'EXEC_FAILED', 4)
  const exit_code = run.status
  const observed = exit_code === 0 ? 'passed' : 'failed'
  let stable:boolean
  if (discovery) {
    let after
    try { after = discoverImports(root,paths,pythonExecutable) }
    catch (error) {
      // The interpreter could disappear during the check. Preserve the command's exit code.
      if (pythonExecutable === undefined || !(error instanceof Fault) || error.code !== 'INVALID_INPUT') throw error
      after = {...discovery,complete:false,issues:{...discovery.issues,python_error:1}}
    }
    const unchanged = isDeepStrictEqual(discovery,after)
    stable = discovery.complete && unchanged
    if (!unchanged) {
      for (const key of Object.keys(after.issues) as (keyof typeof after.issues)[]) {
        discovery.issues[key] = Math.max(discovery.issues[key] ?? 0,after.issues[key]!)
      }
      discovery.issues.unstable ??= 1
    }
  } else {
    stable = before.every(w => w.stamp && read(root, w.path) === w.sha256 &&
      revision(root, w.path) === w.stamp)
  }
  const record: Check = {
    ...base(binding.project_id, task, label + ' ' + observed,id), ...origin, command_digest, kind:'evidence', source:'check',
    label, observed, exit_code, watched: stable ? before.map(({path,sha256}) => ({path,sha256})) : [], refs: [],
    observed_at: new Date().toISOString(), environment_digest: environment
  }
  return withProject(binding, p => {
    p.save(record)
    return result(record,discovery)
  })
}
