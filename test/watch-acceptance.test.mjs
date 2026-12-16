import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, input } from './fixtures/project.mjs'

const entry = "const fee = require('./fee.cjs'); process.exit(fee(5) === 10 ? 0 : 7)"
const fee = "module.exports = require('./multiply.cjs')"
const multiply = "const rate = require('./rate.json'); module.exports = n => n * rate"
const files = {'main.cjs':entry,'fee.cjs':fee,'multiply.cjs':multiply,'rate.json':'2'}
const rate = {'rate.json':'3'}
const cases = [
  {name:'json', edit:rate, exit:7, expected:'changed'},
  {name:'deep', edit:{'multiply.cjs':multiply+' + 1'}, exit:7, expected:'changed'},
  {name:'comment', edit:{'multiply.cjs':multiply+' // units'}, exit:0, expected:'changed'},
  {name:'unrelated', initial:{'other.json':'2'}, edit:{'other.json':'3'}, exit:0, expected:'matched'},
  {name:'delete', edit:{'rate.json':null}, exit:1, expected:'changed'},
  {name:'restore', edit:{'rate.json':'2'}, exit:0, expected:'matched'},
  {name:'dynamic', initial:{'multiply.cjs':"const path = './rate.json'; module.exports = n => n * require(path)"},
    edit:rate, exit:7, expected:'unknown'},
  {name:'cycle', initial:{'multiply.cjs':"require('./fee.cjs'); "+multiply}, edit:rate, exit:7, expected:'changed'},
  {name:'failed', initial:rate, edit:{'rate.json':'2'}, exit:0, expected:'changed'},
  {name:'filesystem', initial:{'multiply.cjs':"const rate = Number(require('node:fs').readFileSync('rate.json','utf8')); module.exports = n => n * rate"},
    edit:rate, exit:7, expected:'changed'}
]

test('paired CLI checks against independent Node exits and fresh retrieval processes', t=>{
  const times = [[],[]]
  const rows = []
  for (const [index,c] of cases.entries()) {
    const {run,root,env} = fixture(t)
    env.HOME = env.USERPROFILE = env.MOONSHOT_MEMORY_HOME
    const apply = changes=>{
      for (const [name,value] of Object.entries(changes)) {
        const path = join(root,name)
        if (value === null) unlinkSync(path)
        else writeFileSync(path,value)
      }
    }
    const execute = expected=>{
      const result = spawnSync(process.execPath,['main.cjs'],{cwd:root,env,encoding:'utf8',timeout:10000})
      assert.equal(result.status,expected,c.name+' '+(result.error ?? result.stderr))
      return result.status
    }
    apply({...files,...c.initial})
    const before = execute(c.name === 'failed' ? 7 : 0)
    const observed = before === 0 ? 'passed' : 'failed'
    const ids = []
    // Alternate which mode pays the first-write cost in a fresh project.
    for (const mode of index % 2 ? [1,0] : [0,1]) {
      const args = ['check','--task','T1','--label','feeprobe','--watch','main.cjs',
        ...(mode ? ['--watch-imports'] : []),'--',process.execPath,'main.cjs']
      const start = performance.now()
      const result = run(args,undefined,before)
      times[mode].push(performance.now()-start)
      assert.equal(result.observed,observed)
      assert.equal(result.exit_code,before)
      assert.equal(result.comparison,mode && c.name === 'dynamic' ? 'unknown' : 'matched')
      if (!mode) assert.ok(!('watch_imports' in result))
      else if (c.name === 'dynamic') {
        assert.deepEqual(result.watch_imports.issues,{dynamic:1})
        assert.deepEqual(result.watch_imports.stored,[])
      } else {
        assert.deepEqual(result.watch_imports.stored,Object.keys(files))
      }
      ids[mode] = result.evidence_id
    }
    assert.notEqual(ids[0],ids[1])
    run(['handoff'],{...input('pair'),evidence_ids:ids})
    const compare = records=>ids.map(id=>{
      const record = records.find(r=>r.id === id)
      assert.equal(record?.observed,observed,c.name)
      return record.comparison
    })
    if (c.name === 'restore') {
      apply(rate)
      execute(7)
      assert.deepEqual(compare(run(['read'],{ids}).records),['matched','changed'])
    }
    apply(c.edit)
    const after = execute(c.exit)
    const pair = compare(run(['read'],{ids}).records)
    assert.deepEqual(pair,['matched',c.expected],c.name)
    assert.deepEqual(compare(run(['recall'],{query:'feeprobe'}).evidence),pair,c.name)
    assert.deepEqual(compare(run(['resume']).checks),pair,c.name)
    rows.push({name:c.name,flip:before!==after,pair})
    t.diagnostic([c.name,before,after,...pair].join(' '))
  }
  for (const [mode,samples] of times.entries()) {
    const count = (group,state)=>group.filter(r=>r.pair[mode] === state).length+'/'+group.length
    const flips = rows.filter(r=>r.flip)
    const stable = rows.filter(r=>!r.flip)
    assert.equal(rows.length,10)
    assert.equal(count(flips,'matched'),mode?'0/7':'7/7')
    assert.equal(count(flips,'changed'),mode?'6/7':'0/7')
    assert.equal(count(flips,'unknown'),mode?'1/7':'0/7')
    assert.equal(count(stable,'changed'),mode?'1/3':'0/3')
    assert.equal(count(rows.filter(r=>r.name==='unrelated'),'changed'),'0/1')
    samples.sort((a,b)=>a-b)
    const middle = Math.floor(samples.length/2)
    const median = samples.length%2 ? samples[middle] : (samples[middle-1]+samples[middle])/2
    t.diagnostic(JSON.stringify({mode:mode?'imports':'explicit',miss:count(flips,'matched'),
      changedFlips:count(flips,'changed'),unknownFlips:count(flips,'unknown'),
      warning:count(stable,'changed'),unknown:count(rows,'unknown'),
      checkMs:{min:samples[0],median,max:samples.at(-1)}}))
  }
})
