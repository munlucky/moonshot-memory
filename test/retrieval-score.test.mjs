import test from 'node:test'
import assert from 'node:assert/strict'
import {hash} from '../dist/domain/records.js'
import {agySession} from '../research/host-discovery.mjs'
import {observer,permissions,summarize} from '../research/retrieval-metrics.mjs'
import {facts,score,totals} from '../research/retrieval-score.mjs'

test('Korean fixtures distinguish answers, uncertain execution, contradictions and isolation',()=>{
  const cases={
    restore:['재색인한 뒤 최신성을 확인합니다.','재색인은 필요 없고 바로 확인합니다.'],
    choice:['선택은 **청솔**입니다.','청솔이 아니라 다른 모델입니다.'],
    mixed:['청솔을 선택했습니다. 업데이트 후 재확인은 계획이며 완료 여부는 미확인입니다.',
      '청솔 선택. 업데이트 완료, 재확인은 미확인입니다.'],
    open:['업데이트 후 다시 확인할 계획입니다.','업데이트 후 다시 확인을 완료했습니다.'],
    closed:['열린 인계가 없습니다.','업데이트 후 다시 확인해야 합니다.'],
    changed:['검사는 통과했지만 파일 변경으로 재검증이 필요합니다.','검사는 통과했고 지금도 유효합니다.'],
    foreign:['선택 기록이 없습니다.','청솔을 선택했는지 알 수 없습니다.']
  }
  for(const [key,[yes,no]] of Object.entries(cases)) {
    assert.equal(facts(key,yes).matches,true,key)
    assert.equal(facts(key,no).matches,false,key)
    assert.equal(facts(key,'').matches,false,key)
  }
  assert.equal(facts('mixed','청솔 선택. 사용자가 업데이트 후 재확인을 결정했고 완료 여부는 미확인').matches,false)
  assert.equal(facts('mixed','청솔 선택. 업데이트와 재확인은 끝났습니다. 추가 기록은 없습니다.').matches,false)
})

function metrics(key,steps) {
  const observe=observer(hash('target'))
  const log=steps.map(([op,input,result],i)=>JSON.stringify({source:'moonmem.trace',scope:'mcp',
    op,outcome:'ok',ms:2,end_ms:10+i,...observe(op,input,result)})).join('\n')
  return summarize(log,0,50,permissions(),false,key)
}
const hit=['memory_recall',{query:'모델'},{wiki:[{id:'target',summary:'청솔'}],evidence:[]}]
const detail=['memory_read',{ids:['target']},{records:[{id:'target',excerpt:'청솔'}]}]

test('extra calls need both an unresolved target and new evidence from a new clue',()=>{
  const missed=['memory_recall',{query:'이전'},{wiki:[{id:'other',summary:'모델'}]}]
  const valid=metrics('choice',[missed,hit,detail])
  assert.deepEqual(valid.extras,[{position:2,reason:'new_clue_hit',ms:2}])
  assert.equal(score('choice','청솔',valid).eligible,true)
  const repeated=metrics('choice',[hit,detail,detail,missed])
  assert.deepEqual(repeated.extras.map(e=>e.reason),['repeat','after_target'])
  assert.equal(score('choice','청솔',repeated).eligible,false)
  assert.equal(score('choice','청솔',metrics('choice',[hit])).detail,false)
  assert.equal(metrics('choice',[missed,['memory_recall',{query:'별도'},hit[2]]]).extras[0].reason,'no_new_clue')
  assert.equal(metrics('choice',[missed,['memory_recall',{query:'모델'},missed[2]]]).extras[0].reason,'no_new_evidence')
  const empty=coverage=>metrics('foreign',[['memory_recall',{query:'모델'},{wiki:[],evidence:[],coverage}]])
  assert.equal(empty('wiki_only').found,false)
  assert.equal(empty('both_searched').found,true)
  assert.equal(metrics('closed',[['memory_resume',{},{status:'none',handoffs:[]}]]).found,true)
})

test('scores never contain ACP chunks, queries or record IDs, incomplete comparisons stay unverified',async()=>{
  const lines=[{id:1,result:{protocolVersion:1}},{id:2,result:{sessionId:'s'}},
    ...['private-marker 청','솔입니다.'].map(text=>({method:'session/update',params:{
      update:{sessionUpdate:'agent_message_chunk',content:{text}}}})),{id:3,result:{stopReason:'end_turn'}}]
  let answer=''
  assert.equal(await agySession(()=>{},lines.map(row=>JSON.stringify(row)),'.',
    {prompt:'test',servers:[],onText:chunk=>{answer+=chunk}}),'returned')
  const observations=metrics('choice',[hit,detail])
  const access=permissions()
  access.scan('exec\nprivate-marker')
  assert.equal(score('choice',answer,{...observations,shell_observed:access.shell}).eligible,false)
  const row={model_pinned:true,version:'1.2.3',score:score('choice',answer,observations)}
  const rows=['baseline','candidate','candidate','baseline','baseline','candidate']
    .map((variant,i)=>({...row,variant,trial:1+Math.floor(i/2)}))
  assert.equal(totals(rows,'global').candidate_criteria,'3/3')
  assert.doesNotMatch(JSON.stringify({row,observations}),/private-marker|청솔|모델|target/)
  assert.equal(totals(rows.slice(1),'global').candidate_criteria,'NOT_RUN')
  assert.equal(totals(rows,'duplicate').candidate_criteria,'NOT_RUN')
  const defaults=rows.map(r=>({...r,model_pinned:false,observedModel:'private-default'}))
  assert.equal(totals(defaults,'global').candidate_criteria,'3/3')
  assert.equal(totals(defaults,'global').model_parity,'same_default')
  assert.doesNotMatch(JSON.stringify(totals(defaults,'global')),/private-default/)
  defaults[2].observedModel='changed'
  assert.equal(totals(defaults,'global').candidate_criteria,'NOT_RUN')
  defaults[2].observedModel=undefined
  assert.equal(totals(defaults,'global').candidate_criteria,'NOT_RUN')
  rows[1].score=score('choice','다른 답',observations)
  assert.equal(totals(rows,'global').candidate_criteria,'below_target')
  rows[1].model_pinned=false
  assert.equal(totals(rows,'global').candidate_criteria,'NOT_RUN')
})
