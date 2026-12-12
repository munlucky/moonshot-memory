#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFileSync, accessSync, constants } from 'node:fs'
import { context, Fault, requireThat } from '../domain/records.js'
import { bind, current, init } from '../store/bindings.js'
import { withProject } from '../store/project.js'
import { check } from '../domain/check.js'
import { close, handoff, resume } from '../domain/handoffs.js'
import { reviewTask, review, approve, propose } from '../domain/knowledge.js'
import { read, recall } from '../retrieval/query.js'
import { importRun } from '../adapters/relay/import.js'
import { history } from './history.js'
import { setup } from './setup.js'
import { launch } from './launch.js'
import { send, receive } from '../adapters/git/remote.js'
import { exportPacket, importPackets } from '../adapters/git/share.js'
import { timing } from '../diagnostics/timing.js'
import { withQuery } from '../store/recall-index.js'

const [cmd, ...args] = process.argv.slice(2)
const allowed: Record<string, string[]> = {
    history:['apply','source','task','ids','target'], setup:['apply','restore','diagnose','dry-run'], init:[], bind:['root','project'], doctor:[], reindex:[], handoff:[],
    check:['host','event','session','topic','task','watch','environment','label'], resume:['task','head','environment','run'], close:['task','head'],
    relay:['run','task','confirm'], delete:['digest'],
    send:['ids','to','remote','dry-run','digest'], receive:['from','remote','trust'],
    export:['ids','to','dry-run','digest'], import:['from','trust'],
    propose:[], review:['task'], approve:['digest'], read:[], recall:[]
}

const trace = timing('cli', cmd && (Object.hasOwn(allowed,cmd) || cmd === 'serve' || cmd === 'launch') ? cmd : 'unknown')

function main() {
  requireThat(cmd && Object.hasOwn(allowed, cmd))
  const split = args.indexOf('--')
  requireThat((cmd === 'check') === (split >= 0))
  const flags = split < 0 ? args : args.slice(0,split)
  const targeted = ['history','setup','approve','review','relay','delete'].includes(cmd)
  const {values,positionals} = trace.measure('arguments', () => parseArgs({args:flags, allowPositionals:targeted, options:{
    host:{type:'string'}, session:{type:'string'}, event:{type:'string'}, topic:{type:'string',multiple:true},
    apply:{type:'string'}, restore:{type:'string'}, diagnose:{type:'boolean'},
    source:{type:'string'}, target:{type:'string'}, digest:{type:'string'}, label:{type:'string'},
    ids:{type:'string'}, to:{type:'string'}, 'dry-run':{type:'boolean'},
    remote:{type:'string'}, from:{type:'string'}, trust:{type:'string'},
    run:{type:'string'}, confirm:{type:'string'},
    json:{type:'boolean'}, root:{type:'string'}, project:{type:'string'}, task:{type:'string'},
    watch:{type:'string',multiple:true}, head:{type:'string'}, environment:{type:'string'}
  }}))
  requireThat(!targeted || positionals.length === (cmd === 'review' && values.task !== undefined ? 0 : 1))
  for (const key of Object.keys(values)) requireThat(key === 'json' || allowed[cmd]!.includes(key))
  const {root, project, task, head, environment} = values
  if (environment !== undefined) requireThat(/^[0-9a-f]{64}$/.test(environment))
  if (cmd === 'setup') return setup(positionals[0]!,values)
  if (cmd === 'init') return trace.measure('service', init)
  if (cmd === 'bind') {
    requireThat(root)
    const binding = trace.measure('binding', () => bind(root, project))
    return {project_id:binding.project_id, binding_id:binding.binding_id}
  }
  const binding = trace.measure('binding', current)
  if (cmd === 'history') return history(binding,positionals[0]!,values)
  if (cmd === 'send' || cmd === 'receive') {
    const path = (cmd === 'send' ? values.to : values.from) ?? process.env.MOONSHOT_MEMORY_SHARE
    requireThat(path && values.remote)
    if (cmd === 'receive') return receive(binding,path,values.remote,values.trust)
    requireThat(values.ids)
    return send(binding,path,values.remote,values.ids.split(','),!!values['dry-run'],values.digest)
  }
  if (cmd === 'relay') {
    requireThat(positionals[0] === 'import' && values.run && task)
    return trace.measure('service', () => importRun(binding,values.run!,task,values.confirm))
  }
  if (cmd === 'check') {
    requireThat(task)
    const {host,session,event,topic} = values
    const origin = context.safeParse({
      event:[host,session,event].some(v=>v !== undefined) ? {host,session_id:session,event_id:event} : undefined,
      topics:topic
    })
    requireThat(origin.success)
    const result = trace.measure('service', () => check(binding, task, values.watch ?? [], args.slice(split+1), environment, values.label,origin.data))
    process.exitCode = result.exit_code
    return result
  }
  const input = ['handoff','propose','read','recall'].includes(cmd) ? trace.measure('input', () => JSON.parse(readFileSync(0,'utf8'))) : undefined
  if (cmd === 'recall') return withQuery(binding,p=>recall(p,input),trace)
  if (cmd === 'read') return withQuery(binding,p=>read(p,input),trace)
  if (cmd === 'resume') return withQuery(binding,p=>resume(p, {...(task !== undefined && {task_id:task}),
        ...(values.run !== undefined && {run_id:values.run}),
        ...(head !== undefined && {handoff_id:head})}, environment),trace)
  return withProject(binding, p => {
    switch (cmd) {
      case 'delete': return p.deleteRecord(positionals[0]!,values.digest)
      case 'export': {
        const destination = values.to ?? process.env.MOONSHOT_MEMORY_SHARE
        requireThat(values.ids && destination)
        return exportPacket(p,values.ids.split(','),destination,!!values['dry-run'],values.digest)
      }
      case 'import':
        requireThat(values.from && values.trust !== '')
        return importPackets(p,values.from,values.trust)
      case 'propose': return propose(p,input)
      case 'review': return task !== undefined ? reviewTask(p,task) : review(p,positionals[0]!)
      case 'approve':
        requireThat(values.digest)
        return approve(p,positionals[0]!,values.digest)
      case 'handoff': return handoff(p, input)
      case 'close':
        requireThat(task && head)
        return close(p, task, head)
      case 'doctor': {
        accessSync(binding.root, constants.R_OK)
        accessSync(p.root, constants.R_OK | constants.W_OK)
        p.db.prepare('SELECT rowid FROM search WHERE search MATCH ?').all('"probe"')
        return {binding_id:binding.binding_id, project_id:binding.project_id, node:process.version,
          fts5:true, records:p.entries.size, diagnostics:p.diagnostics}
      }
      case 'reindex': return {records:p.entries.size, diagnostics:p.diagnostics}
    }
  }, cmd === 'reindex', trace)
}

try {
  if (process.argv[2] === 'serve') {
    const { serve } = await import('../adapters/mcp/server.js')
    await trace.measureAsync('startup', () => serve(process.argv.slice(3)))
  } else if (process.argv[2] === 'launch') trace.measure('service', () => launch(process.argv.slice(3)))
  else console.log(JSON.stringify(main()))
  trace.finish(process.exitCode ? 'error' : 'ok')
} catch (error) {
  const fault = error instanceof Fault ? error : error instanceof SyntaxError ||
    String((error as NodeJS.ErrnoException).code).startsWith('ERR_PARSE_ARGS')
    ? new Fault('INVALID_INPUT') : new Fault('STORE_ERROR', 4)
  process.exitCode = fault.exit
  trace.finish('error')
  if (process.argv[2] === 'serve') process.exit(fault.exit)
  console.log(JSON.stringify({code:fault.code, record_id:fault.record_id,
    retryable:['BUSY','INDEX_PENDING'].includes(fault.code)}))
}
