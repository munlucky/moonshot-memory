import assert from 'node:assert/strict'
import test from 'node:test'
import {setup} from '../test/auto-setup.mjs'
import {setAuto,learnNew} from '../dist/store/auto-loop.js'
const ok = a=>({ok:true,limit:false,cost_usd:0,text:JSON.stringify(a)})
test('D06 stop between hosts',t=>{
  const {say,binding}=setup(t)
  setAuto(true)
  for(const h of ['claude','codex']) say(h,1,'message-'+h,h)
  const sent=[]
  learnNew(binding,(host)=>{
    sent.push(host)
    setAuto(false)
    return ok([])
  })
  assert.equal(sent.length,1)
})
