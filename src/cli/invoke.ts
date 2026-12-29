import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { errorKind, Fault, requireThat } from '../domain/records.js'
import { print } from './print.js'
import { timing } from '../diagnostics/timing.js'

export const [cmd, ...args] = process.argv.slice(2)
export const hookRequest=process.env.MOONSHOT_MEMORY_HOOK
delete process.env.MOONSHOT_MEMORY_HOOK
const allowed: Record<string, string[]> = {
    install:['yes','dry-run'], uninstall:['yes','dry-run'],
    session:['boundary','interval','cycles','ids','task','apply','from','limit','digest','host','source','scope','target','root','dry-run','diagnose','summary','quiet'],
    history:['apply','source','task','ids','target'], setup:['apply','restore','diagnose','dry-run','interactive'], init:[], bind:['root','project'], doctor:[], reindex:[], handoff:[],
    check:['host','event','session','topic','task','watch','watch-imports','python-executable','environment','label'],
    resume:['task','head','environment','run'], close:['task','head'],
    relay:['run','task','confirm'], delete:['digest'],
    send:['ids','to','remote','dry-run','digest'], receive:['from','remote','trust'],
    remote:['dry-run','quiet'], export:['ids','to','dry-run','digest'], import:['from','trust'],
    status:['environment','summary','quiet'], alert:[], propose:[], review:['task','environment','interactive'],
    everywhere:['remove'], rules:['apply','remove'], 'hook-context':['host'], 'hook-config':[], auto:['days','text'], undo:[], answer:[], extract:['task','limit','host','dry-run'], approve:['digest','keep-target'], reject:['digest','undo','reason'], unreject:[], read:['environment'], recall:['environment','current','korean','literal'], context:['environment']
}

export const trace = timing('cli', cmd && (Object.hasOwn(allowed,cmd) || cmd === 'launch') ? cmd : 'unknown')

export function parseCommand() {
  requireThat(cmd && Object.hasOwn(allowed, cmd))
  const split = args.indexOf('--')
  requireThat((cmd === 'check') === (split >= 0))
  const flags = split < 0 ? args : args.slice(0,split)
  const targeted = ['remote','everywhere','session','history','setup','approve','reject','unreject','review','relay','delete','rules','extract','hook-config','auto','undo','answer','recall'].includes(cmd)
  const {values,positionals} = trace.measure('arguments', () => parseArgs({args:flags, allowPositionals:targeted, options:{
    interval:{type:'string'}, cycles:{type:'string'}, boundary:{type:'string'},
    host:{type:'string'}, session:{type:'string'}, event:{type:'string'}, topic:{type:'string',multiple:true},
    apply:{type:'string'}, restore:{type:'string'}, diagnose:{type:'boolean'},
    source:{type:'string'}, scope:{type:'string'}, target:{type:'string'}, digest:{type:'string'}, label:{type:'string'},
    ids:{type:'string'}, to:{type:'string'}, 'dry-run':{type:'boolean'},
    remote:{type:'string'}, from:{type:'string'}, limit:{type:'string'}, trust:{type:'string'},
    run:{type:'string'}, confirm:{type:'string'},
    days:{type:'string'}, text:{type:'boolean'}, yes:{type:'boolean'}, json:{type:'boolean'}, root:{type:'string'}, project:{type:'string'}, task:{type:'string'},
    watch:{type:'string',multiple:true}, 'watch-imports':{type:'boolean'}, head:{type:'string'}, environment:{type:'string'},
    'python-executable':{type:'string',multiple:true},
    summary:{type:'boolean'}, quiet:{type:'boolean'}, current:{type:'boolean'}, korean:{type:'boolean'}, literal:{type:'boolean'},
    undo:{type:'boolean'}, remove:{type:'boolean'}, reason:{type:'string'}, interactive:{type:'boolean'}, 'keep-target':{type:'boolean'}
  }}))
  requireThat(!targeted || cmd==='session' || (cmd==='recall' && !positionals.length) || cmd==='answer' || cmd==='auto' || cmd==='remote' || (cmd==='everywhere' && !positionals.length) || (cmd==='setup' && !positionals.length) ||
    (cmd === 'review' ? positionals.length <= (values.task !== undefined || values.interactive ? 0 : 1) : positionals.length === 1))
  for (const key of Object.keys(values)) requireThat(key === 'json' || allowed[cmd]!.includes(key))
  if (values.korean || values.literal) requireThat(values.current && !(values.korean && values.literal))
  requireThat(!values.quiet || values.summary || cmd==='remote')
  const {environment} = values
  if (environment !== undefined) requireThat(/^[0-9a-f]{64}$/.test(environment))
  return {cmd,split,flags,values,positionals}
}

export function readInput(cmd: string, positionals: string[]): unknown {
  return cmd==='recall' && positionals.length ? {query:positionals[0]}
    : ['handoff','propose','read','recall','context'].includes(cmd) ? trace.measure('input', () => JSON.parse(readFileSync(0,'utf8'))) : undefined
}

export async function invoke(main: () => unknown) {
  try {
    const out = await main()
    if (out !== undefined) print(typeof out === 'string' ? out : JSON.stringify(out))
    if (cmd!=='install' && cmd!=='uninstall') trace.finish(process.exitCode ? 'error' : 'ok')
  } catch (error) {
    const fault = error instanceof Fault ? error : error instanceof SyntaxError ||
      String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS')
      ? new Fault('INVALID_INPUT') : new Fault('STORE_ERROR', 4, undefined, errorKind(error))
    // A user-level hook also runs in folders without a binding. There it adds nothing and never fails the session.
    if (cmd==='hook-context' && args.some(arg=>arg==='--host' || arg.startsWith('--host='))) {
      if (args.includes('--host=agy') || args[args.indexOf('--host')+1]==='agy') print('{}')
      process.exit(0)
    }
    process.exitCode = fault.exit
    if (cmd!=='install' && cmd!=='uninstall') trace.finish('error')
    if (process.argv[2] === 'serve') process.exit(fault.exit)
    if (fault.code === 'OUTPUT_ERROR') console.error(JSON.stringify({code:fault.code,retryable:true}))
    else print(JSON.stringify({code:fault.code, record_id:fault.record_id, detail:fault.detail,
      retryable:['BUSY','INDEX_PENDING'].includes(fault.code)}))
  }
}
