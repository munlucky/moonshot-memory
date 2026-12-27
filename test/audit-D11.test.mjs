import assert from 'node:assert/strict'
import test from 'node:test'
import {setup,item} from './auto-setup.mjs'
test('hook budget',async t=>{
  const {say,run,raw}=setup(t)
  const claims=Array.from({length:5},(_,i)=>'항상 보고서 '+i+'번에는 '+('검증 결과를 포함하고 '.repeat(38))+'끝내자.')
  say('wide',1,claims.join('\n'))
  await run(()=>claims.map(s=>item('declared_rule',s,s)))
  for(const h of ['codex','claude']) {
    const text=raw('hook-context','--host',h).stdout.trim()
    assert.ok(text && Buffer.byteLength(text)<=(h==='codex'?7000:9500),h+' '+Buffer.byteLength(text))
  }
})
