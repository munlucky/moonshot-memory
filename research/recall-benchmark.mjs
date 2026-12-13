// Measure real stdio with a warm agent connection. First call and negotiation are reported separately.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { base } from '../dist/domain/records.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'

const entry = resolve('dist/cli/main.js')
const previous = process.env.MOONSHOT_MEMORY_BENCH_PREVIOUS
const samples = Number(process.env.MOONSHOT_MEMORY_BENCH_SAMPLES ?? 20)
const sizes = (process.env.MOONSHOT_MEMORY_BENCH_SIZES ?? '1000,10000').split(',').map(Number)
const mode = process.env.MOONSHOT_MEMORY_BENCH_MODE ?? 'indexed'
assert.ok(Number.isInteger(samples) && samples>=1 && samples<=100)
assert.ok(sizes.length<=5 && sizes.every(x=>Number.isInteger(x) && x>=40 && x<=50000 && x%4===0))
assert.ok(['indexed','strict','compare'].includes(mode))
const query = '캐시'
const percentile = (times,q) => [...times].sort((a,b)=>a-b)[Math.ceil(times.length*q)-1]
const round = x => Math.round(x*10)/10

function populate(binding,size) {
  const expected = []
  withProject(binding,p=>{
    for (let i=0;i<size/4;i++) {
      const task_id = 'T'+i
      const topic = i%10===0 ? query : '동기화'
      const evidence_ids = [1,0].map(exit_code=>{
        const label = topic+' 검사 '+i
        const e = base(binding.project_id,task_id,label)
        p.save({...e,kind:'evidence',label,source:'check',observed_at:e.recorded_at,
          observed:exit_code?'failed':'passed',exit_code,watched:[],refs:[]})
        return e.id
      })
      const {proposal_id} = propose(p,{task_id,request_id:'probe-'+i,kind:'lesson',
        basis:'observed',evidence_ids,claim:topic+' 경계값 수정 '+i})
      const {wiki_id} = approve(p,proposal_id,review(p,proposal_id).digest)
      if (topic===query) expected.push({wiki_id,evidence_ids})
    }
  })
  withProject(binding,p=>{
    assert.equal(p.entries.size,size)
    assert.deepEqual(p.diagnostics,[])
  })
  return expected
}

async function measure(size,dir) {
  const root = join(dir,'작업 '+size)
  mkdirSync(root)
  const binding = bind(root)
  const expected = populate(binding,size)
  const wiki = new Map(expected.map(e=>[e.wiki_id,e.evidence_ids]))
  const evidence = new Set(expected.flatMap(e=>e.evidence_ids))
  const modes=previous?['indexed','previous']:mode==='compare'?['indexed','strict']:[mode]
  const clients = new Map()
  let baseline
  function assertResult(out) {
    assert.ok(!out.isError)
    const data=out.structuredContent
    assert.deepEqual(data,JSON.parse(out.content[0].text))
    assert.equal(data.coverage,'both_searched')
    assert.deepEqual(data.missing_source_ids,[])
    assert.deepEqual(data.conflicts,[])
    assert.equal(data.wiki.length,3)
    assert.equal(data.evidence.length,3)
    for (const hit of data.wiki) assert.deepEqual(hit.source_ids,wiki.get(hit.id))
    for (const hit of data.evidence) assert.ok(evidence.has(hit.id))
    baseline ??= data
    assert.deepEqual(data,baseline)
  }
  function newClient(which) {
    const client = new Client({name:'moonmem-recall-probe',version:'1'})
    const transport = new StdioClientTransport({command:process.execPath,args:[which==='previous'?resolve(previous):entry,'serve'],cwd:root,stderr:'pipe',
      env:{MOONSHOT_MEMORY_HOME:process.env.MOONSHOT_MEMORY_HOME,MOONSHOT_MEMORY_BINDING:binding.binding_id,
        MOONSHOT_MEMORY_TRACE:'1',MOONSHOT_MEMORY_STRICT_RECALL:which==='strict'?'1':'0'}})
    let stderr=''
    transport.stderr.setEncoding('utf8')
    transport.stderr.on('data',x=>stderr+=x)
    const traces=()=>stderr.split(/\r?\n/).filter(l=>l.startsWith('{"source":"moonmem.trace"'))
      .map(l=>JSON.parse(l)).filter(x=>x.op==='memory_recall')
    return {client,transport,traces,first:0,warm:[],reconcile:[],service:[]}
  }
  async function call(state,cold=false) {
    const start = performance.now()
    if(cold) await state.client.connect(state.transport)
    const out = await state.client.callTool({name:'memory_recall',arguments:{query}})
    const wall=performance.now()-start
    assertResult(out)
    const count=state.warm.length+(cold?1:2)
    for(let spin=0;state.traces().length<count && spin<20;spin++)await wait(25)
    const seen=state.traces()
    assert.equal(seen.length,count)
    if(cold)state.first=wall
    else{
      state.warm.push(wall)
      state.reconcile.push(seen.at(-1).phases.reconcile)
      state.service.push(seen.at(-1).phases.service)
    }
  }
  try{
    for(const key of modes){
      const state=newClient(key)
      clients.set(key,state)
      await call(state,true)
    }
    // Alternate modes on the same files and IDs instead of comparing two
    // independently generated corpora or always running one mode later.
    for(let i=0;i<samples;i++)for(const key of i%2===0?modes:[...modes].reverse())await call(clients.get(key))
    const report=Object.fromEntries([...clients].map(([key,v])=>[key,{
      first_with_mcp_ms:round(v.first),warm_p50_ms:round(percentile(v.warm,.5)),
      warm_p95_ms:round(percentile(v.warm,.95)),warm_reconcile_p50_ms:round(percentile(v.reconcile,.5)),
      warm_service_p50_ms:round(percentile(v.service,.5)),warm_samples_ms:v.warm.map(round)
    }]))
    // One post-write observation per tool, outside the repeated recall samples.
    const saved=await clients.get(modes[0]).client.callTool({name:'memory_handoff',arguments:{
      task_id:'bench',request_id:'bench',progress:'benchmark',next_action:'continue',
      evidence_ids:[expected[0].evidence_ids[0]]}})
    assert.ok(!saved.isError)
    for(const [name,args] of [
      ['memory_recall',{query}],
      ['memory_read',{ids:[expected[0].wiki_id]}],
      ['memory_resume',{task_id:'bench'}]
    ]){
      let reference
      for(const [key,state] of clients){
        const start=performance.now()
        const out=await state.client.callTool({name,arguments:args})
        report[key][name+'_once_ms']=round(performance.now()-start)
        assert.ok(!out.isError)
        const data=out.structuredContent
        assert.deepEqual(data,JSON.parse(out.content[0].text))
        if(name==='memory_recall')assertResult(out)
        if(name==='memory_read')assert.equal(data.records[0].id,expected[0].wiki_id)
        if(name==='memory_resume')assert.equal(data.handoffs[0].id,saved.structuredContent.handoff_id)
        reference ??= data
        assert.deepEqual(data,reference)
      }
    }
    console.log(JSON.stringify({size,samples,query,report}))
  }finally{
    for(const v of clients.values())await v.client.close()
  }
}

const dir = mkdtempSync(join(tmpdir(),'moonmem-recall-'))
try {
  process.env.MOONSHOT_MEMORY_HOME = join(dir,'home')
  if (previous || process.env.MOONSHOT_MEMORY_BENCH_MODE || process.env.MOONSHOT_MEMORY_BENCH_SIZES ||
      process.env.MOONSHOT_MEMORY_BENCH_SAMPLES) {
    for (const size of sizes) await measure(size,dir)
  } else {
    const { sessions } = await import('./session-cost.mjs')
    await sessions(dir,populate,query)
  }
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:3})
}
