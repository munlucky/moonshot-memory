import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { requireThat } from '../../domain/records.js'
import { home, inside, type Binding } from '../../store/bindings.js'
import { replaceFile, stage } from '../../store/files.js'
import { discoverEntries, scopeSchema, type ScopeEntry } from './discover.js'

function storeRoot() {
  const root = home()
  try { return realpathSync.native(root) } catch { return resolve(root) }
}

export type HostHomeOverrides = {
  userHome?: string
  codexHome?: string
  claudeHome?: string
  qwenHome?: string
  agyHome?: string
}

export type ResolvedHostHomes = {
  userHome: string
  codexHome: string
  claudeHome: string
  qwenHome: string
  agyHome: string
}

export type ExcludedScopeTarget = {
  target: string
  code: string
  reason: string
  count?: number
  detected?: boolean
}

export type CollectableHostPreview = {
  host: 'codex' | 'claude' | 'qwen'
  sources: ScopeEntry[]
  estimated_sessions: number
  estimated_bytes: number
  excluded_files: number
}

export type OnboardingScopePreview = {
  project_id: string
  binding_id: string
  project_root: string
  storage_dir: string
  scope_path: string
  collectable_hosts: CollectableHostPreview[]
  entries: ScopeEntry[]
  estimated_sessions: number
  estimated_bytes: number
  excluded: ExcludedScopeTarget[]
  external_transmission: false
  no_external_transmission_notice: string
}

export const NO_EXTERNAL_TRANSMISSION_NOTICE =
  'Moonmem은 수집과 파생을 로컬에서 처리하고 외부 모델에 전송하지 않습니다. MCP 조회 결과는 연결한 호스트에 전달되며 호스트 설정에 따라 외부 모델로 전송될 수 있습니다.'

export function resolveHostHomes(overrides?: HostHomeOverrides): ResolvedHostHomes {
  const userHome = resolve(overrides?.userHome ?? homedir())
  const codexHome = resolve(
    overrides?.codexHome ??
      (overrides?.userHome ? join(userHome, '.codex') : (process.env.CODEX_HOME || join(userHome, '.codex')))
  )
  const claudeHome = resolve(overrides?.claudeHome ?? join(userHome, '.claude'))
  const qwenHome = resolve(overrides?.qwenHome ?? join(userHome, '.qwen'))
  const agyHome = resolve(overrides?.agyHome ?? join(userHome, '.gemini'))
  return { userHome, codexHome, claudeHome, qwenHome, agyHome }
}

export function scopeManifestPath(binding: Pick<Binding, 'project_id' | 'binding_id'>): string {
  return join(home(), 'projects', binding.project_id, 'collection', `scope-${binding.binding_id}.json`)
}

function candidateReasonLabel(code: string): string {
  switch (code) {
    case 'UNSAFE_SOURCE': return '심볼릭 링크·하드링크·데이터 홈 내부 경로 등 안전하지 않은 파일 제외'
    case 'UNSUPPORTED_FORMAT': return '지원하지 않는 파일 형식 제외'
    case 'EMPTY_SOURCE': return '빈 파일 제외'
    case 'SOURCE_TOO_LARGE': return '단일 파일 크기 한도(1 GiB) 초과 파일 제외'
    case 'SOURCE_READ_FAILED': return '읽기 권한 부족 또는 접근 불가 파일 제외'
    default: return `수집 제외 (${code})`
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

// Read-only discovery of collectable session roots across Codex, Claude Code, and Qwen Code.
// Never auto-includes AGY (preserves its per-conversation approval boundary) and never writes files.
export function onboardingRoots(overrides?: HostHomeOverrides) {
  const homes = resolveHostHomes(overrides)
  const store = storeRoot()

  const probes: Array<{ host: 'codex' | 'claude' | 'qwen', source: 'codex' | 'codex_archive' | 'claude' | 'qwen', dir: string }> = [
    { host: 'codex', source: 'codex', dir: join(homes.codexHome, 'sessions') },
    { host: 'codex', source: 'codex_archive', dir: join(homes.codexHome, 'archived_sessions') },
    { host: 'claude', source: 'claude', dir: join(homes.claudeHome, 'projects') },
    { host: 'qwen', source: 'qwen', dir: join(homes.qwenHome, 'projects') },
    { host: 'qwen', source: 'qwen', dir: join(homes.qwenHome, 'sessions') }
  ]

  const entries: ScopeEntry[] = []
  const acceptedRoots: string[] = []
  const excluded: ExcludedScopeTarget[] = []
  const hostEntries: Record<'codex' | 'claude' | 'qwen', ScopeEntry[]> = {
    codex: [],
    claude: [],
    qwen: []
  }

  for (const probe of probes) {
    const stat = lstatSync(probe.dir, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      excluded.push({
        target: `${probe.host} (${probe.source})`,
        code: 'UNSAFE_SOURCE',
        reason: '심볼릭 링크이거나 일반 디렉터리가 아니므로 자동 수집에서 제외됩니다.'
      })
      continue
    }
    let real: string
    try {
      real = realpathSync.native(probe.dir)
    } catch {
      excluded.push({
        target: `${probe.host} (${probe.source})`,
        code: 'SOURCE_READ_FAILED',
        reason: '경로 실체를 확인할 수 없어 자동 수집에서 제외됩니다.'
      })
      continue
    }
    if (!relative(store, real) || inside(store, real)) {
      excluded.push({
        target: `${probe.host} (${probe.source})`,
        code: 'UNSAFE_SOURCE',
        reason: 'Moonshot Memory 데이터 홈 내부 경로는 자동 수집에서 제외됩니다.'
      })
      continue
    }
    const overlaps = acceptedRoots.some(
      prev => !relative(prev, real) || inside(prev, real) || inside(real, prev)
    )
    if (overlaps) {
      excluded.push({
        target: `${probe.host} (${probe.source})`,
        code: 'OVERLAPPING_SCOPE',
        reason: '다른 수집 경로와 중첩되어 자동 수집에서 제외됩니다.'
      })
      continue
    }
    const entry: ScopeEntry = { source: probe.source, root: real }
    acceptedRoots.push(real)
    entries.push(entry)
    hostEntries[probe.host].push(entry)
  }

  // Always exclude AGY to preserve its per-conversation explicit approval boundary.
  const agyDetected =
    existsSync(homes.agyHome) ||
    existsSync(join(homes.agyHome, 'antigravity-cli')) ||
    existsSync(join(homes.agyHome, 'antigravity'))
  excluded.push({
    target: 'agy',
    code: 'AGY_PER_CONVERSATION_APPROVAL',
    detected: agyDetected,
    reason: 'AGY(Antigravity)는 대화별 명시 승인 경계를 유지하기 위해 자동 수집 범위에서 제외됩니다.'
  })

  for (const host of ['codex', 'claude', 'qwen'] as const) {
    if (!hostEntries[host].length) {
      excluded.push({
        target: host,
        code: 'NOT_FOUND',
        reason: '수집 가능한 세션 경로가 발견되지 않았습니다.'
      })
    }
  }

  return {entries, excluded, hostEntries}
}

export function discoverOnboardingScope(
  binding: Binding,
  overrides?: HostHomeOverrides
): OnboardingScopePreview {
  const {entries, excluded, hostEntries} = onboardingRoots(overrides)
  const storage_dir = join(home(), 'projects', binding.project_id)
  const scope_path = scopeManifestPath(binding)
  const candidates = entries.length && existsSync(home()) ? discoverEntries(entries) : []
  const perHostStats: Record<'codex' | 'claude' | 'qwen', { sessions: number, bytes: number, excluded: number }> = {
    codex: { sessions: 0, bytes: 0, excluded: 0 },
    claude: { sessions: 0, bytes: 0, excluded: 0 },
    qwen: { sessions: 0, bytes: 0, excluded: 0 }
  }
  const skippedByReason = new Map<string, { host: string, code: string, count: number }>()

  for (const c of candidates) {
    if (c.host === 'agy') continue
    const bucket = perHostStats[c.host]
    if (c.reason) {
      bucket.excluded++
      const key = `${c.host}:${c.reason}`
      const existing = skippedByReason.get(key)
      if (existing) existing.count++
      else skippedByReason.set(key, { host: c.host, code: c.reason, count: 1 })
    } else {
      bucket.sessions++
      bucket.bytes += c.bytes
    }
  }

  for (const item of skippedByReason.values()) {
    excluded.push({
      target: `${item.host} (${item.code})`,
      code: item.code,
      count: item.count,
      reason: `${candidateReasonLabel(item.code)} (${item.count}건)`
    })
  }

  const collectable_hosts: CollectableHostPreview[] = (['codex', 'claude', 'qwen'] as const)
    .filter(host => hostEntries[host].length > 0)
    .map(host => ({
      host,
      sources: hostEntries[host],
      estimated_sessions: perHostStats[host].sessions,
      estimated_bytes: perHostStats[host].bytes,
      excluded_files: perHostStats[host].excluded
    }))

  const estimated_sessions = collectable_hosts.reduce((sum, h) => sum + h.estimated_sessions, 0)
  const estimated_bytes = collectable_hosts.reduce((sum, h) => sum + h.estimated_bytes, 0)

  return {
    project_id: binding.project_id,
    binding_id: binding.binding_id,
    project_root: binding.root,
    storage_dir,
    scope_path,
    collectable_hosts,
    entries,
    estimated_sessions,
    estimated_bytes,
    excluded,
    external_transmission: false,
    no_external_transmission_notice: NO_EXTERNAL_TRANSMISSION_NOTICE
  }
}

export function formatOnboardingScopePreview(preview: OnboardingScopePreview): string {
  const lines: string[] = [
    '',
    '=== 수집 범위 미리보기 (읽기 전용 탐색) ===',
    `대상 프로젝트: ${preview.project_root}`,
    `  project_id: ${preview.project_id}`,
    `  binding_id: ${preview.binding_id}`,
    ''
  ]

  if (preview.collectable_hosts.length) {
    lines.push('수집할 호스트:')
    for (const h of preview.collectable_hosts) {
      const roots = h.sources.map(s => `${s.source}=${s.root}`).join(', ')
      lines.push(`  - ${h.host}: 탐색 파일 ${h.estimated_sessions}개 (${formatBytes(h.estimated_bytes)})`)
      lines.push(`    경로: ${roots}`)
    }
  } else {
    lines.push('수집할 호스트: 없음 (탐색된 Codex/Claude Code/Qwen 세션 경로가 없습니다.)')
  }

  lines.push(
    `프로젝트 필터링 전 총 파일 ${preview.estimated_sessions}개 / 용량 ${formatBytes(preview.estimated_bytes)} (동기화 시 현재 프로젝트 루트와 일치하는 세션만 저장됩니다.)`,
    '',
    '수집 제외 대상 및 사유:'
  )
  for (const item of preview.excluded) {
    lines.push(`  - ${item.target} [${item.code}]: ${item.reason}`)
  }

  lines.push(
    '',
    `저장 위치: ${preview.storage_dir}`,
    `범위 파일: ${preview.scope_path}`,
    '  (사용자 Git 저장소 루트에는 어떤 파일도 생성하지 않습니다.)',
    `처리 범위: ${preview.no_external_transmission_notice}`,
    ''
  )

  return lines.join('\n')
}

// Atomically writes <MOONSHOT_MEMORY_HOME>/projects/<project_id>/collection/scope-<binding_id>.json.
// Never allows AGY entries to be auto-written and never writes under binding.root.
export function writeScopeManifest(binding: Binding, entries: ScopeEntry[]): string {
  const parsed = scopeSchema.safeParse(entries)
  requireThat(parsed.success, 'INVALID_INPUT')
  requireThat(
    parsed.data.every(e => e.source !== 'agy_cli' && e.source !== 'agy_app'),
    'UNSUPPORTED_SOURCE'
  )
  const target = scopeManifestPath(binding)
  const dir = dirname(target)
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { recursive: true, mode: 0o700 })
  requireThat(lstatSync(dir).isDirectory(), 'INVALID_STORE', 4)
  const stat = lstatSync(target, { throwIfNoEntry: false })
  requireThat(!stat || (stat.isFile() && stat.nlink === 1), 'UNSAFE_SOURCE')
  const payload = JSON.stringify(parsed.data, null, 2) + '\n'
  replaceFile(stage(target, payload), target)
  return realpathSync.native(target)
}
