import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {appendFileSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {lines,meta,completed,stop} from './session-adapters.mjs'

// Each call starts a fresh CLI process. Only the two explicit test approvals publish knowledge.
export function lifecycle(entry,root,baseline=false) {
  const cwd=join(root,'checkout'), sub=join(cwd,'child')
  mkdirSync(sub,{recursive:true})
  const env={...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'.codex'),MOONSHOT_MEMORY_HOME:join(root,'data')}
  for(const key of ['NODE_PATH','MOONSHOT_MEMORY_BINDING','MOONSHOT_MEMORY_SHARE']) delete env[key]
  execFileSync('git',['init','-q'],{cwd,env})
  const counts={}
  let stage='setup'
  function cli(args,input,exit=0,dir=cwd) {
    const r=spawnSync(process.execPath,[entry,...args],{cwd:dir,env,encoding:'utf8',input:JSON.stringify(input),timeout:20000})
    assert.equal(r.status,exit,stage+' '+args.slice(0,2).join(' ')+' '+r.stderr+' '+(r.status?r.stdout:''))
    counts[stage]=(counts[stage]??0)+1
    return JSON.parse(r.stdout)
  }
  const setup=['setup','codex']
  cli([...setup,'--apply',cli([...setup,'--dry-run']).digest])
  assert.ok(readFileSync(join(env.CODEX_HOME,'config.toml'),'utf8').includes(JSON.stringify(entry)))
  const binding=cli(baseline?['bind','--root','.']:['bind'])
  assert.equal(cli(['doctor'],undefined,0,sub).binding_id,binding.binding_id)
  stage='check'
  const task_id='policy'
  const evidence=cli(['check','--task',task_id,'--host','codex','--session','session','--event','u1','--',process.execPath,'-e','process.exit(0)']).evidence_id
  const file=join(root,'source.jsonl'),manifest=join(root,'scope.json')
  const turn=(id,text)=>lines([{type:'event_msg',payload:{type:'task_started'}},
    completed({type:'UserMessage',id,task_id,content:[{type:'text',text}]}),stop])
  writeFileSync(file,lines([meta(cwd)])+turn('u1','출력 검사를 실행해줘'))
  writeFileSync(manifest,JSON.stringify([{source:'codex',root:file}]))
  const sync=(...args)=>cli(['session','sync',...args])
  stage='declined'
  sync(baseline?'enable':'start','--source',manifest,'--dry-run')
  assert.equal(cli(['session','sync','run'],undefined,3).code,'SYNC_DISABLED')
  assert.deepEqual(cli(['session','status']).sessions,[])
  const activate=()=>{
    const args=[baseline?'enable':'start','--source',manifest]
    const result=sync(...args,'--apply',sync(...args,'--dry-run').digest)
    return baseline?sync('run'):result.run
  }
  stage='first'
  assert.equal(activate().added_events,1)
  stage='probe'
  assert.ok(JSON.stringify(cli(['session','episode','--task',task_id])).includes(evidence))
  appendFileSync(file,turn('u2','앞으로 JSON 출력만 유지하기로 결정한다'))
  stage='repeat'
  const repeat=sync('run')
  assert.equal(repeat.added_events,1)
  assert.equal(repeat.metrics.incremental_reads,1)
  stage='discovery'
  if(baseline) {
    const [{session_key}]=cli(['session','status']).sessions
    const data={ranges:[{session_key,first_seq:1,last_seq:1}],discover:true}
    const args=['session','derive','--task',task_id]
    cli([...args,'--apply',cli([...args,'--dry-run'],data).digest],data)
  } else assert.equal(repeat.boundaries.proposal_ids.length,1)
  stage='probe'
  const recall=query=>cli(['recall'],{query}).wiki.map(w=>w.id)
  assert.deepEqual(recall('JSON'),[])
  stage='review'
  const queue=cli(baseline?['review','--task',task_id]:['review'])
  assert.equal(queue.pending.length,1)
  const approve=d=>cli(['approve',d.proposal_id,'--digest',d.digest]).wiki_id
  const wiki=approve(baseline?cli(['review',queue.pending[0]]):queue.items[0])
  stage='reuse'
  assert.deepEqual(recall('JSON'),[wiki])
  assert.equal(cli(['read'],{ids:[wiki]}).records[0].review,'approved')
  stage='correction'
  const evidence_ids=[evidence]
  const note=cli(['propose'],{task_id,request_id:'replace',kind:'correction',basis:'observed',
    evidence_ids,target_id:wiki,claim:'앞으로 XML 출력만 유지하기로 결정한다'})
  const draft=cli(['review',note.proposal_id])
  assert.match(draft.diff.before,/JSON/)
  const current=approve(draft)
  stage='probe'
  assert.deepEqual(recall('JSON'),[])
  assert.deepEqual(recall('XML'),[current])
  stage='handoff'
  const {handoff_id}=cli(['handoff'],{task_id,request_id:'next',progress:'검사 완료',next_action:'배포 확인',evidence_ids})
  assert.equal(cli(['resume']).handoffs[0].id,handoff_id)
  cli(['close','--task',task_id,...(baseline?['--head',handoff_id]:[])])
  stage='probe'
  assert.equal(cli(['resume']).status,'none')
  stage='pause'
  sync('pause')
  appendFileSync(file,turn('u3','추가 확인해줘'))
  stage='probe'
  assert.equal(cli(['session','sync','run'],undefined,3).code,'SYNC_PAUSED')
  assert.equal(cli(['session','status']).sessions[0].events,2)
  stage='recover'
  assert.equal(activate().added_events,1)
  stage='probe'
  assert.equal(sync('run').added_events,0)
  assert.equal(cli(['session','status']).sessions[0].events,3)
  assert.deepEqual(recall('XML'),[current])
  stage='ambiguous'
  appendFileSync(file,turn('u4','task_id=other 앞으로 CSV 출력만 유지하기로 결정한다'))
  const conflict=sync('run')
  assert.equal(conflict.added_events,1)
  if(!baseline) assert.ok(conflict.boundaries.held.some(h=>h.reason==='AMBIGUOUS_TASK'))
  assert.deepEqual(cli(['review','--task',task_id]).pending,[])
  assert.deepEqual(recall('CSV'),[])
  return counts
}
