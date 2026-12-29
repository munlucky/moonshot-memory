#!/usr/bin/env node
process.env.UV_THREADPOOL_SIZE ??= '32'

// An import statement would build a module wrapper for each built-in. This entry needs only these functions.
const {readFileSync,writeFileSync,renameSync,rmSync,lstatSync,mkdirSync,openSync,closeSync,writeSync,fstatSync,constants} = process.getBuiltinModule('node:fs')
const dir = import.meta.dirname
type Loaded = {done:Promise<unknown>}

// Compiled code is kept beside the code itself, so whoever could change it could already change the program.
// Without a private, writable place there is no cache, and Node compiles as usual. Every entry is
// checked before use.
function cacheFolder() {
  if (process.env.NODE_DISABLE_COMPILE_CACHE) return
  try {
    const path = dir+'/../.cache'
    let own = lstatSync(path,{throwIfNoEntry:false})
    if (!own) {
      mkdirSync(path,{mode:0o700})
      own = lstatSync(path)
    }
    if (!own.isDirectory()) return
    if (process.geteuid) {
      const code = lstatSync(dir)
      if (own.uid!==code.uid || (own.mode|code.mode)&0o022) return
    }
    return path
  } catch { /* optional */ }
}
// Node's own cache holds what the compiler made before the code ran, so each start compiles again every function
// that it calls. The build makes one CommonJS file for each kind of command. Compile it here and keep its code as it is
// after it ran: the next start finds the functions that this kind of command calls.
// The digest covers the source, the Node build and the kept code. V8 checks its own version and flags. Anything that
// does not match is ignored, and the source is compiled as usual.
// `part` names the kind of command. Only a server has none: it runs many kinds and says which.
const AGAIN = [60_000,3_600_000,86_400_000]
const HEAD = 40
function run(name:string, part='') {
  const vm = process.getBuiltinModule('node:vm')
  const {hash} = process.getBuiltinModule('node:crypto')
  const {join} = process.getBuiltinModule('node:path')
  const file = join(dir,name), source = readFileSync(file)
  const folder = cacheFolder(), build = process.version+'-'+process.platform+'-'+process.arch
  const path = folder && join(folder,name.slice(0,-3)+'-'+part+build+'.bin')
  const own = hash('sha256',source,'hex')
  const digest = (rest:Uint8Array) => hash('sha256',build+own+hash('sha256',rest,'hex'),'buffer')
  // An entry is a digest, one byte for the kinds of request that ran, one for the times it was saved, the time of the
  // last one, and the code.
  let kept:Buffer<ArrayBufferLike>|undefined
  if (path) try {
    const entry = readFileSync(path), rest = entry.subarray(32)
    if (entry.length>HEAD && digest(rest).equals(entry.subarray(0,32))) kept = rest
  } catch { /* none yet */ }
  // The build leaves only one-byte characters in these files.
  const script = new vm.Script('(function (exports, require, module, __filename, __dirname) { '+source.toString('latin1')+'\n})',
    {filename:file,cachedData:kept?.subarray(HEAD-32),importModuleDynamically:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER})
  if (script.cachedDataRejected) kept = undefined
  let kinds = kept?.[0] ?? 0, wanted = kinds
  const save = () => {
    if (!path || kept && wanted===kinds && !(part && Date.now()-kept.readUIntBE(2,6)>AGAIN[kept[1]!-1]!)) return
    const temp = path+'.'+process.pid+'.tmp'
    let fd:number|undefined
    try {
      // Where nothing can be written, do not make the code first.
      fd = openSync(temp,'wx',0o600)
      let code:Buffer<ArrayBufferLike> = script.createCachedData()
      // V8 drops code that was not used for a while. Never replace an entry with a poorer one.
      if (kept && code.length<kept.length-HEAD+32) code = kept.subarray(HEAD-32)
      const head = Buffer.alloc(HEAD-32)
      head[0] = wanted
      head[1] = (kept?.[1] ?? 0)+1
      head.writeUIntBE(Date.now(),2,6)
      const rest = Buffer.concat([head,code])
      writeFileSync(fd,Buffer.concat([digest(rest),rest]))
      closeSync(fd)
      fd = undefined
      renameSync(temp,path)
      kept = rest
      kinds = wanted
    } catch {
      try {
        if (fd!==undefined) closeSync(fd)
        rmSync(temp,{force:true})
      } catch { /* optional */ }
    }
  }
  if (part) process.once('exit',code=>{
    // A run that failed used little of the code. It leaves an entry only when there is none, and the first good run
    // replaces that. A good run may be poor too, for example in an empty project, so later runs add theirs a few times.
    if (!code) wanted = 1
    if (!code || !kept) save()
  })
  else {
    // The server says what it ran. It saves in a quiet moment, or here when the client leaves first.
    Object.defineProperty(process,Symbol.for('moonmem.compiled'),{value:(kind:number)=>{ wanted |= kind; return save }})
    process.once('exit',save)
  }
  // Only an installed package needs Node's resolver, and Node's cache for its files.
  let resolve:NodeJS.Require|undefined
  const load = (id:string):unknown => {
    if (id.startsWith('node:')) return process.getBuiltinModule(id)
    if (!resolve) {
      const module = process.getBuiltinModule('node:module')
      if (folder) try { module.enableCompileCache(folder) } catch { /* optional */ }
      resolve = module.createRequire(file)
    }
    return resolve(id)
  }
  const loaded = {exports:{} as Loaded}
  script.runInThisContext()(loaded.exports,load,loaded,file,dir)
  return loaded.exports.done
}

function print(text:string) {
  try {
    const kind = fstatSync(1).mode & constants.S_IFMT
    const data = Buffer.from(text+'\n')
    if ((kind===constants.S_IFIFO || kind===constants.S_IFREG) && data.length<=4096) {
      writeSync(1,data)
      return
    }
  } catch { /* nothing was written */ }
  console.log(text)
}

const cmd = process.argv[2]
const rest = process.argv.slice(3)
// These options make a command take another way through the code.
const kind = cmd+'-'+['task','current'].filter(name=>rest.some(a=>a==='--'+name || a.startsWith('--'+name+'='))).map(name=>name+'-').join('')
// The other commands share the file with the whole program. The name of an entry never comes from free text.
const COMMANDS = ['session','history','setup','install','uninstall','init','bind','doctor','reindex','handoff','check',
  'close','relay','delete','send','receive','remote','export','import','status','review','propose','everywhere','rules',
  'hook-config','auto','undo','answer','extract','approve','reject','unreject','context','launch']
const isFastSummary = (cmd === 'status' && rest.includes('--summary') && rest.every(a => a === '--summary' || a === '--json' || a === '--quiet')) ||
  (cmd === 'alert' && rest.every(a => a === '--json'))
if (cmd!==undefined && ['--version','-v','version'].includes(cmd))
  print(String(JSON.parse(readFileSync(dir+'/../../package.json','utf8')).version))
else if (cmd===undefined || ['help','--help','-h'].includes(cmd)) print((await import('./usage.js')).HELP)
else if (cmd==='serve') await run('serve.js')
else if (cmd==='resume' || cmd==='read' || cmd==='recall') await run('query.js',kind)
else if (isFastSummary) await run('summary.js',kind)
else if (cmd==='hook-context' && process.argv.length===5 && process.argv[3]==='--host' &&
    ['claude','codex','agy','qwen'].includes(process.argv[4]!)) {
  try { await run('start.js',kind) } catch { if (process.argv[4]==='agy') print('{}') }
} else if (cmd==='hook-context' || (cmd==='status' && !rest.some(a=>a.startsWith('--summary'))) ||
    (cmd==='review' && !rest.some(a=>a.startsWith('--interactive')))) await run('inspect.js',kind)
else if (cmd==='session' && rest[0]==='sync' && rest[1]==='run') await run('collect.js',kind)
else await run('app.js',COMMANDS.includes(cmd) ? kind : 'other-')
