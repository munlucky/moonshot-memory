import { z } from 'zod'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { requireThat } from '../../domain/records.js'
import { task } from '../../domain/session.js'
import type { Binding } from '../../store/bindings.js'
import { transaction } from '../../store/session-index.js'
import { episodeSummary } from '../../store/episodes.js'

export const episodeTool:Tool={
  name:'memory_episode_v1',
  description:'Inspect one explicitly named task’s local check outcomes and source IDs. No transcript or work status.',
  inputSchema:{type:'object',properties:{task_id:{type:'string',minLength:1,maxLength:128}},
    required:['task_id'],additionalProperties:false},
  outputSchema:{type:'object',additionalProperties:false,
    required:['schema_version','episode_id','task_id','result','checks','source_ids','truncated'],
    properties:{schema_version:{type:'integer',const:1},episode_id:{type:'string',pattern:'^[a-f0-9]{64}$'},
      task_id:{type:'string',maxLength:128},result:{enum:['passed','failed','timed_out','unsettled']},
      checks:{type:'array',maxItems:3,items:{type:'object',additionalProperties:false,required:['id','observed'],
        properties:{id:{type:'string',maxLength:36},observed:{enum:['passed','failed','timed_out','unsettled']}}}},
      source_ids:{type:'array',maxItems:3,items:{type:'string',pattern:'^[a-f0-9]{64}$'}},
      truncated:{type:'boolean'}}}
}

export function queryEpisode(binding:Binding,data:unknown) {
  const input=z.strictObject({task_id:task}).safeParse(data)
  requireThat(input.success)
  return transaction(binding,false,p=>episodeSummary(p,input.data.task_id))
}
