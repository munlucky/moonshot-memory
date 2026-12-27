import test from 'node:test'
import assert from 'node:assert/strict'
import {setup} from './auto-setup.mjs'
import {withProject} from '../dist/store/project.js'
import {propose} from '../dist/domain/knowledge.js'
import {handoff} from '../dist/domain/handoffs.js'

test('A04 masked field lengths are input errors',async t=>{
  const { binding } = setup(t)

  // 1593 + 7 = 1600 chars (passes Ajv input validator maxLength: 1600).
  // safeText replaces "a@b.co" (6) with "[email 1]" (9) => 1603 chars => schema.parse throws ZodError (STORE_ERROR in MCP/CLI).
  const claim1600 = 'x'.repeat(1593) + ' a@b.co'
  let proposeError = null
  try {
    withProject(binding, p => propose(p, {
      request_id: 'req-1',
      task_id: 't1',
      kind: 'preference',
      basis: 'user_statement',
      claim: claim1600,
      evidence_ids: []
    }))
  } catch (err) {
    proposeError = { name: err?.name, code: err?.code ?? 'UNCAUGHT_STORE_ERROR', message: String(err?.message ?? err).slice(0, 160) }
  }

  // plan step maxLength is 400: 393 + 7 = 400 chars -> 403 chars after safeAll -> ZodError
  const step400 = 'y'.repeat(393) + ' a@b.co'
  let handoffError = null
  try {
    withProject(binding, p => handoff(p, {
      request_id: 'h-1',
      task_id: 't1',
      progress: 'started',
      next_action: 'continue',
      goal: 'finish task',
      plan: [step400],
      evidence_ids: []
    }))
  } catch (err) {
    handoffError = { name: err?.name, code: err?.code ?? 'UNCAUGHT_STORE_ERROR', message: String(err?.message ?? err).slice(0, 160) }
  }

  assert.equal(proposeError?.code,'INVALID_INPUT')
  assert.equal(handoffError?.code,'INVALID_INPUT')
})
