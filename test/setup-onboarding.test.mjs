import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, symlinkSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { bind } from '../dist/store/bindings.js'
import { withProject, withReadOnlyProject } from '../dist/store/project.js'
import { rebuildSessions } from '../dist/store/session-index.js'
import { readManifest } from '../dist/adapters/sessions/discover.js'
import {
  discoverOnboardingScope, formatOnboardingScopePreview, scopeManifestPath, writeScopeManifest
} from '../dist/adapters/sessions/onboarding-scope.js'
import { scheduleSync } from '../dist/adapters/sessions/schedule.js'
import { loadRejected } from '../dist/store/rejected.js'
import { pauseSync, runSync, syncStatus } from '../dist/adapters/sessions/sync.js'
import { interactiveSetup } from '../dist/cli/setup.js'

const entry = resolve('dist/cli/main.js')

function listTree(dir) {
  const out = []
  function walk(cur, prefix = '') {
    for (const name of readdirSync(cur).sort()) {
      const full = join(cur, name)
      const rel = prefix ? `${prefix}/${name}` : name
      out.push(rel)
      try {
        const sub = readdirSync(full)
        if (sub) walk(full, rel)
      } catch {
        // file
      }
    }
  }
  walk(dir)
  return out
}

function writeThreeHostSessions(userHome, projectRoot) {
  const codexDir = join(userHome, '.codex', 'sessions')
  const codexArchiveDir = join(userHome, '.codex', 'archived_sessions')
  const claudeDir = join(userHome, '.claude', 'projects', 'demo')
  const qwenDir = join(userHome, '.qwen', 'projects', 'demo', 'chats')
  const agyConvId = randomUUID()
  const agyDir = join(userHome, '.gemini', 'antigravity-cli', 'brain', agyConvId, '.system_generated', 'logs')

  for (const d of [codexDir, codexArchiveDir, claudeDir, qwenDir, agyDir]) {
    mkdirSync(d, { recursive: true })
  }

  const item = (type, id, text) => ({
    type: 'event_msg',
    payload: { type: 'item_completed', item: { type, id, content: [{ type: type === 'UserMessage' ? 'text' : 'Text', text }] } }
  })

  const codexRows = [
    { type: 'session_meta', payload: { id: 'codex-onboard-1', cwd: projectRoot, runtime_workspace_roots: [projectRoot] } },
    item('UserMessage', 'u1', '온보딩 Codex 세션 테스트'),
    item('AgentMessage', 'a1', 'Codex 응답 확인'),
    { type: 'event_msg', payload: { type: 'task_complete' } }
  ]
  const codexPath = join(codexDir, 'session-1.jsonl')
  writeFileSync(
    codexPath,
    codexRows.map(r => JSON.stringify({ timestamp: '2026-12-15T01:00:00.000Z', ...r }) + '\n').join('')
  )

  // Unsupported format & empty file under codex archive to verify exclusion reporting
  writeFileSync(join(codexArchiveDir, 'readme.txt'), 'not a session\n')
  writeFileSync(join(codexArchiveDir, 'empty.jsonl'), '')

  const claudeRows = ['user', 'assistant'].map(type => ({
    timestamp: '2026-12-15T02:00:00.000Z',
    type,
    sessionId: 'claude-onboard-1',
    uuid: `cl-${type}`,
    cwd: projectRoot,
    message: { role: type, content: `Claude ${type} message`, stop_reason: 'end_turn' }
  }))
  const claudePath = join(claudeDir, 'session-1.jsonl')
  writeFileSync(claudePath, claudeRows.map(r => JSON.stringify(r) + '\n').join(''))

  const qwenRows = ['user', 'assistant'].map(type => ({
    timestamp: '2026-12-15T03:00:00.000Z',
    type,
    sessionId: 'qwen-onboard-1',
    uuid: `qw-${type}`,
    cwd: projectRoot,
    ...(type === 'user' ? { provenance: 'real_user' } : {}),
    message: { role: type === 'user' ? 'user' : 'model', parts: [{ text: `Qwen ${type} message` }] }
  }))
  const qwenPath = join(qwenDir, 'session-1.jsonl')
  writeFileSync(qwenPath, qwenRows.map(r => JSON.stringify(r) + '\n').join(''))

  // AGY transcript present on disk — MUST NEVER be auto-included in generated scope
  const agyPath = join(agyDir, 'transcript.jsonl')
  writeFileSync(agyPath, JSON.stringify({ step: 1, content: 'agy private conversation' }) + '\n')

  return { codexPath, claudePath, qwenPath, agyPath }
}

function createMockIO(answers) {
  const queue = [...answers]
  const prompts = []
  const output = []
  return {
    prompts,
    output,
    text: () => output.join(''),
    io: {
      write: text => { output.push(text) },
      ask: async prompt => {
        prompts.push(prompt)
        output.push(prompt)
        return queue.length ? queue.shift() : undefined
      }
    }
  }
}

function setupFixture(t, initGit = false) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(),'p1-onboard-')))
  const prevHome = process.env.MOONSHOT_MEMORY_HOME
  const memHome = join(temp, 'memory-home')
  const userHome = join(temp, 'user-home')
  const repoDir = join(temp, 'project-repo')
  mkdirSync(userHome, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  if (initGit) {
    const gitInit = spawnSync('git', ['init', '-q'], { cwd: repoDir, encoding: 'utf8' })
    assert.equal(gitInit.status, 0, gitInit.stderr + gitInit.stdout)
  }
  writeFileSync(join(repoDir, 'README.txt'), 'user workspace file\n')

  process.env.MOONSHOT_MEMORY_HOME = memHome
  t.after(() => {
    if (prevHome === undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME = prevHome
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  return { temp, memHome, userHome, repoDir }
}

test('P1-1: read-only scope discovery previews hosts, counts, exclusions (always excluding AGY), storage and no external transmission', t => {
  const { memHome, userHome, repoDir } = setupFixture(t)
  const binding = bind(repoDir)
  const beforeRepo = listTree(repoDir)
  writeThreeHostSessions(userHome, binding.root)

  const preview = discoverOnboardingScope(binding, { userHome })

  assert.equal(preview.project_id, binding.project_id)
  assert.equal(preview.binding_id, binding.binding_id)
  assert.equal(preview.project_root, binding.root)
  assert.equal(preview.storage_dir, join(memHome, 'projects', binding.project_id))
  assert.equal(
    preview.scope_path,
    join(memHome, 'projects', binding.project_id, 'collection', `scope-${binding.binding_id}.json`)
  )
  assert.equal(preview.external_transmission, false)
  assert.match(preview.no_external_transmission_notice, /외부.*전송/)

  assert.deepEqual(preview.collectable_hosts.map(h => h.host), ['codex', 'claude', 'qwen'])
  assert.equal(preview.estimated_sessions, 3)
  assert.ok(preview.estimated_bytes > 0)

  // AGY must NEVER appear in entries or collectable_hosts
  assert.ok(preview.entries.every(e => e.source !== 'agy_cli' && e.source !== 'agy_app'))
  const agyExcluded = preview.excluded.find(e => e.target === 'agy')
  assert.ok(agyExcluded)
  assert.equal(agyExcluded.code, 'AGY_PER_CONVERSATION_APPROVAL')
  assert.equal(agyExcluded.detected, true)
  assert.match(agyExcluded.reason, /대화별 명시 승인/)

  // Non-jsonl and empty files are reported as excluded reasons
  assert.ok(preview.excluded.some(e => e.code === 'UNSUPPORTED_FORMAT'))
  assert.ok(preview.excluded.some(e => e.code === 'EMPTY_SOURCE'))

  // Discovery is strictly read-only: scope file not created, binding.root untouched
  assert.equal(existsSync(preview.scope_path), false)
  assert.deepEqual(listTree(repoDir), beforeRepo)

  // Human-readable preview contains all required sections
  const formatted = formatOnboardingScopePreview(preview)
  assert.match(formatted, /수집할 호스트/)
  assert.match(formatted, /대상 프로젝트/)
  assert.match(formatted, /프로젝트 필터링 전 총 파일 3개/)
  assert.match(formatted, /수집 제외 대상 및 사유/)
  assert.match(formatted, /AGY/)
  assert.match(formatted, /저장 위치/)
  assert.match(formatted, /MCP 조회 결과.*호스트/)

  // Direct guard: writeScopeManifest rejects AGY entries
  assert.throws(
    () => writeScopeManifest(binding, [{ source: 'agy_cli', root: join(userHome, '.gemini', 'antigravity-cli') }]),
    err => err && err.code === 'UNSUPPORTED_SOURCE'
  )
})

test('P1-1 & P1-2: interactiveSetup full flow creates collection/scope-<binding_id>.json, runs startSync once, excludes AGY, and keeps binding.root untouched', async t => {
  const { memHome, userHome, repoDir } = setupFixture(t)
  const beforeRepo = listTree(repoDir)
  writeThreeHostSessions(userHome, repoDir)

  const scheduleCalls = []
  const fakeScheduleSync = (binding, op, apply) => {
    scheduleCalls.push({ op, apply })
    if (apply === undefined) {
      return {
        status: 'preview',
        operation: op,
        name: `Moonmem-${binding.binding_id}`,
        program: process.execPath,
        args: 'mock',
        cwd: binding.root,
        time: '00:00',
        digest: 'a'.repeat(64),
        execution: 'NOT_RUN',
        scope_digest: 'b'.repeat(64),
        catch_up: true,
        wake: false,
        account: 'current_interactive_user'
      }
    }
    assert.equal(apply, 'a'.repeat(64))
    return { status: 'registered', execution: 'NOT_RUN' }
  }

  // Answers: 1) skip host MCP config -> 'n', 2) consent to scope + startSync -> 'y', 3) register schedule -> 'y'
  const mock = createMockIO(['n', 'y', 'y'])
  const result = await interactiveSetup({
    io: mock.io,
    cwd: repoDir,
    userHome,
    scheduleSyncFn: fakeScheduleSync
  })

  assert.equal(result.binding.action, 'created')
  assert.equal(result.binding.root, repoDir)
  assert.equal(result.consent, true)
  assert.equal(result.scope_created, true)
  assert.equal(result.sync_executed, true)

  const expectedScopePath = join(
    memHome, 'projects', result.binding.project_id, 'collection', `scope-${result.binding.binding_id}.json`
  )
  assert.equal(result.scope_path, realpathSync.native(expectedScopePath))
  assert.equal(existsSync(expectedScopePath), true)

  // Scope file conforms to readManifest/scopeSchema and never contains AGY
  const manifest = readManifest(expectedScopePath)
  assert.ok(manifest.entries.length >= 3)
  assert.ok(manifest.entries.every(e => e.source !== 'agy_cli' && e.source !== 'agy_app'))
  assert.ok(manifest.entries.some(e => e.source === 'codex'))
  assert.ok(manifest.entries.some(e => e.source === 'claude'))
  assert.ok(manifest.entries.some(e => e.source === 'qwen'))

  // Initial one-time startSync actually imported all 3 host sessions
  assert.ok(result.sync)
  assert.equal(result.sync.status, 'synced')
  assert.equal(result.sync.stored_sessions, 3)
  assert.equal(result.sync.added_events, 6)

  // Sync status is active and bound to the generated scope manifest
  const binding = {
    project_id: result.binding.project_id,
    binding_id: result.binding.binding_id,
    root: result.binding.root
  }
  const status = syncStatus(binding)
  assert.equal(status.state, 'active')
  assert.equal(status.approval, 'active')

  // Schedule preview + apply ran via injected scheduleSyncFn
  assert.equal(result.schedule.status, 'registered')
  assert.equal(scheduleCalls.length, 2)
  assert.equal(scheduleCalls[0].apply, undefined)
  assert.equal(scheduleCalls[1].apply, 'a'.repeat(64))

  // Summary output was printed
  const fullText = mock.text()
  assert.match(fullText, /수집 범위 미리보기/)
  assert.match(fullText, /최초 동기화 완료/)
  assert.match(fullText, /설정 요약/)
  assert.match(fullText, /AGY/)

  // Reindex and read-only project status work cleanly alongside collection/scope-<binding_id>.json
  const reindexed = withProject(binding, p => rebuildSessions(p), true)
  assert.equal(reindexed.sessions, 3)
  assert.equal(reindexed.events, 6)
  const ro = withReadOnlyProject(binding, () => 'ok')
  assert.equal(ro.index_state, 'ready')

  // binding.root was NEVER polluted
  assert.deepEqual(listTree(repoDir), beforeRepo)
})

test('P1-1 & P1-2: user decline creates no scope file, skips startSync and schedule, and keeps binding.root untouched', async t => {
  const { userHome, repoDir } = setupFixture(t)
  const beforeRepo = listTree(repoDir)
  writeThreeHostSessions(userHome, repoDir)

  let startSyncCalled = 0
  let scheduleCalled = 0

  // Answers: 1) skip host config -> 'n', 2) decline scope creation & sync -> 'n'
  const mock = createMockIO(['n', 'n'])
  const result = await interactiveSetup({
    io: mock.io,
    cwd: repoDir,
    userHome,
    startSyncFn: async () => {
      startSyncCalled++
      throw new Error('startSync must not be called when declined')
    },
    scheduleSyncFn: () => {
      scheduleCalled++
      throw new Error('scheduleSync must not be called when declined')
    }
  })

  assert.equal(result.consent, false)
  assert.equal(result.scope_created, false)
  assert.equal(result.scope_path, null)
  assert.equal(result.sync_executed, false)
  assert.equal(result.schedule.status, 'skipped')
  assert.equal(result.schedule.reason, 'DECLINED')
  assert.equal(startSyncCalled, 0)
  assert.equal(scheduleCalled, 0)

  const expectedScopePath = scopeManifestPath({
    project_id: result.binding.project_id,
    binding_id: result.binding.binding_id
  })
  assert.equal(existsSync(expectedScopePath), false)

  const status = syncStatus({
    project_id: result.binding.project_id,
    binding_id: result.binding.binding_id,
    root: result.binding.root
  })
  assert.equal(status.state, 'disabled')
  assert.deepEqual(listTree(repoDir), beforeRepo)
})

test('P1-1 & P1-2: CLI non-TTY / --json non-interactive setup contracts stay 100% intact and --interactive --json works end-to-end', t => {
  const { memHome, userHome, repoDir } = setupFixture(t, true)
  const beforeRepo = listTree(repoDir)
  writeThreeHostSessions(userHome, repoDir)

  const env = {
    ...process.env,
    HOME: userHome,
    USERPROFILE: userHome,
    CODEX_HOME: join(userHome, '.codex'),
    MOONSHOT_MEMORY_HOME: memHome
  }

  // 1. Non-TTY plain `moonmem setup`, `moonmem setup --json`, `moonmem setup --diagnose`
  for (const args of [['setup'], ['setup', '--json'], ['setup', '--diagnose']]) {
    const r = spawnSync(process.execPath, [entry, ...args], { env, cwd: repoDir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr + r.stdout)
    const out = JSON.parse(r.stdout)
    assert.deepEqual(out.hosts.map(h => h.host), ['codex', 'claude', 'agy', 'qwen'])
    assert.equal(out.project, 'moonmem bind')
    assert.equal(out.verify, 'moonmem doctor')
    assert.equal(out.collection, 'separate_opt_in')
  }
  // Plain non-interactive setup never creates MOONSHOT_MEMORY_HOME
  assert.equal(existsSync(memHome), false)

  // 2. Non-TTY host preview `moonmem setup codex --dry-run`
  const hostPreview = spawnSync(process.execPath, [entry, 'setup', 'codex', '--dry-run'], {
    env, cwd: repoDir, encoding: 'utf8'
  })
  assert.equal(hostPreview.status, 0, hostPreview.stderr + hostPreview.stdout)
  assert.equal(JSON.parse(hostPreview.stdout).status, 'preview')

  // 3. Invalid flag combinations with --interactive exit with code 2 (INVALID_INPUT)
  for (const badArgs of [
    ['setup', 'codex', '--interactive'],
    ['setup', '--interactive', '--dry-run'],
    ['setup', '--interactive', '--diagnose']
  ]) {
    const bad = spawnSync(process.execPath, [entry, ...badArgs], { env, cwd: repoDir, encoding: 'utf8' })
    assert.equal(bad.status, 2, `${badArgs.join(' ')}: ${bad.stdout}`)
    assert.equal(JSON.parse(bad.stdout).code, 'INVALID_INPUT')
  }

  // 4. EOF / empty stdin on `moonmem setup --interactive --json` fails closed (declines everything)
  const eofRun = spawnSync(process.execPath, [entry, 'setup', '--interactive', '--json'], {
    env, cwd: repoDir, input: '', encoding: 'utf8'
  })
  assert.equal(eofRun.status, 0, eofRun.stderr + eofRun.stdout)
  const eofJson = JSON.parse(eofRun.stdout)
  assert.equal(eofJson.consent, false)
  assert.equal(eofJson.scope_created, false)
  assert.equal(eofJson.sync_executed, false)
  assert.equal(existsSync(join(userHome, '.codex', 'config.toml')), false)

  // 5. Full CLI `moonmem setup --interactive --json` with piped answers:
  //    'y' (apply detected missing host configs), 'y' (consent scope + startSync), 'n' (skip schedule)
  const cliRun = spawnSync(process.execPath, [entry, 'setup', '--interactive', '--json'], {
    env, cwd: repoDir, input: 'y\ny\nn\n', encoding: 'utf8'
  })
  assert.equal(cliRun.status, 0, cliRun.stderr + cliRun.stdout)
  const cliJson = JSON.parse(cliRun.stdout)
  assert.equal(cliJson.binding.action, 'reused')
  assert.equal(cliJson.consent, true)
  assert.equal(cliJson.scope_created, true)
  assert.equal(cliJson.sync_executed, true)
  assert.equal(cliJson.sync.stored_sessions, 3)
  assert.equal(cliJson.sync.added_events, 6)
  assert.equal(cliJson.schedule.status, process.platform === 'win32' ? 'skipped' : 'unsupported_platform')
  assert.ok(cliJson.scope_path && existsSync(cliJson.scope_path))
  assert.ok(cliJson.preview.entries.every(e => e.source !== 'agy_cli' && e.source !== 'agy_app'))

  // Prompts/preview went to stderr when --json was set, leaving stdout pure JSON
  assert.match(cliRun.stderr, /수집 범위 미리보기/)
  assert.match(cliRun.stderr, /AGY/)

  // Host configs were applied in isolated userHome
  assert.equal(existsSync(join(userHome, '.codex', 'config.toml')), true)
  assert.equal(existsSync(join(userHome, '.codex', 'AGENTS.md')), true)

  // binding.root remained completely untouched throughout
  assert.deepEqual(listTree(repoDir), beforeRepo)
})

test('paused schedule stays paused unless the wizard explicitly resumes it', async t => {
  const {userHome,repoDir} = setupFixture(t)
  writeThreeHostSessions(userHome,repoDir)
  const wizard = answers => interactiveSetup({io:createMockIO(answers).io,cwd:repoDir,userHome})
  await wizard(['n','y','n'])
  const binding = bind(repoDir)
  scheduleSync(binding,'schedule',scheduleSync(binding,'schedule').digest,()=>{})
  pauseSync(binding)
  const declined = await wizard(['n','n'])
  assert.equal(declined.sync_executed,false)
  assert.equal(syncStatus(binding).state,'paused')
  await assert.rejects(runSync(binding,{},'scheduled'),/SYNC_PAUSED/)
  const mock = createMockIO(['n','y'])
  const resumed = await interactiveSetup({io:mock.io,cwd:repoDir,userHome})
  assert.match(mock.text(),/기존 자정 예약을 재개/)
  assert.equal(resumed.schedule.status,'retained')
  assert.equal((await runSync(binding,{},'scheduled')).status,'synced')
})

test('non-Git CLI binding needs explicit consent, including on EOF', t => {
  const {userHome,repoDir,memHome} = setupFixture(t)
  const env = {...process.env,HOME:userHome,USERPROFILE:userHome,CODEX_HOME:join(userHome,'.codex'),MOONSHOT_MEMORY_HOME:memHome}
  const cli = input => spawnSync(process.execPath,[entry,'setup','--interactive','--json'],
    {env,cwd:repoDir,input,encoding:'utf8',timeout:15000})
  for (const answer of ['', 'n']) {
    const result=cli(answer)
    assert.equal(JSON.parse(result.stdout).status,'cancelled')
    assert.equal(existsSync(join(memHome,'bindings.json')),false)
  }
  assert.equal(JSON.parse(cli('y').stdout).binding.root,repoDir)
})

test('collection junction cannot redirect rejection reads or manifest writes', t => {
  const {userHome,repoDir,memHome} = setupFixture(t)
  const b=bind(repoDir)
  const data=join(memHome,'projects',b.project_id)
  mkdirSync(data,{recursive:true})
  symlinkSync(userHome,join(data,'collection'),process.platform==='win32'?'junction':'dir')
  assert.throws(()=>loadRejected(data,b.project_id),/INVALID_STORE/)
  assert.throws(()=>writeScopeManifest(b,[{source:'codex',root:userHome}]),/INVALID_STORE/)
  assert.deepEqual(readdirSync(userHome),[])
})

test('foreign sessions stay excluded and unfinished local turns wait quietly', async t => {
  const {userHome,repoDir,temp} = setupFixture(t)
  const logs=join(userHome,'.codex','sessions')
  mkdirSync(logs,{recursive:true})
  function session(id,cwd) {
    const rows=[{type:'session_meta',payload:{id,cwd,runtime_workspace_roots:[cwd]}},
      {type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',id:'u1',content:[{type:'text',text:'진행 중'}]}}}]
    writeFileSync(join(logs,id+'.jsonl'),rows.map(row=>JSON.stringify({timestamp:'2026-12-15T01:00:00.000Z',...row})).join('\n')+'\n')
  }
  session('other',temp)
  const result=await interactiveSetup({io:createMockIO(['n','y','n']).io,cwd:repoDir,userHome})
  assert.equal(result.sync.excluded,1)
  const b=bind(repoDir)
  const {buildSyncSummary}=await import('../dist/adapters/sessions/sync-state.js')
  const summary=()=>buildSyncSummary(syncStatus(b),'ready',0)
  assert.equal(summary().alert_line,null)
  session('local',repoDir)
  await runSync(b)
  assert.equal(summary().kind,'partial')
  assert.match(summary().status_line,/미완료 1건/)
  assert.equal(summary().alert_line,null)
})
