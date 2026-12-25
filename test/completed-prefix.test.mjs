import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {appendFileSync,linkSync} from 'node:fs'
import {readCompletedPrefix} from '../dist/adapters/sessions/completed-prefix.js'
import {readIncremental,readSource} from '../dist/adapters/sessions/read.js'
import {selectEvents} from '../dist/domain/session.js'
import {completed,fixture,lines,meta,response,stop} from './fixtures/session-adapters.mjs'

const codex=(type,message,id)=>({type:'event_msg',payload:{type,message,id}})
const claude=(cwd,role,content,uuid,end=false)=>({cwd,type:role,sessionId:'session',uuid,
  message:{role,content,...(end?{stop_reason:'end_turn'}:{})}})
function sample(host,root) {
  return host==='codex'?{
    done:[meta(root),codex('task_started'),codex('user_message','질문','u'),codex('agent_message','답변','a'),stop],
    open:[codex('task_started'),codex('user_message','진행 중','u2')]
  }:{
    done:[claude(root,'user','질문','u'),claude(root,'assistant','답변','a',true)],
    open:[claude(root,'user','진행 중','u2')]
  }
}

for (const host of ['codex','claude']) {
  test(host+' default import defers a completed turn while the next one is open',t=>{
    const {root,file}=fixture(t)
    const {done,open}=sample(host,root)
    const path=file('session.jsonl',lines([...done,...open]))
    const result=JSON.parse(execFileSync(process.execPath,[resolve('dist/cli/main.js'),'session','import',
      '--host',host,'--source',path,'--dry-run'],{cwd:root,encoding:'utf8'}))
    assert.equal(result.status,'held')
    assert.equal(result.reason,'INCOMPLETE_TURN')
  })

  test(host+' retains masking policy and excludes the unfinished body',async t=>{
    const {root,file,binding}=fixture(t)
    const {done,open}=sample(host,root)
    const path=file('live.jsonl',lines([...done,...open]).replace('질문','hello example@example.invalid')
      .replace('답변','password: hunter22').replace('진행 중','unfinished'))
    const result=await readCompletedPrefix(binding,host,path)
    assert.equal(result.report.masked,2)
    assert.equal(result.report.held,0)
    assert.ok(!JSON.stringify(result).includes('unfinished'))
    assert.deepEqual(selectEvents(binding.project_id,result.batch).events.map(e=>e.body),
      ['hello [email 1]','password: [password 1]'])
  })

  test(host+' restores the last LF, parser, duplicate state and append order',async t=>{
    const {root,file,binding}=fixture(t)
    const {done,open}=sample(host,root)
    const finish=host==='codex'?[codex('agent_message','두 번째','a2'),stop]:
      [claude(root,'assistant','두 번째','a2',true)]
    const next=host==='codex'?[codex('task_started'),codex('user_message','미완료','u3'),
      response({type:'function_call',call_id:'later',name:'check'})]:
      [claude(root,'user','미완료','u3'),claude(root,'assistant',[{type:'tool_use',id:'later',name:'check'}],'call')]
    const bytes=Buffer.from(lines([...done,{type:'ignored',data:'한'.repeat(24000)},...open,
      open.at(-1),...finish]).replaceAll('\n','\r\n'))
    const expected=await readSource(binding,host,file('reference.jsonl',bytes))
    const source=Buffer.concat([bytes,Buffer.from(lines([...next,open.at(-1)]))])
    const path=file('live.jsonl',source)
    let read=0
    const result=await readCompletedPrefix(binding,host,path,n=>{read+=n})
    assert.equal(read,source.length+bytes.length)
    assert.equal(result.metrics.read_bytes,read)
    assert.equal(result.partial,true)
    assert.equal(result.report.terminal_turn,false)
    assert.equal(result.report.events,4)
    assert.equal(result.report.duplicates,1)
    assert.equal(result.batch.cursor.position,bytes.length)
    assert.equal(result.batch.cursor.fingerprint,createHash('sha256').update(bytes.subarray(-4096)).digest('hex'))
    assert.deepEqual(result.batch,expected.batch)
    assert.deepEqual(result.parser,expected.parser)
    assert.equal(result.parser.finished,true)
    const delta=await readIncremental(binding,host,path,{cursor:result.batch.cursor,parser:result.parser,
      start:result.report.events,fileIdHash:result.fileIdHash})
    assert.equal(delta.metrics.mode,'incremental')
    assert.equal(delta.report.duplicates,1)
    assert.equal(delta.report.terminal_turn,false)
    assert.deepEqual(delta.batch.events.map(e=>e.role),['user','tool'])
  })

  test(host+' holds split UTF-8 until append and never advances past an open turn',async t=>{
    const {root,file,binding}=fixture(t)
    const {done,open}=sample(host,root)
    const bytes=Buffer.from(lines(done))
    const path=file('live.jsonl',bytes)
    const whole=await readCompletedPrefix(binding,host,path)
    assert.equal(whole.partial,false)
    assert.equal(whole.report.terminal_turn,true)
    const suffix=Buffer.from(lines(open)),cut=suffix.indexOf('진')+1
    appendFileSync(path,suffix.subarray(0,cut))
    const pending=await readCompletedPrefix(binding,host,path)
    assert.equal(pending.report.terminal_turn,false)
    assert.ok(pending.report.pending_bytes>0)
    assert.deepEqual(pending.batch,whole.batch)
    appendFileSync(path,suffix.subarray(cut))
    assert.deepEqual((await readCompletedPrefix(binding,host,path)).batch,whole.batch)
  })

  test(host+' validates the full file including complete rows beyond the cut',async t=>{
    const {root,file,binding,temp}=fixture(t)
    const {done,open}=sample(host,root)
    const read=suffix=>readCompletedPrefix(binding,host,file('bad.jsonl',Buffer.concat([
      Buffer.from(lines([...done,...open])),Buffer.from(suffix)])))
    await assert.rejects(read('{bad}\n'),{code:'INVALID_JSONL'})
    await assert.rejects(read([0xff,10]),{code:'INVALID_JSONL'})
    await assert.rejects(read(lines([{...open.at(-1),project_id:'other'}])),{code:'PROJECT_MISMATCH'})
    await assert.rejects(read(lines([host==='codex'?meta(root):{...open[0],sessionId:'other'}])),{code:'MIXED_SESSION'})
    await assert.rejects(read(lines([host==='codex'?{type:'turn_context',payload:{cwd:temp}}:
      claude(temp,'user','other','u4')])))
    await assert.rejects(read(lines([host==='codex'?codex('user_message','conflict','u'):
      claude(root,'user','conflict','u')])),{code:'EVENT_CONFLICT'})
    const path=file('linked.jsonl',lines(done))
    linkSync(path,resolve(temp,'alias.jsonl'))
    await assert.rejects(readCompletedPrefix(binding,host,path),{code:'UNSAFE_SOURCE'})
    await assert.rejects(readCompletedPrefix(binding,host,path+'.zst'),{code:'UNSUPPORTED_FORMAT'})
  })
}

test('Claude summaries, quoted or replayed replies and tool results cannot close the next turn',async t=>{
  const {root,file,binding}=fixture(t)
  const {done,open}=sample('claude',root)
  const child=file('child.jsonl',lines(done.map(row=>({...row,parentSessionId:'parent'}))))
  await assert.rejects(readCompletedPrefix(binding,'claude',child),{code:'PARENT_UNKNOWN'})
  for (const row of [done.at(-1),...['summary','quote','history','tool_result'].map(provenance=>
    ({...claude(root,'assistant','non-public','x',true),provenance})),
    claude(root,'assistant',[{type:'tool_result',tool_use_id:'x'}],'r',true)]) {
    const path=file('live.jsonl',lines([...done,...open,row]))
    const result=await readCompletedPrefix(binding,'claude',path)
    assert.equal(result.batch.cursor.position,Buffer.byteLength(lines(done)))
    assert.equal(result.report.terminal_turn,false)
  }
})

test('Codex rejects changed stream selection, missing completion and children',async t=>{
  const {root,file,binding}=fixture(t)
  const {done,open}=sample('codex',root)
  const read=rows=>readCompletedPrefix(binding,'codex',file('live.jsonl',lines(rows)))
  await assert.rejects(read([...done,completed({type:'UserMessage',id:'new',content:[{type:'text',text:'higher'}]})]),
    {code:'RECONCILE_REQUIRED'})
  await assert.rejects(read([meta(root),...open]),{code:'INCOMPLETE_TURN'})
  await assert.rejects(read([{...done[0],payload:{...done[0].payload,parent_session_id:'p'}},...done.slice(1)]),
    {code:'PARENT_UNKNOWN'})
})
