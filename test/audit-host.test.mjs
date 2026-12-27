import assert from 'node:assert/strict'
import test from 'node:test'
import {setup} from '../test/auto-setup.mjs'
import {runHostExtraction} from '../dist/store/session-extract-bridge.js'
const ok = a=>({ok:true,limit:false,cost_usd:0,text:JSON.stringify(a)})
test('D01 extract only sends the selected host',t=>{
  const {say,binding}=setup(t)
  const hosts=['claude','codex','qwen','agy']
  for(const h of hosts) say(h,1,'audit-'+h,h)
  for(const only of [undefined,'claude']){
    runHostExtraction(binding,{host:'claude',apply:false,only,execHost:(host,sys,body)=>{
      assert.deepEqual(hosts.filter(h=>body.includes('audit-'+h)),['claude'])
      return ok([])
    }})
  }
})
