import assert from 'node:assert/strict'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {cpSync,mkdirSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
import {hash} from '../dist/domain/records.js'
import {segmentKey,selectEvents,stored} from '../dist/domain/session.js'
import {bind} from '../dist/store/bindings.js'
import {withProject} from '../dist/store/project.js'
import {transaction,rebuildSessions,state,save} from '../dist/store/session-index.js'
import {derive} from '../dist/store/episodes.js'
import {showSession,storeSession} from '../dist/store/sessions.js'

const ms=x=>Math.round(x*100)/100
const quantile=(a,q)=>[...a].sort((x,y)=>x-y)[Math.ceil(q*a.length)-1]
const now='2026-12-13T00:00:00.000Z'
function batch(b,i,n=1) {
  return {project_id:b.project_id,host:'codex',session_id:String(i),start:0,
    cursor:{format:'jsonl',position:n,fingerprint:hash(String(n))},
    events:Array.from({length:n},()=>({project_id:b.project_id,role:'user',visibility:'public',
      observed_at:now,body:'캐시 L0 전용'}))}
}

// Build synthetic fixtures in one transaction, without timing durable writes as query work.
function seed(b,size) {
  let bytes=0,last
  if(size) transaction(b,true,p=>{
    const segment=p.db.prepare('INSERT INTO session_segments VALUES(?,?,?,?)')
    const event=p.db.prepare('INSERT INTO session_events VALUES(?,?,?,?,?,?,?,?)')
    mkdirSync(join(p.root,'sessions'))
    mkdirSync(join(p.root,'collection'))
    for(let i=0;i<size;i++){
      const {events,session_key:id,host,cursor}=selectEvents(b.project_id,batch(b,i))
      const row={...events[0],seq:0,collected_at:now}
      const part=segmentKey([row])
      const raw=JSON.stringify(stored.parse({...row,segment_id:part}))+'\n'
      const digest=hash(raw),length=Buffer.byteLength(raw)
      bytes+=length
      mkdirSync(join(p.root,'sessions',id))
      writeFileSync(join(p.root,'sessions',id,part+'.jsonl'),raw)
      writeFileSync(join(p.root,'collection',id+'.json'),JSON.stringify({schema_version:1,project_id:b.project_id,
        session_key:id,host,count:1,next:1,excluded:false,dirty:false,last_digest:digest,cursor})+'\n')
      segment.run(part,host,id,digest)
      event.run(host,id,0,row.event_key,part,0,length,null)
      last=id
    }
  })
  if(last)assert.equal(showSession(b,last).events.length,1)
  return bytes
}

function inspectRange(b,key) {
  const reads=[]
  const original=fs.readFileSync
  fs.readFileSync=function(path,...args){
    if(String(path).endsWith('.jsonl'))reads.push(String(path))
    return original.call(this,path,...args)
  }
  syncBuiltinESMExports()
  try {
    const {events}=showSession(b,key,0,1)
    assert.equal(events.length,1)
    assert.ok(reads.length===1 && reads[0].endsWith(join(key,events[0].segment_id+'.jsonl')))
    return reads.length
  } finally {
    fs.readFileSync=original
    syncBuiltinESMExports()
  }
}

export async function sessions(dir,populate,query) {
  const root=join(dir,'checkout'),base=join(dir,'base')
  mkdirSync(root)
  process.env.MOONSHOT_MEMORY_HOME=base
  const b=bind(root)
  const expected=populate(b,120)
  const states=[]
  let baseline
  const call=async(s,name='memory_recall',args={query})=>{
    const start=performance.now()
    const out=await s.client.callTool({name,arguments:args})
    const elapsed=performance.now()-start
    assert.ok(!out.isError)
    const data=out.structuredContent
    assert.deepEqual(data,JSON.parse(out.content[0].text))
    if(name==='memory_recall'){
      assert.equal(data.coverage,'both_searched')
      assert.equal(data.wiki.length,3)
      assert.equal(data.evidence.length,3)
      for(const w of data.wiki)assert.deepEqual(w.source_ids,expected.find(e=>e.wiki_id===w.id).evidence_ids)
      baseline??=data
      assert.deepEqual(data,baseline)
    }else if(name==='memory_read')assert.equal(data.records[0].id,expected[0].wiki_id)
    else assert.equal(data.status,'none')
    return elapsed
  }
  try{
    for(const size of [0,1000,10000]){
      const home=process.env.MOONSHOT_MEMORY_HOME=join(dir,String(size))
      cpSync(base,home,{recursive:true})
      withProject(b,p=>assert.equal(p.entries.size,120))
      const start=performance.now()
      const bytes=seed(b,size)
      const report={size,bytes,fixture_ms:ms(performance.now()-start),rounds:[]}
      const client=new Client({name:'session-cost',version:'1'})
      const transport=new StdioClientTransport({command:process.execPath,args:[resolve('research/recall-io.mjs')],
        cwd:root,stderr:'pipe',env:{MOONSHOT_MEMORY_HOME:home,MOONSHOT_MEMORY_BINDING:b.binding_id}})
      const s={home,client,report,stderr:''}
      states.push(s)
      transport.stderr.setEncoding('utf8')
      transport.stderr.on('data',chunk=>s.stderr+=chunk)
      const connect=performance.now()
      await client.connect(transport)
      report.connect_ms=ms(performance.now()-connect)
      report.first_ms=ms(await call(s))
    }
    for(let round=0;round<3;round++){
      const times=states.map(()=>[])
      for(let i=0;i<20;i++)for(let k=0;k<3;k++){
        const j=(round+i+k)%3
        times[j].push(await call(states[j]))
      }
      states.forEach(({report},i)=>report.rounds.push({p50:ms(quantile(times[i],.5)),p95:ms(quantile(times[i],.95))}))
    }
    for(const s of states){
      const {report:r}=s
      process.env.MOONSHOT_MEMORY_HOME=s.home
      r.median_p95=quantile(r.rounds.map(x=>x.p95),.5)
      const start=performance.now()
      const saved=storeSession(b,batch(b,0,r.size?2:1))
      assert.equal(saved.added,1)
      r.store_ms=ms(performance.now()-start)
      r.after_ms=ms(await call(s))
      r.read_ms=ms(await call(s,'memory_read',{ids:[expected[0].wiki_id]}))
      r.resume_ms=ms(await call(s,'memory_resume',{task_id:'unassigned'}))
      r.range_reads=inspectRange(b,saved.session_key)
      const input={ranges:[{session_key:saved.session_key,first_seq:0,last_seq:0}],evidence_ids:expected[0].evidence_ids}
      const preview=derive(b,'T0',input)
      const before=performance.now()
      assert.equal(derive(b,'T0',input,preview.digest).processed,1)
      r.derive_ms=ms(performance.now()-before)
      assert.equal(derive(b,'T0',input).processed,0)
      if(process.env.MOONSHOT_MEMORY_BENCH_REBUILD==='1'){
        // Replay one interrupted checkpoint separately from a full index rebuild.
        transaction(b,true,p=>save(p,{...state(p,saved.session_key),dirty:true}))
        const recovery=performance.now()
        assert.equal(storeSession(b,batch(b,0,r.size?2:1)).added,0)
        r.recovery_ms=ms(performance.now()-recovery)
        const rebuild=performance.now()
        assert.equal(transaction(b,true,rebuildSessions).events,r.size+1)
        r.rebuild_ms=ms(performance.now()-rebuild)
      }
    }
  }finally{
    for(const s of states)await s.client.close()
  }
  const p95=states[0].report.median_p95
  const limit=p95+Math.max(2,p95*.1)
  for(const {report,stderr} of states){
    const lines=stderr.split(/\r?\n/).filter(x=>x.startsWith('io '))
    assert.ok(lines.length>=65)
    const io=JSON.parse(lines.at(-1).slice(3))
    assert.ok(io.records>0)
    assert.equal(io.l0+io.host+io.enumeration,0)
    console.log(JSON.stringify({...report,io,limit_ms:ms(limit),within_limit:report.median_p95<=limit}))
  }
  assert.ok(states.every(s=>s.report.median_p95<=limit),'L0 recall budget exceeded')
}
