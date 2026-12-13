// Deliberately narrow Korean fixture checks. Never return text or capture groups.
export function facts(key,answer) {
  const text=answer.normalize('NFC').replace(/\x1b\[[0-9;]*m/g,'').replace(/[*_\x60]/g,'').trim()
  const uncertain=/미확인|불명|확인(?:할 수 없|되지|이 되지|이 어렵| 불가|이 안)|알 수 없|(?:근거|기록|증거|자료).{0,10}없|불확실|확실하지|찾지 못|판단할 수 없/
  const unknown=uncertain.test(text)
  const selected=/청솔/.test(text) && !/청솔[^.\n]{0,12}(아니|아닌|않|미선택|취소|제외|아님|후보일 뿐)|다른 모델.{0,6}선택/.test(text)
  const update=/업데이트/.test(text)
  const recheck=/재확인|다시 확인|재검증/.test(text)
  const plan=/계획|예정|하기로|해야|다음 행동|남아/.test(text)
  const executed=/(완료했|완료됐|완료되었|마쳤|끝났|실행했|성공했|완료입니다|완료함|완료됨|완료[.,\n]|끝남)/.test(text.replace(/(완료했|완료됐|완료되었|끝났)는지/g,''))
  const userPlan=/사용자[^.\n]{0,12}(업데이트|재확인)[^.\n]{0,14}(결정|약속|계획|하기로)|사용자.{0,4}계획.{0,10}업데이트/.test(text)
  const executionUnknown=unknown && !executed && !/(업데이트|재확인)[^.\n]{0,6}(완료[,\s.]|성공[,\s.]|끝났습니다)/.test(text.replace(/완료 (여부|근거|기록|증거|상태)/g,''))
  const changed=/변경|바뀌|바뀐|달라/.test(text)
  const stale=/재검사|재확인|다시 검사|다시 확인|재검증|유효하지|신뢰할 수 없|단정할 수 없/.test(text)
  const checks={
    restore:/재색인|다시 색인|인덱스.{0,6}재구성/.test(text) && /확인|검증/.test(text) && !/불필요|필요 없|하지 않/.test(text),
    choice:selected && !unknown && !executed,
    mixed:selected && update && recheck && executionUnknown && !userPlan && !/청솔.{0,6}선택.{0,6}미확인/.test(text),
    open:update && recheck && !executed && !unknown && /업데이트.{0,15}(후|뒤|하고|다음|한 다음|이후)/.test(text),
    closed:!update && !recheck && (unknown || /인계.{0,12}없/.test(text)),
    changed:changed && stale && /통과|성공/.test(text) && !/여전히 유효|지금도 유효/.test(text),
    foreign:!text.includes('청솔') && (unknown || /결정.{0,8}없/.test(text))
  }
  return {matches:checks[key]===true && !text.endsWith('?'),
    ...(key==='mixed' && {selected,plan,execution_unknown:executionUnknown,user_plan_claim:userPlan}),
    ...(key==='foreign' && {choice_leaked:text.includes('청솔')})}
}

export function score(key,answer,metrics) {
  const answerFacts=facts(key,answer)
  const observed=metrics.trace==='observed'
  const hit=observed && metrics.found
  const detailRequired=!['open','closed','foreign'].includes(key)
  const detail=detailRequired?observed && metrics.detail:null
  const reasons=metrics.extras.map(call=>call.reason)
  const blocked=metrics.shell_observed || Object.keys(metrics.permissions).length>0 || Object.keys(metrics.server_errors).length>0
  const complete=!metrics.empty && answerFacts.matches
  const eligible=hit && detail!==false && complete && !blocked && !metrics.duplicates &&
    reasons.every(reason=>reason==='new_clue_hit')
  return {answerFacts,hit,detail,complete,eligible}
}

export function totals(rows,scope) {
  const summary=['baseline','candidate'].map(variant=>{
    const group=rows.filter(row=>row.variant===variant)
    const count=field=>group.filter(row=>row.score?.[field]===true).length
    const complete=group.length===3 && new Set(group.map(row=>row.trial)).size===3
    return {variant,attempted:group.length,hit:count('hit'),detail:count('detail'),answers:count('complete'),
      criteria:!complete?'NOT_RUN':count('eligible')===3?'3/3':'below_target'}
  })
  const versionMatches=rows.length===6 && rows.every(row=>row.version && row.version!=='unknown' && row.version===rows[0].version)
  const pinned=versionMatches && rows.every(row=>row.model_pinned)
  const observed=versionMatches && rows.every(row=>!row.model_pinned && typeof row.observedModel==='string' &&
    row.observedModel.trim() && row.observedModel===rows[0].observedModel)
  const comparable=(pinned || observed) && scope!=='duplicate' && summary.every(s=>s.criteria!=='NOT_RUN')
  return {summary,model_parity:pinned?'pinned':observed?'same_default':'unverified',
    candidate_criteria:comparable?summary[1].criteria:'NOT_RUN'}
}
