import { spawnSync } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync, type BigIntStats } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { inside } from '../store/bindings.js'
import { requireThat } from './records.js'

// Only the caller selects the trusted runtime. Launch its canonical target, never a shell.
export function pythonExecutable(root:string, path:string) {
  function allowed(file:string) {
    return isAbsolute(file) && !inside(root,file) && !/\.(bat|cmd)$/i.test(file)
      && (process.platform !== 'win32' || /^[a-z]:[\\/][^:]*\.exe$/i.test(file))
  }
  requireThat(allowed(path))
  try {
    const target = realpathSync.native(path)
    requireThat(allowed(target) && statSync(target).isFile())
    accessSync(target,constants.X_OK)
    return target
  } catch { requireThat(false) }
}

// Parse text, not bytes with an arbitrary user-selected codec. Only emit identifiers,
// import levels and fixed classifications. stdout is ASCII even on legacy consoles.
const helper = String.raw`
import ast, json, re, sys
def stop(reason):
    print(json.dumps(reason))
    sys.exit()
if sys.version_info < (3, 10):
    stop("python_error")
try:
    text = sys.stdin.buffer.read().decode("utf-8-sig")
    for line in text.split("\n", 2)[:2]:
        cookie = re.match(r"^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)", line)
        if cookie and cookie[1].lower().replace("_", "-") not in ("utf8", "utf-8"):
            stop("parse")
    tree = ast.parse(text)
except (ValueError, SyntaxError, RecursionError):
    stop("parse")
top = set(tree.body)
sys_names = {"sys"} | {a.asname for n in ast.walk(tree) if isinstance(n, ast.Import)
                       for a in n.names if a.name == "sys" and a.asname}
refs = []
dynamic = {"__import__", "import_module", "exec", "eval", "load_module",
           "exec_module", "spec_from_file_location", "run_module", "run_path",
           "__path__", "__builtins__", "meta_path", "path_hooks"}
for n in ast.walk(tree):
    if isinstance(n, (ast.Import, ast.ImportFrom)):
        standalone = isinstance(n, ast.Import)
        for alias in n.names:
            if len(refs) >= 4096:
                stop("references")
            name = alias.name if standalone else n.module or ""
            member = "" if standalone else alias.name
            level = 0 if standalone else n.level
            if len(name) + len(member) > 1600 or level > 32:
                stop("unsupported")
            if getattr(n, "is_lazy", False):
                stop("conditional")
            refs.append([level, name, member, n not in top,
                         name.partition(".")[0] in sys.stdlib_module_names])
            if member in dynamic or (name == "sys" and member in ("path", "modules")):
                stop("dynamic")
    elif isinstance(n, ast.Name) and n.id in dynamic:
        stop("dynamic")
    elif isinstance(n, ast.Attribute) and (n.attr in dynamic or
          (n.attr in ("path", "modules") and isinstance(n.value, ast.Name) and n.value.id in sys_names)):
        stop("dynamic")
    elif isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "getattr":
        stop("dynamic")
print(json.dumps(refs))
`

type Failure = 'python_required' | 'python_error' | 'python_limit' | 'parse' | 'references'
  | 'unsupported' | 'conditional' | 'dynamic' | 'missing' | 'ambiguous' | 'blocked' | 'unreadable'
type Reference = [number,string,string,boolean,boolean]
type Inspect = (root:string,file:string)=>BigIntStats|undefined
function reject(reason:Failure):never { throw reason }

function parse(executable:string,data:Buffer,timeout:number):Reference[] {
  let result
  try {
    result = spawnSync(executable,['-I','-S','-B','-c',helper],{
      cwd:dirname(executable), input:data, encoding:'utf8', timeout,
      maxBuffer:256*1024, windowsHide:true, killSignal:'SIGKILL'
    })
  } catch { reject('python_error') }
  if (result.error || result.status !== 0) reject('python_error')
  let output
  try { output = JSON.parse(result.stdout) } catch { reject('python_error') }
  if (typeof output === 'string' && ['parse','references','unsupported','conditional','dynamic'].includes(output))
    reject(output as Failure)
  if (!Array.isArray(output) || output.length > 4096) reject('python_error')
  return output
}

export function pythonScanner(root:string, entries:string[], executable:string|undefined,
  inspect:Inspect, issue:(reason:Failure)=>void, outside:{builtin:number,packages:number},
  count:()=>void) {
  const roots = new Set([root,...entries.map(dirname)])
  let calls = 0
  let remaining = 10000
  let probes = 0
  function probe(file:string) {
    if (++probes > 32768) reject('python_limit')
    return inspect(root,file)
  }
  function candidate(dir:string,name:string) {
    if (!/^[\p{ID_Start}_][\p{ID_Continue}]*$/u.test(name)) reject('unsupported')
    const base = join(dir,name)
    const folder = probe(base)
    const source = probe(base+'.py')
    if (['.pyc','.pyd','.so'].some(ext=>probe(base+ext))) reject('unsupported')
    if (folder?.isDirectory()) {
      if (source) reject('ambiguous')
      const init = join(base,'__init__.py')
      if (!probe(init)?.isFile()) reject('unsupported')
      return {file:init,dir:base}
    }
    if (source?.isFile()) return {file:base+'.py',dir:undefined}
  }
  return (file:string,data:Buffer,add:(file:string)=>void) => {
    if (!executable) return issue('python_required')
    if (++calls > 64 || remaining < 1 || probes > 32768) return issue('python_limit')
    const start = performance.now()
    let refs
    try { refs = parse(executable,data,Math.min(2000,Math.floor(remaining))) }
    catch (error) { return issue(error as Failure) }
    finally { remaining -= performance.now()-start }

    // Include ancestors for an explicitly watched package member, even without imports.
    const packages:string[] = []
    try {
      for (let dir=dirname(file); relative(root,dir); dir=dirname(dir)) {
        const init = join(dir,'__init__.py')
        if (!probe(init)?.isFile()) break
        if (packages.length >= 32) reject('unsupported')
        packages.push(dir)
        add(init)
      }
    } catch (error) { issue(typeof error === 'string' ? error as Failure : 'unreadable') }

    function follow([level,name,member,conditional,standard]:Reference) {
      if (conditional) issue('conditional')
      if (member === '*') issue('unsupported')
      const parts = name ? name.split('.') : []
      let dir:string|undefined
      if (level) {
        dir = packages[level-1]
        if (!dir) reject('missing')
      } else {
        const first = parts.shift()!
        const found = [...roots].map(base=>candidate(base,first)).filter(x=>x !== undefined)
        if (!found.length) {
          if (standard) outside.builtin++
          else outside.packages++
          return
        }
        if (found.length !== 1 || standard) reject('ambiguous')
        add(found[0]!.file)
        dir = found[0]!.dir
      }
      for (const part of parts) {
        if (!dir) reject('unsupported')
        const next = candidate(dir,part)
        if (!next) reject('missing')
        add(next.file)
        dir = next.dir
      }
      // Module members can be values. For relative package imports require
      // a concrete child instead of guessing which names __init__ exports.
      if (dir && member && member !== '*') {
        const child = candidate(dir,member)
        if (child) add(child.file)
        else if (level) reject('missing')
      }
    }
    for (const ref of refs) {
      count()
      try { follow(ref) }
      catch (error) {
        issue(typeof error === 'string' ? error as Failure : 'unreadable')
        if (error === 'python_limit') break
      }
    }
  }
}
