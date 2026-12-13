import {hash} from '../dist/domain/records.js'
import {failures} from '../dist/diagnostics/timing.js'

// One observer per disposable MCP server. Never persist argument keys or hashes.
export function observer(expected) {
  const seen=new Set()
  const records=new Set(),terms=new Set(),used=new Set()
  const words=text=>String(text??'').normalize('NFC').toLowerCase().match(/[가-힣a-z0-9]{2,}/g)??[]
  const matches=rows=>rows?.some(row=>hash(row.id)===expected)??false
  return (op,input,result)=>{
    const key=hash(op+JSON.stringify(Object.entries(input).sort(([a],[b])=>a.localeCompare(b))))
    const duplicate=seen.has(key)
    seen.add(key)
    const hit=op==='memory_recall'?matches(result?.wiki)||matches(result?.evidence):
      op==='memory_resume' && matches(result?.handoffs)
    const query=words(input.query)
    const clue=query.some(word=>terms.has(word) && !used.has(word))
    for (const word of query) used.add(word)
    let fresh=false
    for (const rows of [result?.wiki,result?.evidence,result?.records,result?.handoffs]) {
      for (const row of rows??[]) {
        const key=hash((op==='memory_read'?'detail':'summary')+row.id)
        if (!records.has(key)) fresh=true
        records.add(key)
        for (const word of words((row.summary??'')+' '+(row.excerpt??''))) terms.add(word)
      }
    }
    const empty=op==='memory_resume'?result?.status==='none' && result.handoffs.length===0:
      op==='memory_recall' && result?.coverage==='both_searched' && !result.wiki.length && !result.evidence.length
    return {hit,duplicate,detail:op==='memory_read' && matches(result?.records),empty,clue,fresh}
  }
}

export function permissionKind(title) {
  if (/memory_read\b/i.test(title)) return 'read'
  if (/memory_recall\b/i.test(title)) return 'recall'
  if (/memory_resume\b/i.test(title)) return 'resume'
  if (/memory_(handoff|propose)\b/i.test(title)) return 'write'
  if (/shell|terminal|bash|execute_command/i.test(title)) return 'shell'
  if (/directory|file/i.test(title)) return 'file'
  return 'other'
}

export function permissions() {
  const counts={}
  return {
    counts,
    shell:false,
    record(title,result) {
      if (!['allowed','denied','cancelled','pending'].includes(result)) return
      const key=permissionKind(title)+'_'+result
      counts[key]=(counts[key]??0)+1
    },
    // Free text is a host signal only. Never infer approval from a successful call.
    scan(text) {
      for (const line of text.split(/\r?\n/)) {
        if (/^exec$|^(?:tool|calling tool)[: ]+.*(?:shell|bash|execute_command)\b/i.test(line.trim())) this.shell=true
        const match=line.match(/permission (granted|allowed|denied|rejected|pending)|(?:memory_\w+|shell).*?(denied|rejected|거부)/i)
        if (!match) continue
        const state=(match[1]??match[2]).toLowerCase()
        this.record(line,['granted','allowed'].includes(state)?'allowed':state==='pending'?'pending':'denied')
      }
    }
  }
}

export function summarize(log,start,end,access,empty,key) {
  const calls=[],errors={},operations={}
  let discovered=false,invalid=false
  for (const line of log.split('\n').filter(Boolean)) {
    let row
    try {row=JSON.parse(line)} catch {invalid=true;continue}
    if (row?.source!=='moonmem.trace' || row.scope!=='mcp') continue
    if (row.op==='tools/list') {discovered=true;continue}
    if (!Number.isFinite(row.ms) || row.ms<0 || !Number.isFinite(row.end_ms) ||
        row.end_ms<start || row.end_ms>end) {invalid=true;continue}
    const op=['memory_recall','memory_read','memory_resume','memory_handoff','memory_propose'].includes(row.op)?row.op:'unknown'
    operations[op]=(operations[op]??0)+1
    if (row.outcome==='error') {
      const reason=failures.includes(row.failure)?row.failure:'unknown'
      errors[reason]=(errors[reason]??0)+1
    }
    calls.push(row)
  }
  calls.sort((a,b)=>a.end_ms-b.end_ms)
  const index=calls.findIndex(r=>r.hit===true && r.outcome==='ok')
  const hit=calls[index]?.end_ms
  const first=['open','closed'].includes(key)?'memory_resume':'memory_recall'
  const negative=['closed','foreign'].includes(key)
  const extras=[]
  let found=false,detail=false
  for (const [i,row] of calls.entries()) {
    const ok=row.outcome==='ok'
    const target=ok && row.op===first && (negative?row.empty===true:row.hit===true)
    const requiredRead=first==='memory_recall' && !negative && found && !detail &&
      row.op==='memory_read' && ok && row.detail===true
    if (i===0 ? row.op!==first : !requiredRead) {
      const reason=!ok?'server_error':row.duplicate?'repeat':
        row.op==='memory_handoff'||row.op==='memory_propose'?'write':
        found && (key!=='mixed'||row.op!=='memory_recall')?'after_target':
        row.op!=='memory_recall'?'unexpected_tool':!row.clue?'no_new_clue':
        !row.fresh?'no_new_evidence':target && !found?'new_clue_hit':'review'
      extras.push({position:i+1,reason,ms:row.ms})
    }
    found ||= target
    detail ||= requiredRead
  }
  return {
    found,detail,extras,
    trace:invalid?'incomplete':discovered||calls.length?'observed':'unobserved',
    permissions:access.counts,shell_observed:access.shell,empty,operations,server_errors:errors,
    calls:calls.length,duplicates:calls.filter(r=>r.duplicate===true).length,
    details:calls.filter(r=>r.detail===true).length,
    through_hit:index<0?null:index+1,after_hit:index<0?null:calls.length-index-1,
    first_hit_ms:index<0?null:hit-start,after_hit_ms:index<0?null:end-hit,
    total_ms:end-start,server_ms:Math.round(calls.reduce((sum,row)=>sum+row.ms,0)*1000)/1000
  }
}
