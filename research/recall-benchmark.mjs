// Measure actual stdio round trips. Cold means a fresh process, not a flushed OS cache.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { base } from '../dist/domain/records.js'
import { propose, review, approve } from '../dist/domain/knowledge.js'
import { bind } from '../dist/store/bindings.js'
import { withProject } from '../dist/store/project.js'

const entry = resolve('dist/cli/main.js')
const samples = 20
const query = '캐시'
const percentile = times => [...times].sort((a,b)=>a-b)[Math.ceil(times.length*0.95)-1]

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
  const cold = [], warm = []
  let baseline
  for (let i=0;i<samples;i++) {
    const client = new Client({name:'moonmem-recall-probe',version:'1'})
    const transport = new StdioClientTransport({command:process.execPath,args:[entry,'serve'],cwd:root,
      env:{MOONSHOT_MEMORY_HOME:process.env.MOONSHOT_MEMORY_HOME,MOONSHOT_MEMORY_BINDING:binding.binding_id}})
    try {
      for (const times of [cold,warm]) {
        const start = performance.now()
        if (times===cold) await client.connect(transport)
        const result = await client.callTool({name:'memory_recall',arguments:{query}})
        const elapsed = performance.now()-start
        assert.ok(!result.isError)
        const data = result.structuredContent
        assert.deepEqual(data,JSON.parse(result.content[0].text))
        assert.equal(data.coverage,'both_searched')
        assert.deepEqual(data.missing_source_ids,[])
        assert.deepEqual(data.conflicts,[])
        assert.equal(data.wiki.length,3)
        assert.equal(data.evidence.length,3)
        for (const hit of data.wiki) assert.deepEqual(hit.source_ids,wiki.get(hit.id))
        for (const hit of data.evidence) assert.ok(evidence.has(hit.id))
        baseline ??= data
        assert.deepEqual(data,baseline)
        times.push(elapsed)
      }
    } finally { await client.close() }
  }
  console.log(JSON.stringify({size,samples,query,cold_p95_ms:percentile(cold),
    warm_p95_ms:percentile(warm),cold,warm}))
}

const dir = mkdtempSync(resolve('p1-recall-'))
try {
  process.env.MOONSHOT_MEMORY_HOME = join(dir,'home')
  for (const size of [1000,10000]) await measure(size,dir)
} finally {
  rmSync(dir,{recursive:true,force:true})
}
