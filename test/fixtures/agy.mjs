import { join } from 'node:path'

// Synthetic inputs and expected adapter output.
export const conversationId='aaabbbcc-1111-4222-8333-abcdefabcdef'
const roots={agy_cli:'antigravity-cli',agy_app:'antigravity'}

// Phase A wire keys only. Binding and finality evidence stay outside the file.
export function agyCases(source,project) {
  const fixture=agyFixture(source,project)
  const at=step_index=>({step_index,created_at:new Date(Date.UTC(2026,0,1,0,0,step_index)).toISOString()})
  const user={...at(0),type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:fixture.userInput}
  const reply={...at(1),type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',
    content:fixture.plannerResponse,thinking:'THINKING_EXCLUDED',
    model:'synthetic',input_tokens:10,cache_read_tokens:2,output_tokens:4}
  const tool={...at(1),type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',tool_calls:['TOOL_EXCLUDED']}
  const generic={...at(1),type:'GENERIC',source:'MODEL',status:'DONE',content:'GENERIC_EXCLUDED'}
  const system={...at(0),type:'SYSTEM_MESSAGE',source:'SYSTEM',status:'DONE',content:'SYSTEM_EXCLUDED'}
  const checkpoint={...at(1),type:'CHECKPOINT',source:'SYSTEM',status:'DONE'}
  const jsonl=(...rows)=>rows.map(row=>JSON.stringify(row)+'\n').join('')
  const pair=jsonl(user,reply)
  return {
    pair,
    repeated:jsonl(user,reply,{...user,...at(2)},{...reply,...at(3)}),
    ambiguous:{
      eof:pair,
      beforeUser:jsonl(user,reply,{...user,...at(2)}),
      intermediate:jsonl(user,reply,{...generic,...at(2)},{...reply,...at(3)})
    },
    invalid:{
      duplicateOrder:jsonl(user,{...reply,step_index:0}),
      reversedOrder:jsonl({...user,step_index:2},reply),
      missingUser:jsonl(reply),
      systemOnly:jsonl(system,reply),
      missingRequest:jsonl({...user,content:'CONTEXT_EXCLUDED'},reply),
      duplicateRequest:jsonl({...user,content:fixture.ambiguousInput},reply),
      unclosedRequest:jsonl({...user,content:'<USER_REQUEST>partial'},reply),
      unexpectedPrefix:jsonl({...user,content:'PRIVATE'+user.content},reply),
      wrongUser:jsonl({...user,source:'MODEL'},reply),
      wrongReply:jsonl(user,{...reply,source:'USER_EXPLICIT'}),
      unknownStatus:jsonl(user,{...reply,status:'UNKNOWN'}),
      unknownField:jsonl(user,{...reply,verifiedPublicFinal:true}),
      toolCall:jsonl(user,tool),
      mixed:jsonl(user,{...reply,tool_calls:tool.tool_calls}),
      thinkingOnly:jsonl(user,{...reply,content:''}),
      generic:jsonl(user,generic),
      error:jsonl(user,{...generic,status:'ERROR',error:'ERROR_EXCLUDED'}),
      running:jsonl(user,{...generic,status:'RUNNING'}),
      checkpoint:jsonl(user,checkpoint),
      userCut:jsonl({...user,truncated_fields:['content']},reply),
      replyCut:jsonl(user,{...reply,truncated_fields:['content']}),
      genericCut:jsonl(user,{...generic,truncated_fields:['content']}),
      systemCut:jsonl({...system,truncated_fields:['content']},reply),
      toolCut:jsonl(user,{...tool,truncated_fields:['tool_calls']}),
      thinkingCut:jsonl(user,{...reply,truncated_fields:['thinking']})
    },
    truncated:pair.slice(0,-2),
    conflictingProject:'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  }
}

export function agyFixture(source,project_id) {
  const path=join(roots[source],'brain',conversationId,'.system_generated','logs','transcript.jsonl')
  const question='다음 확인 항목은 무엇인가요?'
  const answer='정렬 순서를 확인합니다.'
  const request='<USER_REQUEST>'+question+'</USER_REQUEST>'
  const metadata='<ADDITIONAL_METADATA>META_EXCLUDED</ADDITIONAL_METADATA>'
  const event=(role,body,second)=>({
    project_id,role,body,visibility:'public',observed_at:`2026-01-01T00:00:0${second}.000Z`
  })
  return {
    source,path,
    userInput:' \n'+request+'\n'+metadata+(source==='agy_cli'?'\nTAIL_EXCLUDED':''),
    ambiguousInput:request+'\n'+request+metadata,
    plannerResponse:answer,
    expected:{
      host:'agy',session_id:conversationId,project_id,start:0,
      events:[event('user',question,0),event('assistant',answer,1),
        event('user',question,2),event('assistant',answer,3)]
    }
  }
}
