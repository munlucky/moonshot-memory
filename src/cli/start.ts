import { runHook } from './hook.js'

const result=await runHook(process.argv[4])
if (result!==undefined) console.log(typeof result==='string' ? result : JSON.stringify(result))
