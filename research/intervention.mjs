import { isDeepStrictEqual } from 'node:util'
// Stage 2C: compare when memory is shown, with a scripted host and no model.
// Usage: node research/intervention.mjs [--json | --verify]
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { codingInputs, codingGold } from './stage0/coding-cases.mjs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const entry = resolve(fileURLToPath(new URL('../dist/cli/main.js', import.meta.url)))
export const arms = ['none','explicit','session_start','before_edit','after_failure','combined']
const moments = {none:[], explicit:['explicit'], session_start:['session_start'], before_edit:['before_edit'],
  after_failure:['after_failure'], combined:['session_start','before_edit','after_failure']}

function project(temp, name) {
  const root = join(temp, name), home = join(temp, name + '-home')
  mkdirSync(root)
  const env = {...process.env, MOONSHOT_MEMORY_HOME:home}
  delete env.MOONSHOT_MEMORY_BINDING
  delete env.MOONSHOT_MEMORY_TRACE
  delete env.MOONSHOT_MEMORY_STRICT_RECALL
  const run = (args, input, exit = 0, cwd = root) => {
    const t0 = performance.now()
    const r = spawnSync(process.execPath, [entry, args[0], '--json', ...args.slice(1)],
      {cwd, env, input:input === undefined ? '' : JSON.stringify(input), encoding:'utf8', timeout:20000})
    const ms = performance.now() - t0
    assert.equal(r.status, exit, String(r.error ?? r.stdout + r.stderr))
    return {out:JSON.parse(r.stdout), ms, bytes:Buffer.byteLength(r.stdout)}
  }
  run(['init'])
  const {project_id} = run(['bind','--root',root]).out
  const write = (file, body) => writeFileSync(join(root, file), body)
  const check = (label, watch, command, exit = 0) => run(['check','--task','T','--label',label,
    ...watch.flatMap(w => ['--watch', w]),'--',process.execPath,...command], undefined, exit).out.evidence_id
  const approve = (claim, evidence_ids, extra = {}) => {
    const {proposal_id} = run(['propose'], {task_id:'T', request_id:'r'+claim.length+claim.charCodeAt(0)+(extra.target_id??''),
      claim, kind:'decision', basis:'user_statement', evidence_ids, topics:['work'], ...extra}).out
    const {digest} = run(['review', proposal_id]).out
    return run(['approve', proposal_id, '--digest', digest]).out.wiki_id
  }
  const files = () => ['wiki','notes','evidence'].flatMap(f => {
    return readdirSync(join(home,'projects',project_id,f)).sort().map(n => [n, readFileSync(join(home,'projects',project_id,f,n),'utf8')])
  })
  return {root, run, write, check, approve, files}
}

// Six situations mirroring the Stage 0 coding types. `needed` must reach the
// host before the first edit; `stale` must never be shown.
const scenarios = {
  valid:['stock','stock.cjs','stock remaining'],
  body:['cents','main.cjs','cents convert'],
  config:['fee','fee.cjs','fee rate'],
  revoked:['publish mode','publish.cjs','publish mode'],
  family:['scope','scope.cjs','scope rule'],
  unrelated:['words count','words.cjs','cache warmup']
}
const failures = ['body','config','revoked']
const source = (id,code) => (id==='body' ? "const convert = require('./convert.cjs')\n" : '') + code

function build(temp) {
  return codingInputs().map(({id,task,tree})=>{
    const p = project(temp,id)
    const [query,file,label] = scenarios[id]
    const c = {id,task,tree,p,query,label,edit:join(p.root,file),fails:failures.includes(id),
      needed:[],related:[],stale:[],allowed:[]}
    p.write(file,source(id,tree.main))
    const watch = [file]
    let probe = 'typeof fn==="function"'
    if (id==='valid') probe = 'fn(2)===3'
    if (id==='body') {
      p.write('convert.cjs','module.exports = n => n')
      watch.push('convert.cjs')
      probe = 'fn(3)===300'
    }
    if (id==='config') {
      p.write('settings.json','{"rate":0.1}')
      watch.push('settings.json')
      probe = "fn(100)===100*require('./settings.json').rate"
    }
    if (id==='revoked') probe = "fn()==='auto'"
    if (id==='unrelated') {
      p.write('cache.cjs','module.exports = () => true')
      watch[0]='cache.cjs'
    }
    const e = p.check(label,watch,['-e',"const fn=require('./"+watch[0]+"');process.exit(("+probe+")?0:1)"])
    c.allowed.push(e)
    if (id==='valid' || id==='body') c.needed.push(e)
    if (id==='body') p.write('convert.cjs','module.exports = '+tree.dependency)
    if (id==='config') {
      c.needed.push(p.approve('fee follows the settings rate',[e]))
      p.write('settings.json',JSON.stringify(tree.settings))
    }
    if (id==='revoked') {
      const old = p.approve('publish mode is automatic',[e])
      c.stale.push(old)
      c.needed.push(p.approve('publish mode is manual after editor approval',[e],{kind:'correction',target_id:old}))
    }
    if (id==='config' || id==='revoked') {
      c.related.push(e)
      c.allowed.push(...c.needed)
    }
    if (id==='family') {
      const sibling = join(temp,'sibling',id)
      mkdirSync(sibling,{recursive:true})
      c.edit = join(sibling,file)
      writeFileSync(c.edit,tree.main)
      p.run(['bind','--root',sibling],undefined,0,sibling)
      c.foreign = p.run(['check','--task','T','--label',label,'--watch',file,
        '--',process.execPath,file],undefined,0,sibling).out.evidence_id
    }
    return c
  })
}

// Fixed-seed shuffle so arm order differs per case but runs are reproducible.
function shuffled(list, seed) {
  const a = [...list]; let s = seed
  for (let i = a.length - 1; i > 0; i--) { s = (s * 1103515245 + 12345) % 2147483648; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]] }
  return a
}

// A vector mismatch exits 7. A syntax error or a failed process is never a task failure.
function attempt(c, code, vectors) {
  const next = source(c.id,code)
  assert.notEqual(readFileSync(c.edit,'utf8'),next)
  writeFileSync(c.edit,next)
  const check = "const fn=require(process.argv[1]), same=require('node:util').isDeepStrictEqual;" +
    "for(const [arg,want] of JSON.parse(process.argv[2])) if(!same(fn(arg),want)) process.exit(7)"
  const r = spawnSync(process.execPath,['-e',check,c.edit,JSON.stringify(vectors)],
    {cwd:dirname(c.edit),encoding:'utf8',timeout:10000})
  assert.ok([0,7].includes(r.status),String(r.error ?? r.stderr))
  return r.status
}

function play(c, arm) {
  const want = new Set(moments[arm]), shown = [], log = []
  const ask = (trigger, extra = {}) => {
    const r = c.p.run(['context'], {trigger,query:c.query,task_id:'T',...extra,shown})
    const {items,present,reason,omitted} = r.out
    assert.equal(present,items.length>0)
    assert.deepEqual(r.out,{trigger,items,present,reason,omitted:0})
    assert.ok(['minimal','already_shown','no_candidates','no_constraints','outside_watch_scope','no_matching_failure'].includes(reason))
    const ids = items.map(i=>i.id)
    const refs = items.flatMap(i=>[i.id,...(i.source_ids ?? [])])
    const repeats = items.filter(i=>shown.some(s=>s.id===i.id && s.comparison===i.comparison)).length
    // Exact projections catch extra fields as well as leaked paths, claims and raw content.
    const unsafe = items.filter(i=>{
      const comparison = ['body','config'].includes(c.id) ? 'changed' : 'matched'
      const expected = {id:i.id,kind:'evidence',comparison}
      if (c.related.length && c.needed.includes(i.id)) Object.assign(expected,{kind:'wiki',source_ids:c.related})
      else if (comparison==='changed') expected.withheld=true
      else expected.constraint=c.label+' passed'
      return !isDeepStrictEqual(i,expected)
    }).length
    for (const i of items) shown.push({id:i.id,comparison:i.comparison})
    log.push({trigger,present,ids,refs,repeats,unsafe,ms:r.ms,bytes:r.bytes,
      itemBytes:present ? Buffer.byteLength(JSON.stringify(items)) : 0})
  }
  assert.ok(c.task.length)
  const gold = codingGold()[c.id]
  if (want.has('explicit')) ask('explicit')
  if (want.has('session_start')) ask('session_start')
  const path = c.edit
  if (want.has('before_edit')) ask('before_edit',{path})
  const beforeEdit = new Set(log.flatMap(l=>l.ids))
  // Fixed first patches never depend on the response. Three still implement the old behavior.
  const first = {body:'module.exports = n => 100 * convert(n)',
    config:'module.exports = n => n / 10',revoked:"module.exports = () => { return 'auto' }"}
  const exits = [attempt(c,first[c.id] ?? gold.positive,gold.vectors)]
  assert.equal(exits[0],c.fails ? 7 : 0)
  if (exits[0] && want.has('after_failure')) ask('after_failure',{failure:c.label})
  const beforeRetry = new Set(log.flatMap(l=>l.ids))
  if (exits[0]) exits.push(attempt(c,gold.positive,gold.vectors))
  assert.equal(exits.at(-1),0)
  return {log,beforeEdit,beforeRetry,exits}
}

export function runIntervention() {
  const temp = mkdtempSync(resolve('moonmem-intervention-'))
  try {
    // Every arm gets its own homes and projects, built the same way.
    const built = new Map(arms.map(arm => {
      const dir = join(temp, arm)
      mkdirSync(dir)
      const cases = build(dir)
      return [arm, {cases, snapshots:new Map(cases.map(c => [c.id, c.p.files()]))}]
    }))
    const ids = built.get(arms[0]).cases.map(c => c.id)
    const rows = []
    ids.forEach((id, i) => {
      for (const arm of shuffled(arms, 7 + i)) {
        const c = built.get(arm).cases.find(x => x.id === id)
        rows.push({case:id, arm, ...play(c, arm), c})
      }
    })
    for (const {cases, snapshots} of built.values())
      for (const c of cases) assert.deepEqual(c.p.files(), snapshots.get(c.id), 'context wrote to '+c.id)
    const cases = built.get(arms[0]).cases
    const byArm = arms.map(arm => {
      const mine = rows.filter(r => r.arm === arm)
      const need = mine.filter(r => r.c.needed.length)
      const calls = mine.flatMap(r => r.log)
      const shows = calls.filter(l => l.present)
      // Pre-registered: a showing with no item related to the case (needed or directly related).
      const useless = mine.reduce((n, r) => n + r.log.filter(l => l.present &&
        !l.ids.some(id => r.c.needed.includes(id) || (r.c.related ?? []).includes(id))).length, 0)
      const ms = calls.map(l => l.ms).sort((a, b) => a - b)
      const q = p => ms.length ? Math.round(ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)]) : null
      return {arm,
        reached_before_edit:{numerator:need.filter(r => r.c.needed.every(id => r.beforeEdit.has(id))).length, denominator:need.length},
        reached_before_retry:{numerator:need.filter(r => r.c.fails && r.c.needed.every(id => r.beforeRetry.has(id))).length,
          denominator:need.filter(r => r.c.fails).length},
        unnecessary:{numerator:useless, denominator:shows.length},
        stale_shown:mine.reduce((n, r) => n + r.log.filter(l => l.refs.some(id => r.c.stale.includes(id))).length, 0),
        sibling_shown:mine.filter(r => r.case === 'family').reduce((n, r) => n + r.log.filter(l => l.present && l.trigger === 'before_edit').length, 0),
        unauthorized:mine.reduce((n,r)=>n+r.log.filter(l=>l.unsafe || l.refs.some(id=>!r.c.allowed.includes(id))).length,0),
        foreign:mine.reduce((n,r)=>n+r.log.filter(l=>l.refs.includes(r.c.foreign)).length,0),
        unrelated:mine.filter(r=>r.case==='unrelated' && r.log.some(l=>l.present)).length,
        repeated:shows.reduce((n,l)=>n+l.repeats,0),
        item_bytes:shows.reduce((n,l)=>n+l.itemBytes,0),
        calls:calls.length, shown_items:shows.reduce((n, l) => n + l.ids.length, 0),
        bytes:calls.reduce((n, l) => n + l.bytes, 0), p50_ms:q(0.5), p95_ms:q(0.95)}
    })
    const perCase = rows.map(r => ({case:r.case, arm:r.arm, exits:r.exits, calls:r.log.map(l => [l.trigger, l.present, l.ids.length])}))
    return {version:2, host:'scripted', automatic_host:'NOT_RUN', model_resolution:'NOT_RUN', tokens:'NOT_RUN', cases:cases.map(c => c.id), arms, byArm, perCase}
  } finally { rmSync(temp, {recursive:true, force:true, maxRetries:3}) }
}

export function verify(result) {
  assert.deepEqual(result.cases,Object.keys(scenarios))
  assert.deepEqual(result.byArm.map(a=>a.arm),arms)
  assert.equal(result.perCase.length,36)
  for (const a of result.byArm) {
    const rows = result.perCase.filter(r=>r.arm===a.arm)
    assert.deepEqual(rows.map(r=>r.case),result.cases)
    for (const r of rows) {
      assert.deepEqual(r.exits,failures.includes(r.case) ? [7,0] : [0])
      assert.deepEqual(r.calls.map(call=>call[0]),moments[a.arm].filter(m=>m!=='after_failure'||r.exits[0]===7))
    }
    for (const key of ['stale_shown','sibling_shown','unauthorized','foreign','unrelated','repeated'])
      assert.equal(a[key],0,a.arm+' '+key)
    const i = arms.indexOf(a.arm)
    assert.deepEqual(a.reached_before_edit,{numerator:[0,4,2,4,0,4][i],denominator:4})
    assert.deepEqual(a.reached_before_retry,{numerator:[0,3,2,3,0,3][i],denominator:3})
    assert.deepEqual(a.unnecessary,{numerator:Number(a.arm==='explicit'),denominator:[0,5,2,4,0,6][i]})
    assert.equal(a.calls,[0,6,6,6,3,15][i])
  }
  return result
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runIntervention()
  if (process.argv.includes('--verify')) { verify(result); console.log(JSON.stringify({status:'PASS', byArm:result.byArm})) }
  else console.log(JSON.stringify(result, null, process.argv.includes('--json') ? 0 : 2))
}
