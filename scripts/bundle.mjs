import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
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
// Ajv emits CommonJS. Ship the validators and their runtime helpers as one package ESM file.
await build({
  stdin:{contents:standaloneCode(ajv,validators),sourcefile:'validators.cjs',resolveDir:process.cwd()},
  outfile:'dist/domain/validators.js',
  bundle:true, platform:'node', target:'node24', format:'esm', minify:true
})

// Keep entry points at dist/cli depth for package.json and docs/sot URLs.
// Make literal lazy dependencies visible to esbuild without eagerly calling them.
const lazy = {
  name:'lazy',
  setup(builder) {
    builder.onLoad({filter:/[\\/]dist[\\/].*\.js$/}, ({path})=>{
      const contents=readFileSync(path,'utf8')
        .replace(/createRequire\(import\.meta\.url\)\((?=['"])/g,'require(')
        .replace(/const load = createRequire\(import\.meta\.url\);/g,'')
        .replace(/\bload\((?=['"])/g,'require(')
      return {contents}
    })
  }
}
const cli = {
  outdir:'dist/cli', allowOverwrite:true,
  bundle:true, platform:'node', target:'node24', format:'esm', minify:true,
  external:['@babel/parser'], plugins:[lazy],
  banner:{js:"import {createRequire as __cr} from 'node:module';const require=__cr(import.meta.url);"}
}
const result = await build({
  ...cli, metafile:true,
  entryPoints:['dist/cli/serve.js','dist/cli/start.js','dist/cli/prepare.js','dist/cli/summary.js','dist/cli/app.js']
})

// Only public CLI queries need this subset. Keep the full-schema lookup and Ajv fallback.
const queryInputs = {
  name:'query-inputs',
  setup(builder) {
    const inputs = {}
    for (const {name,inputSchema} of catalog) {
      if (!['memory_resume','memory_recall','memory_read'].includes(name)) continue
      const key = JSON.stringify(inputSchema)
      inputs[key] = validators[key]
    }
    builder.onLoad({filter:/[\\/]domain[\\/]json-schema\.js$/}, ({path})=>({
      contents:readFileSync(path,'utf8').replace("fromPackage('../domain/validators.js')", "{default:require('query-inputs')}")
    }))
    builder.onResolve({filter:/^query-inputs$/}, ()=>({path:'inputs.cjs',namespace:'query-inputs'}))
    builder.onLoad({filter:/.*/,namespace:'query-inputs'}, ()=>({
      contents:standaloneCode(ajv,inputs), resolveDir:process.cwd()
    }))
  }
}
await build({...cli,entryPoints:['dist/cli/query.js'],plugins:[queryInputs,lazy]})

for (const path of ['dist/store/episodes.js']) {
  if (!result.metafile.inputs[path]) throw Error('Missing lazy dependency: '+path)
}
