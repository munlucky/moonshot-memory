import { z } from './z.js'

const id = z.string().min(1).max(128)
export const sha = z.string().regex(/^[0-9a-f]{40}$/)
export const timestamp = z.iso.datetime({precision:3})
export const verification = z.object({
  sliceId:id, attemptId:id, phase:z.enum(['slice','final_gate']),
  commandIndex:z.number().int().nonnegative().nullable(), passed:z.boolean(),
  exitCode:z.number().int().nullable(), timedOut:z.boolean(), processSettled:z.boolean()
})
export const attempt = z.object({
  sliceId:id.nullish(), attemptCommitSha:sha.nullish(), turnSettled:z.boolean(),
  restoreAction:z.enum(['none','keep','restore_checkpoint']), restoredToSha:sha.nullish()
})
export const decision = z.object({
  role:z.enum(['jev','investigation','advisor']), trigger:id, action:id.nullish(), sourceAttemptId:id.nullish()
})
export const state = z.object({
  agent:z.enum(['codex','claude','agy','qwen','ade']),
  status:z.enum(['running','paused_clarification','paused_blocked','paused_judge_unavailable',
    'halted_unsettled','halted_budget','completed']),
  executionPhase:z.enum(['preparation','slice_execution','final_gate']), activeSliceId:id.nullish(),
  startBaselineSha:sha, verifiedCheckpointSha:sha.nullish(), finalCommitSha:sha.nullish(),
  landed:z.boolean(), slices:z.array(z.object({
    sliceId:id,status:z.enum(['pending','active','completed']),verifiedCommitSha:sha.nullish()
  }))
})
export const snapshotFields = {
  run_id:id, as_of:timestamp, phase:state.shape.executionPhase, status:state.shape.status,
  landed:z.boolean(), agent:state.shape.agent, startBaselineSha:sha,
  activeSliceId:id.nullish(), verifiedCheckpointSha:sha.nullish(), finalCommitSha:sha.nullish(),
  slices:state.shape.slices, attempts:z.array(attempt.extend({
    id,timestamp,eventType:z.enum(['attempt','preserved_changes'])
  })), decisions:z.array(decision.extend({id}))
}
export const relayFields = {
  source:z.literal('relay'),run_id:id,event_id:id,observed_at:timestamp,
  observed:z.enum(['passed','failed','timed_out','unsettled']), label:id,
  attempt_id:id,slice_id:id,phase:verification.shape.phase,command_index:verification.shape.commandIndex,
  passed:z.boolean(),exit_code:verification.shape.exitCode,timed_out:z.boolean(),process_settled:z.boolean()
}
