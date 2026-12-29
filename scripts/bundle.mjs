import { build } from 'esbuild'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Ajv2020 } from 'ajv/dist/2020.js'
import standaloneCode from 'ajv/dist/standalone/index.js'
import { ajvOptions } from '../dist/domain/json-schema.js'
import { catalog } from '../dist/domain/records.js'
import { episodeTool, qwenEpisodeTool } from '../dist/adapters/mcp/episode.js'
import { qwenQuerySchema } from '../dist/adapters/mcp/server.js'

// Key by the complete schema so a changed catalog never uses a stale validator.
const ajv = new Ajv2020({...ajvOptions,code:{source:true}})
const validators = {}
for (const tool of [...catalog,episodeTool,qwenEpisodeTool]) {
  for (const schema of [tool.inputSchema,tool.outputSchema,qwenQuerySchema(tool)]) {
    if (!schema) continue
    const key = JSON.stringify(schema)
    if (Object.hasOwn(validators,key)) continue
    const id = 'schema' + Object.keys(validators).length
    ajv.addSchema(schema,id)
    validators[key] = id
  }
}
// Generated validators measure text through this helper. The counter with the same results does not walk each letter.
const characters = {
  name:'characters',
  setup(builder) {
    builder.onResolve({filter:/^ajv\/dist\/runtime\/ucs2length$/}, ()=>({path:'ucs2length.cjs',namespace:'characters'}))
    builder.onLoad({filter:/.*/,namespace:'characters'}, ()=>({
      contents:`exports.default=require('./dist/domain/characters.js').characters`, resolveDir:process.cwd()}))
  }
}
// Ajv emits CommonJS. Ship the validators and their runtime helpers as one package ESM file.
await build({
  stdin:{contents:standaloneCode(ajv,validators),sourcefile:'validators.cjs',resolveDir:process.cwd()},
  outfile:'dist/domain/validators.js',
  bundle:true, platform:'node', target:'node24', format:'esm', minify:true, plugins:[characters]
})

// Keep entry points at dist/cli depth for package.json and docs/sot URLs.
// Make literal lazy dependencies visible to esbuild without eagerly calling them.
const lazy = {
  name:'lazy',
  setup(builder) {
    builder.onLoad({filter:/[\\/]dist[\\/].*\.js$/,namespace:'file'}, ({path})=>{
      const contents=readFileSync(path,'utf8')
        .replace(/createRequire\(import\.meta\.url\)\((?=['"])/g,'require(')
        .replace(/const load = createRequire\(import\.meta\.url\);/g,'')
        .replace(/\bload\((?=['"])/g,'require(')
      return {contents}
    })
  }
}
// A command loads a built-in only when it calls it: child_process alone brings in the network stack.
const names = {}
const uses = (id,name) => (names[id] ??= new Set()).add(name)
for (const path of readdirSync('dist',{recursive:true})) {
  if (!path.endsWith('.js') || path.startsWith('cli')) continue
  const code = readFileSync(join('dist',path),'utf8')
  for (const [,list,id] of code.matchAll(/^import \{([^}]*)\} from '(node:[\w/]+)'/gm))
    for (const item of list.split(',')) if (item.trim()) uses(id,item.trim().split(/\s/)[0])
  for (const [,as,id] of code.matchAll(/^import \* as (\w+) from '(node:[\w/]+)'/gm))
    for (const [,name] of code.matchAll(new RegExp('\\b'+as+'\\.(\\w+)','g'))) uses(id,name)
}
for (const path of readdirSync('src/cli')) {
  for (const [,list,id] of readFileSync(join('src/cli',path),'utf8').matchAll(/^import \{([^}]*)\} from '(node:[\w/]+)'/gm))
    for (const item of list.split(',')) if (item.trim() && !item.trim().startsWith('type ')) uses(id,item.trim().split(/\s/)[0])
}
const builtins = {
  name:'builtins',
  setup(builder) {
    builder.onResolve({filter:/^node:/}, ({path,importer,kind})=>
      kind==='import-statement' && !importer.includes('node_modules') && !/^node:(fs|path|url)$/.test(path) ? {path,namespace:'builtin'} : {path,external:true})
    builder.onLoad({filter:/.*/,namespace:'builtin'}, ({path})=>({
      contents:`let m;const get=()=>m??=require('${path}');module.exports={${[...names[path]].map(name=>`get ${name}(){return get().${name}}`).join()}}`
    }))
  }
}
// The entry compiles each command as one CommonJS file. See src/cli/main.ts.
const cli = {
  outdir:'dist/cli', allowOverwrite:true,
  bundle:true, platform:'node', target:'node24', format:'cjs', minify:true,
  external:['@babel/parser'], define:{'import.meta.url':'__url'},
  banner:{js:"const __url=require('node:url').pathToFileURL(__filename).href;"}
}
// Put the validators that a program can use inside its file. Keep the full-schema lookup and Ajv fallback.
const inline = keys => ({
  name:'validators',
  setup(builder) {
    builder.onLoad({filter:/[\\/]domain[\\/]json-schema\.js$/}, ({path})=>({
      contents:readFileSync(path,'utf8').replace("fromPackage('../domain/validators.js')", "{default:require('validators')}")
    }))
    builder.onResolve({filter:/^validators$/}, ()=>({path:'validators.cjs',namespace:'validators'}))
    builder.onLoad({filter:/.*/,namespace:'validators'}, ()=>({
      contents:standaloneCode(ajv,Object.fromEntries(keys.map(key=>[key,validators[key]]))), resolveDir:process.cwd()
    }))
  }
})
const inputs = tools => tools.map(tool=>JSON.stringify(tool.inputSchema))
const queries = catalog.filter(({name})=>['memory_resume','memory_recall','memory_read'].includes(name))
// The server gives the protocol library a validator of its own, so the library's default one, with all of Ajv, stays
// in the installed package until something asks for it.
const optional = {
  name:'optional',
  setup(builder) {
    builder.onResolve({filter:/[\\/]validation[\\/]ajv-provider\.js$|^@modelcontextprotocol\/sdk\/validation\/ajv$/}, ({path})=>
      path.startsWith('@') ? {path,external:true} : {path:'ajv-provider',namespace:'optional'})
    builder.onLoad({filter:/.*/,namespace:'optional'}, ()=>({
      contents:`Object.defineProperty(exports,'AjvJsonSchemaValidator',{enumerable:true,get:()=>require('@modelcontextprotocol/sdk/validation/ajv').AjvJsonSchemaValidator})`,
      resolveDir:process.cwd()}))
  }
}
const serve = await build({...cli,external:[...cli.external,'ajv/dist/2020.js'],metafile:true,entryPoints:['dist/cli/serve.js'],
  plugins:[optional,inline(Object.keys(validators)),characters,lazy,builtins]})
const app = await build({...cli,metafile:true,entryPoints:['dist/cli/app.js'],plugins:[inline(inputs(catalog)),characters,lazy,builtins]})
await build({...cli,entryPoints:['dist/cli/query.js'],plugins:[inline(inputs(queries)),characters,lazy,builtins]})
await build({...cli,entryPoints:['dist/cli/start.js','dist/cli/summary.js','dist/cli/inspect.js'],plugins:[characters,lazy,builtins]})

const collect = await build({...cli,metafile:true,entryPoints:['dist/cli/collect.js'],plugins:[inline([]),lazy,builtins]})
if (process.env.SHOW) console.log(Object.entries(Object.values(collect.metafile.outputs)[0].inputs).sort((a,b)=>b[1].bytesInOutput-a[1].bytesInOutput).slice(0,30).map(([k,v])=>k+' '+v.bytesInOutput).join('\n'))

for (const path of ['dist/store/episodes.js']) {
  if (!serve.metafile.inputs[path] || !app.metafile.inputs[path]) throw Error('Missing lazy dependency: '+path)
}
await build({entryPoints:['dist/cli/main.js'],outdir:'dist/cli',allowOverwrite:true,platform:'node',target:'node24',format:'esm',minify:true})

// Korean letters in patterns would make V8 keep a whole file in two-byte text. Write them as escapes.
for (const name of ['serve','start','summary','app','query','inspect','collect']) {
  const path = `dist/cli/${name}.js`, code = readFileSync(path,'utf8')
  if (/\\[^\x00-\x7f]/.test(code)) throw Error('Escaped letter in '+path)
  writeFileSync(path,code.replace(/[^\x00-\x7f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')))
}
