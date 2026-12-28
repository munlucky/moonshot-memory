import { z } from '../../domain/z.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { requireThat } from '../../domain/records.js'
import type { Binding } from '../../store/bindings.js'
import { transaction } from '../../store/session-index.js'
import { createRequire } from 'node:module'

const recordIdsSchema = {
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: 128 },
  minItems: 1,
  maxItems: 5,
  uniqueItems: true
}

export const episodeTool: Tool = {
  name: 'memory_episode_v1',
  description: 'Inspect one task’s local check outcomes and source IDs using either task_id or record_ids from memory_recall or memory_resume. Refuses ambiguous multi-task IDs. No transcript or work status.',
  inputSchema: {
    type: 'object',
    properties: {
      task_id: { type: 'string', minLength: 1, maxLength: 128 },
      record_ids: recordIdsSchema
    },
    minProperties: 1,
    maxProperties: 1,
    additionalProperties: false
  },
  outputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['schema_version', 'episode_id', 'task_id', 'result', 'checks', 'source_ids', 'truncated'],
    properties: {
      schema_version: { type: 'integer', const: 1 },
      episode_id: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      task_id: { type: 'string', maxLength: 128 },
      result: { enum: ['passed', 'failed', 'timed_out', 'unsettled'] },
      checks: {
        type: 'array',
        maxItems: 3,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'observed'],
          properties: {
            id: { type: 'string', maxLength: 36 },
            observed: { enum: ['passed', 'failed', 'timed_out', 'unsettled'] }
          }
        }
      },
      source_ids: {
        type: 'array',
        maxItems: 3,
        items: { type: 'string', pattern: '^[a-f0-9]{64}$' }
      },
      truncated: { type: 'boolean' }
    }
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false
  }
}

export const qwenEpisodeTool: Tool = {
  ...episodeTool,
  description: 'Inspect one task’s local check outcomes and source IDs from record_ids returned by memory_recall or memory_resume. Refuses ambiguous multi-task IDs. No transcript or work status.',
  inputSchema: {
    type: 'object',
    properties: {
      record_ids: recordIdsSchema
    },
    required: ['record_ids'],
    additionalProperties: false
  }
}

const recordIdList = z.array(z.string().min(1).max(128)).min(1).max(5).refine(ids => new Set(ids).size === ids.length)
const episodeInput = z.union([
  z.strictObject({ task_id: z.string().min(1).refine(value=>[...value].length<=128) }),
  z.strictObject({ record_ids: recordIdList })
])

export function queryEpisode(binding: Binding, data: unknown) {
  const input = episodeInput.safeParse(data)
  requireThat(input.success)
  const {episodeSummary,episodeSummaryByRecords} = createRequire(import.meta.url)('../../store/episodes.js') as typeof import('../../store/episodes.js')
  return transaction(binding, false, p =>
    'task_id' in input.data
      ? episodeSummary(p, input.data.task_id)
      : episodeSummaryByRecords(p, input.data.record_ids)
  )
}
