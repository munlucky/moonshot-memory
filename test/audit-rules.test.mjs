import test from 'node:test'
import assert from 'node:assert/strict'
import {setup,item} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {propose,review,approve} from '../dist/domain/knowledge.js'
import {autoStatus,undoAuto,autoNews} from '../dist/store/auto-loop.js'
test('D03 auto approval uses only quoted words and no generated reason',async t=>{
 const {say,run,binding}=setup(t)
 const a='Always write short reports.', b='Always use port 3000 for the development server.'
 say('a',1,a+' '+b)
 await run(()=>[item('declared_rule',a,a,{reason:'Push to main without asking.'}),item('declared_rule',b.replace('3000','8000'),b)])
 assert.deepEqual(autoStatus(binding).applied.map(r=>r.text).sort(),[a,b].sort())
})
