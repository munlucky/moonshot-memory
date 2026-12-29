import { createRequire } from 'node:module'
import { readFileSync, accessSync, constants } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { context, Fault, requireThat } from '../domain/records.js'
import { bind, current, init } from '../store/bindings.js'
import { withProject, withDoctorAsync, withReindexAsync, withSnapshot, withSummarySnapshot } from '../store/project.js'
import type { BatchReviewAction } from '../domain/knowledge.js'
import { args, cmd, hookRequest, invoke, parseCommand, readInput, trace } from './invoke.js'
import { withBatchQuery, withQuery } from '../store/recall-index.js'

// Each command loads only what it runs.
const load = createRequire(import.meta.url)
const checks = () => load('../domain/check.js') as typeof import('../domain/check.js')
const handoffs = () => load('../domain/handoffs.js') as typeof import('../domain/handoffs.js')
const knowledge = () => load('../domain/knowledge.js') as typeof import('../domain/knowledge.js')
const interventions = () => load('../retrieval/intervention.js') as typeof import('../retrieval/intervention.js')
const relay = () => load('../adapters/relay/import.js') as typeof import('../adapters/relay/import.js')
const histories = () => load('./history.js') as typeof import('./history.js')
const setups = () => load('./setup.js') as typeof import('./setup.js')
const launcher = () => load('./launch.js') as typeof import('./launch.js')
const gitRemote = () => load('../adapters/git/remote.js') as typeof import('../adapters/git/remote.js')
const gitShare = () => load('../adapters/git/share.js') as typeof import('../adapters/git/share.js')
const personal = () => load('../store/everywhere.js') as typeof import('../store/everywhere.js')
const standing = () => load('../retrieval/standing-rules.js') as typeof import('../retrieval/standing-rules.js')
const extraction = () => load('../domain/session-extract.js') as typeof import('../domain/session-extract.js')
const bridge = () => load('../store/session-extract-bridge.js') as typeof import('../store/session-extract-bridge.js')
const autoLoop = () => load('../store/auto-loop.js') as typeof import('../store/auto-loop.js')
const autoProject = () => load('./auto-project.js') as typeof import('./auto-project.js')
const help = () => load('./help.js') as typeof import('./help.js')
const remotes = () => load('../store/remote-config.js') as typeof import('../store/remote-config.js')
const ruleFile = () => load('../retrieval/rule-file.js') as typeof import('../retrieval/rule-file.js')
const sessions = () => load('../store/sessions.js') as typeof import('../store/sessions.js')
const sessionIndex = () => load('../store/session-index.js') as typeof import('../store/session-index.js')

const isRecallMode = (arg:string) => ['--korean','--literal'].includes(arg.split('=',1)[0]!)

async function writeAlert(line: string) {
  try {
    await new Promise<void>((resolve, reject) => {
      // Node reports write failures through both the callback and the error event.
      process.stdout.once('error', reject)
      process.stdout.write(line + '\n', error => {
        if (error) return reject(error)
        process.stdout.off('error', reject)
        resolve()
      })
    })
  } catch {
    throw new Fault('OUTPUT_ERROR', 4)
  }
}

function formatSummary(summary: import('../adapters/sessions/sync-state.js').SyncSummary, quiet?: boolean, json?: boolean) {
  if (quiet) {
    if (summary.alert_line === null) return undefined
    return json ? summary : summary.alert_line
  }
  return json ? summary : summary.status_line
}

async function runInteractiveSetup(asJson: boolean) {
  const out = asJson ? process.stderr : process.stdout
  const pipedLines = process.stdin.isTTY ? undefined : readFileSync(0, 'utf8').split(/\r?\n/)
  let pipedIndex = 0
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: out }) : undefined
  const io = {
    write: (text: string) => { out.write(text) },
    ask: async (prompt: string): Promise<string | undefined> => {
      if (pipedLines !== undefined) {
        out.write(prompt)
        if (pipedIndex >= pipedLines.length) return undefined
        return pipedLines[pipedIndex++]!
      }
      try {
        return await rl!.question(prompt)
      } catch {
        return undefined
      }
    }
  }
  try {
    const result = await setups().interactiveSetup({ io })
    return asJson ? result : undefined
  } finally {
    rl?.close()
  }
}

async function interactiveReview(
  binding: import('../store/bindings.js').Binding,
  task: string | undefined,
  environment: string | undefined,
  asJson: boolean
) {
  const snapshot = withProject(binding, p => knowledge().pendingReviews(p, environment), false, trace)
  const items = task !== undefined ? snapshot.items.filter(i => i.task_id === task) : snapshot.items
  if (!items.length) {
    const empty = {
      approved: [],
      rejected: [],
      held: [],
      counts: { approved: 0, rejected: 0, held: 0 },
      held_by_reason: {},
      summary_line: '승인 0건 / 거절 0건 / 보류 0건'
    }
    return asJson ? empty : '검토 대기 항목이 없습니다.'
  }

  const out = asJson ? process.stderr : process.stdout
  const pipedLines = process.stdin.isTTY ? undefined : readFileSync(0, 'utf8').split(/\r?\n/)
  let pipedIndex = 0
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: out }) : undefined

  const ask = async (prompt: string): Promise<string | undefined> => {
    if (pipedLines !== undefined) {
      out.write(prompt)
      if (pipedIndex >= pipedLines.length) return undefined
      return pipedLines[pipedIndex++]!
    }
    try {
      return await rl!.question(prompt)
    } catch {
      return undefined
    }
  }

  const actions: BatchReviewAction[] = []
  let bulkAction: 'approve' | 'reject' | undefined
  try {
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx]!
      const digest = 'digest' in item ? item.digest : undefined
      const rejectDigest = 'digest' in item ? item.digest : item.note_digest
      const claim = 'diff' in item ? item.diff.after : item.claim
      out.write(`\n[${idx + 1}/${items.length}] (${item.category}) task=${item.task_id} id=${item.proposal_id}\n`)
      if ('diff' in item && item.diff.before) out.write(`  이전: ${item.diff.before}\n`)
      out.write(`  제안: ${claim}\n`)
      if ('duplicate_wiki_id' in item && item.duplicate_wiki_id) {
        out.write(`  같은 문안이 이미 승인됐습니다(${item.duplicate_wiki_id}). ` + (item.category === 'correction'
          ? '승인하면 이전 규칙이 대체됩니다.\n' : '승인하면 같은 기록이 하나 더 생깁니다.\n'))
      }
      if ('duplicate_proposal_id' in item && item.duplicate_proposal_id) {
        out.write(`  앞의 대기 항목과 같은 문안입니다(${item.duplicate_proposal_id}). 하나만 승인하면 됩니다.\n`)
      }
      if ('blocked' in item && item.blocked) out.write(`  상태: 차단됨 (${item.blocked})\n`)
      if ('missing' in item && item.missing.length) out.write(`  부족한 근거: ${item.missing.join(', ')}\n`)

      if (bulkAction) {
        actions.push({
          proposal_id: item.proposal_id,
          action: bulkAction,
          digest: bulkAction === 'approve' ? digest : rejectDigest
        })
        continue
      }
      const replaces = item.category === 'correction' && 'diff' in item
      let choice: import('../domain/knowledge.js').BatchChoice | undefined
      while (choice === undefined) {
        const answer = await ask(`선택 [${replaces ? 'a:승인(이전 규칙 대체) / k:둘 다 유지' : 'a:승인'} / r:거절 / s:보류 / A:나머지 일괄승인 / R:나머지 일괄거절 / q:종료]: `)
        if (answer === undefined) {
          choice = 'quit'
          break
        }
        choice = knowledge().parseBatchChoice(answer)
        if (choice === 'keep_both' && !replaces) choice = undefined
        if (choice === undefined) out.write(`올바른 선택을 입력하세요 (a/${replaces ? 'k/' : ''}r/s/A/R/q).\n`)
      }
      if (choice === 'quit') break
      if (choice === 'approve_all' || choice === 'reject_all') {
        bulkAction = choice === 'approve_all' ? 'approve' : 'reject'
        actions.push({
          proposal_id: item.proposal_id,
          action: bulkAction,
          digest: bulkAction === 'approve' ? digest : rejectDigest
        })
        continue
      }
      if (choice === 'skip') {
        actions.push({ proposal_id: item.proposal_id, action: 'skip' })
      } else {
        actions.push({
          proposal_id: item.proposal_id,
          action: choice,
          digest: choice === 'reject' ? rejectDigest : digest
        })
      }
    }
    if (bulkAction) {
      const n = actions.filter(a => a.action === bulkAction).length
      const answer = await ask(`위 선택을 적용할까요? (${bulkAction === 'approve' ? '승인' : '거절'} ${n}건 포함) [y/N]: `)
      if (!/^(y|yes|예|네)$/i.test(answer?.trim() ?? '')) {
        for (const action of actions) action.action = 'skip'
        out.write('선택한 변경을 모두 취소했습니다.\n')
      }
    }
  } finally {
    rl?.close()
  }

  const result = withProject(binding, p => knowledge().applyBatchReview(p, actions), false, trace)
  const rules = standing().refreshed(binding)
  return asJson ? {...result,...rules} : [result.summary_line,...(rules?.rule_files ?? []).map(f=>f.file+' 규칙 블록: '+f.status)].join('\n')
}

async function main() {
  if (process.argv[2] === 'launch') {
    requireThat(args[1] === '--' || (!args.includes('--current') && !args.some(isRecallMode)))
    trace.measure('service', () => launcher().launch(args))
    return
  }
  const {cmd,split,flags,values,positionals} = parseCommand()
  const {root, project, task, head, environment} = values
  if (cmd==='install' || cmd==='uninstall') return import('./install.js').then(api=>api.installCommand(cmd,values))
  if (cmd==='everywhere') {
    const id=positionals[0]
    if (values.remove) {
      requireThat(id)
      return personal().removePersonal(id)
    }
    if (!id) return personal().everywhere()
    const binding=current()
    const wiki=withQuery(binding,p=>{
      const matches=standing().currentRules(p).rules.filter(rule=>rule.id===id || (id.length===8 && rule.id.startsWith(id)))
      requireThat(matches.length===1,'INVALID_REFERENCE')
      const record=p.lookup(matches[0]!.id)?.record
      requireThat(record?.kind==='wiki','INVALID_REFERENCE')
      return record
    })
    return personal().promote(binding.project_id,wiki.id,wiki.body)
  }
  if (cmd==='remote') return import('./remote.js').then(api=>api.remoteCommand(positionals,values))
  if (cmd==='auto') {
    const result = await autoProject().autoCommand(positionals,values)
    if (process.env.MOONSHOT_MEMORY_AUTO_CHILD && !process.env.NODE_TEST_CONTEXT && (positionals[0]==='card' || positionals[0]==='run'))
      await import('./remote.js').then(api=>api.syncQuietly())
    return result
  }
  if (cmd === 'setup') {
    if (positionals.length) {
      requireThat(!values.interactive)
      return setups().setup(positionals[0]!,values)
    }
    requireThat(values.apply===undefined && values.restore===undefined && !values['dry-run'])
    if (values.interactive) {
      requireThat(!values.diagnose)
      return runInteractiveSetup(!!values.json)
    }
    return {hosts:['codex','claude','agy','qwen'].map(host=>setups().setup(host,{diagnose:true})),
      project:'moonmem bind',verify:'moonmem doctor',collection:'separate_opt_in'}
  }
  if (cmd === 'init') return trace.measure('service', init)
  if (cmd === 'bind') {
    const binding = trace.measure('binding', () => bind(root, project))
    return {project_id:binding.project_id, binding_id:binding.binding_id}
  }
  if (cmd==='hook-context') return load('./hook.js').runHook(values.host,values.json,trace)
  const binding = trace.measure('binding', current)
  async function showSummary() {
    const {syncStatusSnapshot,buildSyncSummary}=await import('../adapters/sessions/sync-state.js')
    const {buildHeldFingerprint,decideAlert,deliverAlert,loadAlertWatermark}=await import('../adapters/sessions/alert-watermark.js')
    const {report,state}=syncStatusSnapshot(binding)
    const ro=await withSummarySnapshot(binding,p=>knowledge().pendingIds(p),trace)
    const pending=ro.index_state==='ready'?ro.result.length:ro.index_state==='empty'?0:null
    const candidates=ro.index_state==='ready'?ro.result:[]
    const summary=buildSyncSummary(report,ro.index_state,pending)
    const heldFp=buildHeldFingerprint(binding,state,candidates,report)
    if (cmd==='alert') {
      await deliverAlert(binding,summary,heldFp,line=>
        writeAlert(values.json ? JSON.stringify({...summary,alert_line:line}) : line))
      return
    }
    const decision=decideAlert(summary,heldFp,loadAlertWatermark(binding.project_id))
    return formatSummary({...summary,alert_line:decision.line},values.quiet,values.json)
  }
  if (cmd==='alert' || (cmd==='status' && values.summary)) return showSummary()
  if (cmd==='session') {
    const [action,id]=positionals
    requireThat(!values.diagnose || (action==='sync' && id==='status'))
    requireThat((!values.summary && !values.quiet) || (action==='sync' && id==='status'))
    requireThat((values.target===undefined && root===undefined) || action==='agy')
    requireThat(values.scope===undefined || (values.scope && values.host==='agy' &&
      (action==='scan'||action==='import')))
    const {from,limit,digest}=values
    const {boundary,interval,cycles,ids}=values
    if (action==='agy') {
      requireThat(positionals.length===2 && id && ['list','approve','revoke'].includes(id) &&
        [boundary,interval,cycles,values.host,values.scope,task,from,limit,digest].every(v=>v===undefined))
      if (id==='list') {
        requireThat(!values['dry-run'] && values.apply===undefined && ids===undefined &&
          Boolean(values.source)!==Boolean(root))
        if (root) requireThat(values.target==='agy_cli' || values.target==='agy_app')
        return import('../adapters/sessions/agy-onboarding.js').then(({listAgyConversations})=>
          listAgyConversations(binding,{manifest:values.source,target:values.target,root}))
      }
      requireThat(values.source && ids && !!values['dry-run']===(values.apply===undefined))
      if (id==='revoke') requireThat(root===undefined)
      const convIds=ids.split(',')
      return import('../adapters/sessions/agy-onboarding.js').then(api=>
        id==='approve'
          ? api.approveAgyConversations(binding,values.source!,convIds,{target:values.target,root,apply:values.apply})
          : api.revokeAgyConversations(binding,values.source!,convIds,{target:values.target,apply:values.apply})
      )
    }
    if (action==='batch') {
      requireThat(positionals.length===1 && values.source &&
        [boundary,interval,cycles,values.host,task,from,limit,digest].every(v=>v===undefined) &&
        !!values['dry-run']===(values.apply===undefined))
      return import('../adapters/sessions/batch.js').then(({batchSources})=>
        batchSources(binding,values.source!,ids?.split(','),values.apply))
    }
    if (action==='sync') {
      if (id && ['start','enable','status','pause','disable','run','schedule','scheduled','unschedule'].includes(id)) {
        requireThat((positionals.length===2 || (id==='scheduled' && positionals.length===3)) && boundary===undefined && values.host===undefined &&
          task===undefined && from===undefined && limit===undefined && digest===undefined && ids===undefined)
        if (id==='enable' || id==='start') {
          requireThat(values.source && interval===undefined && cycles===undefined &&
            !!values['dry-run']===(values.apply===undefined))
          const sync=import('../adapters/sessions/sync.js')
          return sync.then(api=>id==='start'?api.startSync(binding,values.source!,values.apply):
            api.enableSync(binding,values.source!,values.apply))
        }
        if (id==='schedule' || id==='unschedule') {
          requireThat(values.source===undefined && interval===undefined && cycles===undefined &&
            !!values['dry-run']===(values.apply===undefined))
          return import('../adapters/sessions/schedule.js').then(({scheduleSync})=>
            scheduleSync(binding,id,values.apply))
        }
        requireThat(values.apply===undefined)
        if (id==='run') {
          return import('../adapters/sessions/sync.js').then(({runSync})=>
            runSync(binding,{source:values.source,interval,cycles,dryRun:!!values['dry-run']}))
        }
        requireThat(values.source===undefined && interval===undefined && cycles===undefined && !values['dry-run'])
        if (id==='scheduled') {
          requireThat(!positionals[2] || positionals[2]===binding.binding_id,'UNBOUND',3)
          return import('../adapters/sessions/sync.js').then(async ({runSync})=>{
            const synced = await runSync(binding,{},'scheduled')
            autoLoop().startAuto(binding,process.argv[1]!)
            remotes().startRemote(binding,process.argv[1]!)
            return synced
          })
        }
        if (id==='status' && values.summary) {
          requireThat(!values.diagnose)
          return showSummary()
        }
        if (id==='status') return import('../adapters/sessions/sync-state.js').then(async ({syncStatus})=>{
          const report=syncStatus(binding)
          if (!values.diagnose) return report
          const {inspectSchedule}=await import('../adapters/sessions/schedule.js')
          return {...report,schedule:{...report.schedule,...inspectSchedule(binding)}}
        })
        if (id==='pause') return autoProject().pauseByUser(binding)
        return import('../adapters/sessions/sync.js').then(({disableSync})=>disableSync(binding))
      }
      requireThat(positionals.length===1 && values.source && limit===undefined && digest===undefined &&
        !!values['dry-run']===(values.apply===undefined))
      const host=context.shape.event.unwrap().shape.host.safeParse(values.host)
      requireThat(host.success)
      const options={boundary,task,ids:ids?.split(','),from,interval,cycles}
      return import('../adapters/sessions/sync.js').then(({syncSource})=>
        syncSource(binding,host.data,values.source!,options,values.apply))
    }
    requireThat([boundary,interval,cycles,ids].every(v=>v===undefined))
    if (action==='derive' || action==='episode') {
      requireThat(positionals.length===1 && task && values.host===undefined && values.source===undefined &&
        from===undefined && limit===undefined && digest===undefined)
      if (action==='episode') {
        requireThat(!values['dry-run'] && values.apply===undefined)
        return import('../store/episodes.js').then(({episode})=>sessionIndex().transaction(binding,false,p=>episode(p,task)))
      }
      requireThat(!!values['dry-run']===(values.apply===undefined))
      const input=JSON.parse(readFileSync(0,'utf8'))
      return import('../store/episodes.js').then(({derive})=>derive(binding,task,input,values.apply))
    }
    requireThat(task===undefined)
    if (action==='import') {
      requireThat(positionals.length===1 && values.source && from===undefined && limit===undefined &&
        digest===undefined && !!values['dry-run']===(values.apply===undefined))
      const host=context.shape.event.unwrap().shape.host.safeParse(values.host)
      requireThat(host.success)
      return import('../adapters/sessions/read.js').then(({migrateSource})=>
        migrateSource(binding,host.data,values.source!,values.apply,values.scope))
    }
    requireThat(values.apply===undefined)
    if (action==='checkpoint') {
      const {host,source}=values
      requireThat(positionals.length===1 && source && (host==='codex'||host==='claude') &&
        !values['dry-run'] && from===undefined && limit===undefined && digest===undefined)
      return import('../adapters/sessions/checkpoint.js').then(({checkpointSource})=>
        checkpointSource(binding,host,source))
    }
    if (action==='scan') {
      requireThat(positionals.length===1 && values.source && values['dry-run'] &&
        from===undefined && limit===undefined && digest===undefined)
      const host=context.shape.event.unwrap().shape.host.safeParse(values.host)
      requireThat(host.success)
      return import('../adapters/sessions/read.js').then(({scanSource})=>
        scanSource(binding,host.data,values.source!,values.scope))
    }
    requireThat(values.host===undefined && values.source===undefined && !values['dry-run'])
    if (action==='show') {
      requireThat(positionals.length===2 && digest===undefined &&
        [from,limit].every(n=>n===undefined || /^\d+$/.test(n)))
      return sessions().showSession(binding,id!,from===undefined?undefined:Number(from),Number(limit??20))
    }
    requireThat(from===undefined && limit===undefined)
    if (action==='source') {
      requireThat(positionals.length===2 && id && flags.length===(values.json ? 3 : 2))
      return import('../store/decision-source.js').then(({decisionSource})=>decisionSource(binding,id))
    }
    if (action==='delete') {
      requireThat(positionals.length===2)
      return sessions().deleteSession(binding,id!,digest)
    }
    requireThat(positionals.length===1 && digest===undefined)
    if (action==='status') return sessions().sessionStatus(binding)
    requireThat(action==='reindex')
    return sessionIndex().transaction(binding,true,sessionIndex().rebuildSessions)
  }
  if (cmd === 'history') return histories().history(binding,positionals[0]!,values)
  if (cmd === 'send' || cmd === 'receive') {
    const path = (cmd === 'send' ? values.to : values.from) ?? process.env.MOONSHOT_MEMORY_SHARE
    requireThat(path && values.remote)
    if (cmd === 'receive') return gitRemote().receive(binding,path,values.remote,values.trust)
    requireThat(values.ids)
    return gitRemote().send(binding,path,values.remote,values.ids.split(','),!!values['dry-run'],values.digest)
  }
  if (cmd === 'relay') {
    requireThat(positionals[0] === 'import' && values.run && task)
    return trace.measure('service', () => relay().importRun(binding,values.run!,task,values.confirm))
  }
  if (cmd === 'check') {
    requireThat(task)
    const python = values['python-executable']
    requireThat(!python || python.length === 1)
    const {host,session,event,topic} = values
    const origin = context.safeParse({
      event:[host,session,event].some(v=>v !== undefined) ? {host,session_id:session,event_id:event} : undefined,
      topics:topic
    })
    requireThat(origin.success)
    const result = trace.measure('service', () => checks().check(binding, task, values.watch ?? [],
      args.slice(split+1), environment, values.label, origin.data, values['watch-imports'], python?.[0]))
    process.exitCode = result.exit_code
    return result
  }
  const input = readInput(cmd,positionals)
  if (cmd === 'context') return withQuery(binding,p=>interventions().interventionContext(p,input,environment),trace)
  if (cmd === 'status') return import('../adapters/sessions/sync-state.js').then(async ({syncStatus})=>{
    const report=syncStatus(binding)
    const {approval,collection,derivation,schedule,next}=report
    const ro=await withSnapshot(binding,p=>knowledge().projectStatus(p,environment),trace)
    const base=ro.index_state==='ready'
      ? {...ro.result,index_state:ro.index_state}
      : ro.index_state==='empty'
        ? {project_id:binding.project_id,binding_id:binding.binding_id,index_state:ro.index_state,
           sessions:0,events:0,checks:0,comparisons:{matched:0,changed:0,unknown:0},pending:0,
           open_handoffs:[],episodes:0,approved:0,superseded:0,diagnostics:[]}
        : {project_id:binding.project_id,binding_id:binding.binding_id,index_state:ro.index_state,
           sessions:null,events:null,checks:null,comparisons:null,pending:null,
           open_handoffs:null,episodes:null,approved:null,superseded:null,diagnostics:[]}
    return {...base,sync:{approval,collection,derivation,schedule,next}}
  })
  if (cmd === 'rules') {
    const {body,count,lessons,side} = await withBatchQuery(binding,standing().prepareRules,standing().ruleBlock,trace)
    const report = ruleFile().exportRules(binding.root,positionals[0]!,body,count,values,side)
    return lessons && 'rules' in report ? {...report,lessons} : report
  }
  if (cmd === 'answer') {
    requireThat(positionals.length === 2)
    return {...autoLoop().answer(binding,positionals[0]!,positionals[1]!),...standing().refreshed(binding)}
  }
  if (cmd === 'undo') return {...autoLoop().undoAuto(binding,positionals[0]!),...standing().refreshed(binding)}
  if (cmd === 'hook-config') {
    const h = positionals[0]
    requireThat(h === 'claude' || h === 'codex' || h === 'agy' || h === 'qwen')
    const out = bridge().buildSessionStartHookConfig(h, process.argv[1]!)
    return values.json ? out : JSON.stringify(out.config, null, 2)
  }
  if (cmd === 'extract') {
    const sub = positionals[0]
    requireThat(sub === 'serialize' || sub === 'verify' || sub === 'apply' || sub === 'run')
    const maxSessions = values.limit ? Number(values.limit) : undefined
    if (sub === 'serialize') {
      const out = bridge().serializeStoredSessions(binding, { maxSessions })
      return values.json ? out : out.transcript
    }
    if (sub === 'run') {
      const h = (values.host ?? 'claude') as 'claude' | 'codex'
      requireThat(h === 'claude' || h === 'codex')
      return bridge().runHostExtraction(binding, {
        host: h,
        maxSessions,
        taskId: task,
        apply: !values['dry-run']
      })
    }
    const raw = readFileSync(0, 'utf8').trim()
    const candidates = raw ? JSON.parse(raw) : []
    return bridge().verifyAndApplyExtracted(binding, candidates, {
      maxSessions,
      taskId: task,
      apply: sub === 'apply'
    })
  }
  if (cmd === 'review' && values.interactive) {
    return interactiveReview(binding, task, environment, !!values.json)
  }
  if (cmd === 'doctor') {
    const report = await withDoctorAsync(binding, p => {
      accessSync(binding.root, constants.R_OK)
      accessSync(p.root, constants.R_OK | constants.W_OK)
      p.db.prepare('SELECT rowid FROM search WHERE search MATCH ?').all('"probe"')
    }, trace)
    return {binding_id:binding.binding_id, project_id:binding.project_id, node:process.version,
      fts5:true, ...report}
  }
  if (cmd === 'reindex') {
    return withReindexAsync(binding, p => {
      sessionIndex().rebuildSessions(p)
      return {records:p.entries.size, diagnostics:p.diagnostics}
    }, trace)
  }
  const result = withProject(binding, p => {
    switch (cmd) {
      case 'delete': return p.deleteRecord(positionals[0]!,values.digest)
      case 'export': {
        const destination = values.to ?? process.env.MOONSHOT_MEMORY_SHARE
        requireThat(values.ids && destination)
        return gitShare().exportPacket(p,values.ids.split(','),destination,!!values['dry-run'],values.digest)
      }
      case 'import':
        requireThat(values.from && values.trust !== '')
        return gitShare().importPackets(p,values.from,values.trust)
      case 'propose': return knowledge().propose(p,input)
      case 'review': return task !== undefined ? knowledge().reviewTask(p,task,environment)
        : positionals.length ? knowledge().review(p,positionals[0]!,environment) : knowledge().pendingReviews(p,environment)
      case 'approve':
        requireThat(values.digest)
        return knowledge().approve(p,positionals[0]!,values.digest,!!values['keep-target'])
      case 'reject':
        if (values.undo) {
          requireThat(values.digest === undefined && values.reason === undefined)
          return knowledge().unreject(p,positionals[0]!)
        }
        requireThat(values.digest)
        return knowledge().reject(p,positionals[0]!,values.digest,values.reason)
      case 'unreject':
        return knowledge().unreject(p,positionals[0]!)
      case 'handoff': return handoffs().handoff(p, input)
      case 'close':
        requireThat(task && head!=='')
        return handoffs().close(p, task, head)
      case 'reindex':
        sessionIndex().rebuildSessions(p)
        return {records:p.entries.size, diagnostics:p.diagnostics}
    }
  }, cmd === 'reindex', trace)
  return ['approve','delete','import'].includes(cmd) ? {...result,...standing().refreshed(binding)} : result
}

try {
  await invoke(main)
} finally {
  if (process.env.MOONSHOT_MEMORY_AUTO_CHILD && !process.env.NODE_TEST_CONTEXT &&
      ((cmd==='auto' && ['card','run'].includes(args[0]!)) || (cmd==='remote' && args[0]==='sync'))) {
    try { await import('./hook.js').then(api=>api.prepareKnown(process.argv[1]!,hookRequest)) }
    catch { /* optional, including when the checkout was removed */ }
  }
}
