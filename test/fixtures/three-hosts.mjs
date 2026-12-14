import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function threeHosts(temp,root,evidence) {
  const entries=[]
  const originals=new Map()
  function source(name,rows) {
    const path=join(temp,name+'.jsonl')
    const data=rows.map(row=>JSON.stringify({timestamp:'2026-01-01T00:00:00.000Z',...row})+'\n').join('')
    writeFileSync(path,data)
    entries.push({source:name,root:path})
    originals.set(path,data)
  }
  const item=(type,id,text)=>({type:'event_msg',payload:{type:'item_completed',
    item:{type,id,content:[{type:type==='UserMessage'?'text':'Text',text}]}}})
  source('codex',[
    {type:'session_meta',payload:{id:'fixture',cwd:root,runtime_workspace_roots:[root]}},
    item('UserMessage','u','PUBLIC_FIXTURE '+evidence),item('AgentMessage','a','PUBLIC_FIXTURE'),
    {type:'event_msg',payload:{type:'task_complete'}}
  ])
  for (const host of ['claude','qwen']) {
    source(host,['user','assistant'].map(type=>({
      type,sessionId:'fixture',uuid:type,cwd:root,
      ...(host==='qwen' && type==='user'?{provenance:'real_user'}:{}),
      message:host==='claude'?{role:type,content:'PUBLIC_FIXTURE',stop_reason:'end_turn'}:
        {role:type==='user'?'user':'model',parts:[{text:'PUBLIC_FIXTURE'}]}
    })))
  }
  return {entries,originals}
}
