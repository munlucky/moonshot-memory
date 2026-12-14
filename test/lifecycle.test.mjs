import test from 'node:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {resolve} from 'node:path'
import {lifecycle} from './fixtures/lifecycle.mjs'

test('fresh CLI processes reuse only approved decisions and recover missed turns once',t=>{
  const root=mkdtempSync(resolve('p1-lifecycle-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  t.diagnostic(JSON.stringify(lifecycle(resolve('dist/cli/main.js'),root)))
})
