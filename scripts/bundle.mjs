import { build } from 'esbuild'
import { readFileSync } from 'node:fs'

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
const result = await build({
  metafile:true,
  entryPoints:['dist/cli/serve.js','dist/cli/start.js','dist/cli/prepare.js'], outdir:'dist/cli', allowOverwrite:true,
  bundle:true, platform:'node', target:'node24', format:'esm', minify:true,
  plugins:[lazy],
  banner:{js:"import {createRequire as __cr} from 'node:module';const require=__cr(import.meta.url);"}
})

for (const path of ['dist/store/episodes.js','node_modules/ajv/dist/2020.js']) {
  if (!result.metafile.inputs[path]) throw Error('Missing lazy dependency: '+path)
}
