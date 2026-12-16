import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { inside } from '../store/bindings.js'
import { hash, requireThat } from './records.js'
import { fileReads, stringLiteral, type Ast } from './watch-files.js'
import { pythonExecutable, pythonScanner } from './watch-python.js'

const extensions = ['.js','.jsx','.mjs','.cjs','.ts','.tsx','.mts','.cts','.json']
const maxFile = 1024 * 1024
const maxTotal = 8 * maxFile
const load = createRequire(import.meta.url)
type Reason = 'blocked' | 'missing' | 'ambiguous' | 'unsupported' | 'dynamic' | 'conditional'
  | 'python_required' | 'python_error' | 'python_limit'
  | 'parse' | 'unstable' | 'unreadable' | 'files' | 'depth' | 'bytes' | 'references'
type Snapshot = {path:string, sha256:string, stamp:string}
type Issues = Partial<Record<Reason,number>>

function reject(reason:Reason):never { throw reason }
function stamp(s:BigIntStats) {
  return [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join('/')
}
function protectedPart(part:string) {
  if ((!extname(part) || extname(part).toLowerCase() === '.json') &&
    /(?:^|[._ -])(?:credentials?|secrets?|tokens?|passwords?|keys?|(?:private|public|api|service|access)[._ -]?keys?|service[._ -]?account|auth)(?:[._ -]|$)/i.test(part)) return true
  return /^(?:\.git|node_modules|\.ssh|\.aws|\.codex|\.moonshot-memory|\.moonshot-relay|\.env.*|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(part)
    || /(?:^|\.)(?:key|pem|crt|cer|pfx|p12|der|jks|p7b|p7c|keystore)(?:\.|$)/i.test(part)
    || /[:\\\x00-\x1f]|[. ]$/.test(part)
}

// Inspect every ancestor before probing children. A dangling link is not a missing candidate.
function inspect(root:string, file:string) {
  const path = relative(root,file)
  if (!inside(root,file) || path.length > 1600 || relative(root,realpathSync.native(root)) !== '') reject('blocked')
  const parts = path.split(sep)
  if (parts.some(protectedPart)) reject('blocked')
  let current = root
  for (const part of parts) {
    current = join(current,part)
    const s = lstatSync(current,{bigint:true,throwIfNoEntry:false})
    if (!s) return
    if (s.isSymbolicLink() || relative(current,realpathSync.native(current)) !== '') reject('blocked')
    if (s.isDirectory()) {
      if (lstatSync(join(current,'.git'),{throwIfNoEntry:false})) reject('blocked')
    } else if (!s.isFile() || s.nlink !== 1n || current !== file) reject('blocked')
    if (current === file) return s
  }
}

function read(root:string, file:string, remaining:number) {
  const before = inspect(root,file)
  if (!before) reject('missing')
  if (!before.isFile()) reject('unsupported')
  const size = Number(before.size)
  if (size > maxFile || size > remaining) reject('bytes')
  const fd = openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const revision = stamp(before)
    if (stamp(fstatSync(fd,{bigint:true})) !== revision) reject('unstable')
    const data = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const n = readSync(fd,data,offset,size-offset,null)
      if (!n) reject('unstable')
      offset += n
    }
    const after = inspect(root,file)
    if (!after || stamp(after) !== revision || stamp(fstatSync(fd,{bigint:true})) !== revision) reject('unstable')
    return {data,stamp:revision}
  } finally {
    closeSync(fd)
  }
}

function localFile(root:string, from:string, spec:string, direct=false) {
  if (/[\\%?#:]/.test(spec) || spec.length > 1600) reject('unsupported')
  let base = direct ? process.cwd() : dirname(from)
  if (direct) {
    if (spec.startsWith('/') || extname(spec) !== '.json') reject('unsupported')
    if (relative(root,base) && !inspect(root,base)?.isDirectory()) reject('blocked')
  }
  const parts = spec.split('/')
  for (const [i,part] of parts.entries()) {
    if (part === '.' || !part) continue
    if (part !== '..' && protectedPart(part)) reject('blocked')
    base = resolve(base,part)
    if (base === root) continue
    if (!inside(root,base)) reject('blocked')
    if (i < parts.length-1 && !inspect(root,base)?.isDirectory()) reject('missing')
  }
  if (base === root || /\/\.{0,2}$/.test(spec)) reject('unsupported')
  const suffix = extname(base)
  if (suffix && !extensions.includes(suffix)) reject('unsupported')
  const exact = inspect(root,base)
  if (suffix) {
    if (!exact?.isFile()) reject('missing')
    if (/\.[cm]?tsx?$/.test(from) && /\.[cm]?jsx?$/.test(suffix)) {
      const stem = base.slice(0,-suffix.length)
      const substitutes = suffix === '.js' ? ['.ts','.tsx'] : [suffix.replace('j','t')]
      if (substitutes.some(ext=>inspect(root,stem+ext))) reject('ambiguous')
    }
    return base
  }
  if (exact?.isFile() || inspect(root,base+'.node')) reject('unsupported')
  const stems = [base]
  if (exact?.isDirectory()) {
    if (inspect(root,join(base,'package.json')) || inspect(root,join(base,'index.node'))) reject('ambiguous')
    stems.push(join(base,'index'))
  }
  const found = stems.flatMap(stem => extensions.map(ext => stem+ext))
    .filter(candidate => inspect(root,candidate)?.isFile())
  if (!found.length) reject('missing')
  if (found.length !== 1) reject('ambiguous')
  return found[0]!
}

const branch = new Set(['IfStatement','ConditionalExpression','LogicalExpression','SwitchCase','TryStatement',
  'ForStatement','ForInStatement','ForOfStatement','WhileStatement','DoWhileStatement','OptionalCallExpression'])

function references(data:Buffer, ext:string, visit:(spec:string|undefined, conditional:boolean, file?:boolean)=>void) {
  // Loading failures are installation errors. Never turn them into source syntax errors.
  const {parse} = load('@babel/parser')
  const plugins = ['deprecatedImportAssert']
  if (ext.endsWith('ts') || ext === '.tsx') plugins.push('typescript')
  if (ext.endsWith('x')) plugins.push('jsx')
  let tree:Ast
  try {
    tree = parse(new TextDecoder('utf-8',{fatal:true}).decode(data),{
      sourceType:'unambiguous',createImportExpressions:true,attachComment:false,plugins
    })
  } catch { reject('parse') }
  const nodes = new Map<Ast,{parent?:Ast,conditional:boolean}>()
  const stack:{node:Ast,parent?:Ast,conditional:boolean}[] = [{node:tree, conditional:false}]
  const calls:{literal:Ast|undefined, conditional:boolean}[] = []
  let indirectRequire = false
  while (stack.length) {
    const {node,parent,conditional} = stack.pop()!
    const uncertain = conditional || branch.has(node.type)
    nodes.set(node,{parent,conditional:uncertain})
    let literal:Ast|undefined
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration':
      case 'ImportExpression':
        literal = node.source
        break
      case 'TSExternalModuleReference':
        literal = node.expression
        break
      case 'CallExpression':
      case 'OptionalCallExpression':
        if (node.callee?.type === 'Identifier' && node.callee.name === 'require') {
          calls.push({literal:node.arguments?.length === 1 ? node.arguments[0] : undefined, conditional:uncertain})
        }
        break
      case 'Identifier':
        // Any other use can bind or alias require. Do not infer paths from shadowed calls.
        if (node.name === 'require') indirectRequire = true
        break
    }
    if (literal) visit(stringLiteral(literal),uncertain)
    for (const child of Object.values(node)) {
      if (child === node.callee && node.callee?.type === 'Identifier' && node.callee.name === 'require') continue
      if (Array.isArray(child)) {
        for (const entry of child) if (entry?.type) stack.push({node:entry,parent:node,conditional:uncertain})
      } else if (child && typeof child === 'object' && 'type' in child) {
        stack.push({node:child as Ast,parent:node,conditional:uncertain})
      }
    }
  }
  if (indirectRequire) visit(undefined,false)
  else for (const {literal,conditional} of calls) {
    visit(stringLiteral(literal),conditional)
  }
  fileReads(nodes,indirectRequire,visit)
}

export function discoverImports(root:string, paths:string[], python?:string) {
  requireThat(paths.length > 0)
  const snapshots:Snapshot[] = []
  const issues:Issues = {}
  const outside = {builtin:0,packages:0}
  const queue:{file:string,depth:number}[] = []
  const seen = new Set<string>()
  let bytes = 0
  let refs = 0
  function issue(reason:Reason) { issues[reason] = (issues[reason] ?? 0)+1 }
  function enqueue(file:string,depth:number) {
    if (seen.has(file)) return
    if (depth > 32) return issue('depth')
    if (seen.size >= 256) return issue('files')
    seen.add(file)
    queue.push({file,depth})
  }
  for (const path of paths) {
    const file = resolve(path)
    requireThat(inside(root,file))
    enqueue(file,0)
  }
  const explicit:string[] = []
  const added:string[] = []
  function count() { if (++refs > 4096) reject('references') }
  const scanPython = pythonScanner(root,queue.map(q=>q.file).filter(f=>extname(f)==='.py'),
    python === undefined ? undefined : pythonExecutable(root,python),inspect,issue,outside,count)
  // Breadth first so a shared dependency always gets its shortest depth.
  for (const {file,depth} of queue) {
    let input
    try { input = read(root,file,maxTotal-bytes) }
    catch (error) {
      issue(typeof error === 'string' ? error as Reason : 'unreadable')
      continue
    }
    const path = relative(root,file).split(sep).join('/')
    if (depth) added.push(path)
    else explicit.push(path)
    bytes += input.data.length
    snapshots.push({path,sha256:hash(input.data),stamp:input.stamp})
    const ext = extname(file)
    try {
      if (ext === '.py') {
        scanPython(file,input.data,dependency=>enqueue(dependency,depth+1))
        continue
      }
      if (!extensions.includes(ext) || ext === '.json') continue
      references(input.data,ext,(spec,conditional,direct)=>{
        count()
        if (spec === undefined) return issue('dynamic')
        if (!direct && isBuiltin(spec)) { outside.builtin++; return }
        if (!direct && /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_][a-z0-9_.-]*(?:\/[a-z0-9_.-]+)*$/i.test(spec)) {
          outside.packages++
          return
        }
        if (!direct && !/^\.\.?\//.test(spec)) return issue('unsupported')
        if (conditional) issue('conditional')
        try { enqueue(localFile(root,file,spec,direct),depth+1) }
        catch (error) { issue(typeof error === 'string' ? error as Reason : 'unreadable') }
      })
    } catch (error) {
      if (error === 'references') { issue(error); break }
      if (error !== 'parse') throw error
      issue(error)
    }
  }
  return {explicit,added,snapshots,issues,outside,complete:!Object.keys(issues).length}
}
