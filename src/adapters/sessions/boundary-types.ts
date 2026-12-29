import type { StateProof } from '../../store/state-proof.js'

export type BoundaryKind = 'switch' | 'end' | 'idle'

export type SessionTerminalHint = {
  terminal: boolean
  archived: boolean
}

export type BoundaryStage =
  | 'before_boundary_pending'
  | 'before_episode_commit'
  | 'before_boundary_confirm'
  | 'before_proposal_commit'

export type BoundaryOptions = {
  idleMs?: number
  now?: number
  sessionKeys?: string[]
  incremental?: boolean
  terminalBySession?: Map<string, SessionTerminalHint>
  dryRun?: boolean
  checkApproval?: () => void
  busyTimeoutMs?: number
  abortOnBusy?: boolean
  // Looks at the stored files that this run took before. They count while no other connection has committed.
  proof?: StateProof
  onStage?: (stage: BoundaryStage) => void
}

export type RecoveredBoundaryEvent = {
  session_key: string
  task_id: string
  episode_id?: string
  boundary: BoundaryKind
  first_seq: number
  last_seq: number
  processed: number
}

export type BoundaryFailure = {
  session_key: string
  task_id: string
  boundary: BoundaryKind
  first_seq: number
  last_seq: number
  code: string
}

export type BoundaryRecoveryReport = {
  recovered: number
  already_confirmed: number
  skipped_no_evidence: number
  conflicts: number
  failed: BoundaryFailure[]
  proposal_ids: string[]
  held: HeldRange[]
  events: RecoveredBoundaryEvent[]
}

export type HeldRange = {
  session_key: string
  first_seq: number
  last_seq: number
  reason: 'AMBIGUOUS_TASK' | 'MISSING_TASK' | 'TASK_MISMATCH'
}
