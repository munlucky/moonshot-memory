import { runHook } from './hook.js'
import { print } from './print.js'

export const done = runHook(process.argv[4]).then(result=>{
  if (result!==undefined) print(typeof result==='string' ? result : JSON.stringify(result))
})
