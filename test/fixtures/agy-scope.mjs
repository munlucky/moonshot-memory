import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { bind } from '../../dist/store/bindings.js'
import { localKey } from '../../dist/domain/session.js'
import { agyTurnKey } from '../../dist/adapters/sessions/agy.js'
import { agyCases, agyFixture, conversationId } from './agy.mjs'

export function agyScope(t) {
  const temp=mkdtempSync(join(tmpdir(),'moonmem-agy-'))
  const prior=process.env.MOONSHOT_MEMORY_HOME
  const home=process.env.MOONSHOT_MEMORY_HOME=join(temp,'home')
  t.after(()=>{
    if (prior===undefined) delete process.env.MOONSHOT_MEMORY_HOME
    else process.env.MOONSHOT_MEMORY_HOME=prior
    rmSync(temp,{recursive:true,force:true,maxRetries:3})
  })
  const root=join(temp,'project')
  mkdirSync(root)
  const binding=bind(root)
  const {project_id,binding_id}=binding
  const key=localKey(project_id,'agy',conversationId)
  const manifest=join(temp,'manifest.json')
  const save=entries=>writeFileSync(manifest,JSON.stringify(entries))
  function copy(source,folder=source) {
    const fixture=agyFixture(source,project_id)
    const path=join(temp,folder,fixture.path)
    mkdirSync(dirname(path),{recursive:true})
    const cases=agyCases(source,project_id)
    const mapping={conversation_id:conversationId,project_id,binding_id,verified_finals:[]}
    const entry={source,root:join(temp,folder,fixture.path.split(sep)[0]),conversations:[mapping]}
    function review(input) {
      const rows=input.trimEnd().split('\n').map(line=>JSON.parse(line))
      mapping.verified_finals=[]
      for (let i=0;i<rows.length;i+=2)
        mapping.verified_finals.push(agyTurnKey(key,rows[i],rows[i+1]))
      writeFileSync(path,input)
    }
    review(cases.pair)
    return {entry,mapping,path,review,cases}
  }
  return {temp,home,root,binding,key,manifest,save,copy}
}
