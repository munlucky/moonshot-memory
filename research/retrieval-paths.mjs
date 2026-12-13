import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {cpSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {delimiter,dirname,join,resolve} from 'node:path'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {inside} from '../dist/store/bindings.js'
import {agySession} from './host-discovery.mjs'
import {hash} from '../dist/domain/records.js'
import {permissions,summarize} from './retrieval-metrics.mjs'
import {score,totals} from './retrieval-score.mjs'

const read=file=>readFileSync(file,'utf8').replaceAll('\r\n','\n')
const questions=JSON.parse(read('docs/sot/cases.json')).retrieval
const baseline=read('research/retrieval-baseline.md').trimEnd()

export function qwenGate(server,entry,listing,binding) {
  const expected=[entry,'serve','--qwen',...(binding?[binding]:[])]
  if (server?.command!==process.execPath || JSON.stringify(server.args)!==JSON.stringify(expected))
    return 'invalid_args'
  const matches=listing.replace(/\x1b\[[0-9;]*m/g,'').split('\n').filter(s=>/\bmoonmem\b/i.test(s))
  if (matches.length!==1) return 'approval_unknown'
  const [line]=matches
  if (/pending|needs approval|awaiting|승인 대기/i.test(line)) return 'approval_pending'
  if (/denied|rejected|disabled|거부/i.test(line)) return 'approval_denied'
  if (/not connected|disconnected|failed/i.test(line)) return 'unavailable'
  return /\bconnected\b/i.test(line)?'connected':'approval_unknown'
}

export function outcome(r) {
  if (r.error?.code==='ETIMEDOUT') return 'timeout'
  const text=String(r.stderr)+String(r.stdout)
  if (/weekly (?:usage )?(?:limit|quota) (?:reached|exceeded)|주간 한도.{0,8}(초과|도달)/i.test(text)) return 'weekly_limit'
  if (/memory_read[^\n]*(denied|rejected|거부)/i.test(text)) return 'read_denied'
  if (/permission denied|permission rejected/i.test(text)) return 'permission_denied'
  if (/\bUNBOUND\b/.test(text)) return 'unbound'
  if (/not logged in|authenticat|login required|sign in|log in|api.key|unauthorized|credentials/i.test(text))
    return 'auth_required'
  return r.status!==0?'unavailable':r.stdout.trim()?'returned':'empty'
}

function seed(cli,root,key) {
  const {binding_id}=cli(['bind','--root','.'])
  const task_id='retrieval'
  function decision(request_id,claim) {
    const {proposal_id}=cli(['propose'],{request_id,task_id,claim,kind:'decision',
      basis:'user_statement',evidence_ids:[]})
    const {digest}=cli(['review',proposal_id])
    return cli(['approve',proposal_id,'--digest',digest]).wiki_id
  }
  const choice=decision('choice','모델 선택은 청솔로 결정했다.')
  const restore=decision('restore','외부 복원 후 최신성은 재색인한 뒤 확인한다.')
  const {handoff_id}=cli(['handoff'],{task_id,request_id:'next',progress:'모델 선택 완료',
    next_action:'업데이트 후 다시 확인할 계획이다.',evidence_ids:[]})
  if (key==='closed') cli(['close','--task',task_id,'--head',handoff_id])
  const file=join(root,'cache')
  writeFileSync(file,'before')
  const {evidence_id}=cli(['check','--task',task_id,'--label','캐시 검사','--topic','캐시',
    '--watch','cache','--',process.execPath,'-e','process.exit(0)'])
  writeFileSync(file,'after')
  const recalled=cli(['recall'],{query:'모델'})
  assert.equal(recalled.wiki[0].id,choice)
  assert.deepEqual(recalled.wiki[0].source_ids,[])
  assert.equal(cli(['recall'],{query:'복원'}).wiki[0].id,restore)
  const check=cli(['recall'],{query:'캐시'}).evidence[0]
  assert.ok(check.id===evidence_id && check.comparison==='changed')
  const heads=cli(['resume']).handoffs
  assert.ok(key==='closed'?heads.length===0:heads[0].id===handoff_id)
  const target={choice,mixed:choice,restore,changed:evidence_id,open:handoff_id}[key]
  return {binding:binding_id,expected:target?hash(target):'',ids:{choice,restore,handoff_id,evidence_id}}
}

// Windows npm shims cannot be spawned directly without a shell.
function direct(name,env) {
  if (process.platform!=='win32') return [name]
  const path=Object.entries(env).find(([k])=>k.toLowerCase()==='path')[1]
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const exe=join(dir,name+'.exe')
    if (existsSync(exe)) return [exe]
    const pkg={qwen:'@qwen-code/qwen-code',codex:'@openai/codex'}[name]
    if (!pkg || !existsSync(join(dir,name+'.cmd'))) continue
    const base=join(dir,'node_modules',pkg)
    if (!existsSync(join(base,'package.json'))) continue
    const manifest=JSON.parse(read(join(base,'package.json')))
    const bin=typeof manifest.bin==='string'?manifest.bin:manifest.bin?.[name]
    if (manifest.name===pkg && bin) {
      const script=resolve(base,bin)
      if (inside(base,script) && existsSync(script)) return [process.execPath,script]
    }
  }
}

async function acp(command,args,options,trial) {
  const child=spawn(command,[...args,'acp','--stdio','--disable-telemetry'],
    {...options,stdio:['pipe','pipe','ignore']})
  const closed=once(child,'close').catch(()=>{})
  const lines=createInterface({input:child.stdout})
  let timeout=false
  const timer=setTimeout(()=>{timeout=true;lines.close();child.kill()},30000)
  child.stdin.on('error',()=>lines.close())
  try {
    return await agySession(msg=>child.stdin.write(JSON.stringify(msg)+'\n'),lines,options.cwd,trial)
  } catch {
    return timeout?'timeout':'unavailable'
  } finally {
    child.stdin.end()
    child.kill()
    await closed
    clearTimeout(timer)
  }
}

export function paths(name) {
  return [['direct','global'],['launch','global'],...(name==='agy'?
    ['global','session','duplicate'].map(scope=>['acp',scope]):[])]
}

export async function compare({name,entry,root,home,env,run},[key,route,scope,mode]) {
  const controlled=key==='all' && scope==='global' && mode==='--run' &&
    ((name==='codex' && route==='rpc') || (name==='qwen' && route==='sdk'))
  assert.ok(controlled || Object.hasOwn(questions,key))
  const all=route==='all' && scope==='all'
  assert.ok(controlled || all || ['direct','launch','acp'].includes(route) && ['global','session','duplicate'].includes(scope))
  assert.ok(!mode || mode==='--run')
  const cli=(args,input)=>{
    const result=run(args,root,input)
    assert.equal(result.status,0,args[0]+' failed')
    return JSON.parse(result.stdout)
  }
  let {binding,expected,ids}=seed(cli,root,key)
  if (controlled) {
    const {verifyCases}=await import('./retrieval-controlled.mjs')
    return verifyCases({entry,env,root,home,cli,ids,binding,route})
  }
  if (key==='foreign') {
    root=join(home,'second')
    mkdirSync(root)
    binding=cli(['bind','--root','.']).binding_id
    assert.equal(cli(['recall'],{query:'모델'}).wiki.length,0)
  }
  const source=env.MOONSHOT_MEMORY_HOME
  for (const [path,registration] of all?paths(name):[[route,scope]]) {
    await trials({name,entry,root,home,env,cli,source,binding,key,mode,expected},path,registration)
  }
}

async function trials({name,entry,root,home,env,cli,source,binding,key,mode,expected},route,scope) {
  const rows=[]
  const report=(status,details={},observedModel)=>{
    const row={name,key,route,scope,status,...details}
    console.log(JSON.stringify(row))
    if (!mode) return
    // Compare host-reported defaults in memory only, outside the serialized report.
    if (row.score) rows.push({...row,observedModel})
    if (!row.score || rows.length===6) console.log(JSON.stringify({name,key,route,scope,...totals(rows,scope)}))
  }
  if (!paths(name).some(([r,s])=>route===r && scope===s)) return report('NOT_RUN',{reason:'unsupported'})
  const command=route==='launch'?[process.execPath,entry,'launch',name,'--']:direct(name,env)
  const prompt=questions[key]
  const model=process.env.MOONMEM_BENCH_MODEL?.trim()
  const order=['baseline','candidate','candidate','baseline','baseline','candidate']
  for (const [index,variant] of order.entries()) {
    const profile=join(home,[route,scope,index].join('-'))
    mkdirSync(profile)
    for (const k of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TMP','TEMP','TMPDIR',
      'XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME']) env[k]=profile
    env.CODEX_HOME=join(profile,'.codex')
    env.MOONSHOT_MEMORY_HOME=join(profile,'memory')
    cpSync(source,env.MOONSHOT_MEMORY_HOME,{recursive:true})
    const preview=cli(['setup',name,'--dry-run'])
    assert.equal(preview.status,'preview')
    const [config,guide]=preview.files.map(f=>f.file)
    if (scope!=='session') cli(['setup',name,'--apply',preview.digest])
    else mkdirSync(dirname(guide),{recursive:true})
    assert.equal(existsSync(config),scope!=='session')
    writeFileSync(guide,(variant==='baseline'?baseline:preview.instructions)+'\n')
    const probe=resolve('research/retrieval-server.mjs')
    if (scope!=='session') {
      // Only modify the new isolated setup. Both registration paths run the same candidate.
      const original=read(config)
      assert.ok(original.includes(JSON.stringify(entry)))
      if (name==='codex') {
        const text=original.replace(JSON.stringify(entry),()=>JSON.stringify(probe))
          .replace('env = { ', 'env = { MOONMEM_EXPECTED = "'+expected+'", ')
        assert.ok(text.includes('MOONMEM_EXPECTED'))
        writeFileSync(config,text)
      } else {
        const settings=JSON.parse(original)
        const registration=settings.mcpServers.moonmem
        assert.equal(registration.args[0],entry)
        registration.args[0]=probe
        registration.env.MOONMEM_EXPECTED=expected
        writeFileSync(config,JSON.stringify(settings))
      }
    }
    const servers=scope==='global'?[]:[{name:'moonmem',command:process.execPath,
      args:[probe,'serve',binding],env:[{name:'MOONSHOT_MEMORY_HOME',value:env.MOONSHOT_MEMORY_HOME},
        {name:'MOONMEM_EXPECTED',value:expected}]}]
    const info={variant,trial:Math.floor(index/2)+1}
    const server=name==='qwen'?JSON.parse(read(config)).mcpServers.moonmem:undefined
    if (name==='qwen' && qwenGate(server,probe,'')==='invalid_args') return report('invalid_args',info)
    if (!mode) {report('prepared',info);continue}
    if (!command) return report('NOT_RUN',{...info,reason:'unavailable'})
    const [bin,...args]=command
    const options={cwd:root,env,windowsHide:true}
    const execute=flags=>spawnSync(bin,[...args,...flags],{...options,timeout:30000,encoding:'utf8'})
    const version=execute(['--version'])
    if (version.status!==0) return report(outcome(version),info)
    info.version=version.stdout.match(/\d+\.\d+\.\d+/)?.[0]??'unknown'
    info.model_pinned=false
    if (model && route!=='acp') {
      const help=execute(name==='codex'?['exec','--help']:['--help'])
      if (help.status!==0 || !/--model\b/.test(help.stdout+help.stderr)) return report('model_unsupported',info)
      info.model_pinned=true
    }
    if (name==='qwen') {
      const list=execute(['mcp','list'])
      const gate=qwenGate(server,probe,list.stdout??'')
      if (gate==='approval_pending' || gate==='approval_denied') {
        return report(gate,{...info,preflight:{[gate]:1},prompt:'NOT_RUN'})
      }
      if (list.status!==0 || gate!=='connected') return report(list.status!==0?outcome(list):gate,info)
    }
    const flags=name==='codex'?['exec','--skip-git-repo-check','--ephemeral','-s','read-only',prompt]:
      name==='agy'?['--print',prompt,'--print-timeout','20s']:['-p',prompt]
    if (info.model_pinned) flags.splice(name==='codex'?1:0,0,'--model',model)
    const log=join(env.MOONSHOT_MEMORY_HOME,'moonmem-timing.jsonl')
    const offset=existsSync(log)?read(log).length:0
    const access=permissions()
    let answer=''
    const trial={servers,prompt,access,answered:false,onText:chunk=>{answer+=chunk}}
    const start=Date.now()
    let status,empty,observedModel
    if (route==='acp') {
      status=await acp(bin,args,options,trial)
      observedModel=trial.model
      info.model_pinned=!!model && trial.model===model
      empty=!trial.answered
    } else {
      const result=execute(flags)
      status=outcome(result)
      if (name==='codex') observedModel=result.stderr?.match(/^model:\s*([^\s]+)\s*$/m)?.[1]
      answer=result.stdout??''
      empty=!result.stdout?.trim()
      access.scan(result.stderr??'')
      if (status==='read_denied' && !access.counts.read_denied) access.record('memory_read','denied')
    }
    const end=Date.now()
    info.metrics=summarize(existsSync(log)?read(log).slice(offset):'',start,end,access,empty,key)
    if (status==='returned' || status==='empty') {
      info.score=score(key,answer,info.metrics)
      status=empty?'empty':'scored'
    }
    report(status,info,observedModel)
    if (!info.score) break
  }
}
