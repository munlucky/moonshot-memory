import type { ParserContext, SessionBatch } from '../../domain/session.js'
import type { SessionTerminalHint } from './boundary-types.js'

export const TERMINAL_CONFIRMED_REASON = 'TERMINAL_CONFIRMED'

export type CollectionDecisionInput = {
  host: SessionBatch['host']
  child: boolean
  unknownParent: boolean
  pendingBytes: number
  terminalTurn: boolean
  validEventCount: number
  hasPriorCursor?: boolean
}

export type CollectionDecision = {
  canStore: boolean
  canAdvanceCursor: boolean
  terminal: boolean
  reason?: string
}

// Single pure collection decision contract shared across batch, sync, read, and boundary paths.
export function decideCollection(input: CollectionDecisionInput): CollectionDecision {
  if (input.unknownParent) {
    return { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'PARENT_UNKNOWN' }
  }
  if (input.host === 'agy') {
    if (input.pendingBytes > 0) {
      return { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'AGY_INCOMPLETE_TURN' }
    }
    if (input.validEventCount <= 0) {
      return { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'NO_PUBLIC_EVENTS' }
    }
    return { canStore: true, canAdvanceCursor: false, terminal: false }
  }
  if (input.pendingBytes > 0) {
    return { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'INCOMPLETE_TURN' }
  }
  if (input.host === 'claude' && input.child) {
    if (input.validEventCount > 0) {
      return { canStore: true, canAdvanceCursor: true, terminal: input.terminalTurn }
    }
    if (input.hasPriorCursor) {
      return { canStore: false, canAdvanceCursor: true, terminal: input.terminalTurn }
    }
    return { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'NO_PUBLIC_EVENTS' }
  }
  if (!input.terminalTurn) {
    return { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'INCOMPLETE_TURN' }
  }
  if (input.validEventCount > 0) {
    return { canStore: true, canAdvanceCursor: true, terminal: true }
  }
  if (input.hasPriorCursor) {
    return { canStore: false, canAdvanceCursor: true, terminal: true }
  }
  return { canStore: false, canAdvanceCursor: false, terminal: false, reason: 'NO_PUBLIC_EVENTS' }
}

export type TerminalHintInput = {
  host: SessionBatch['host']
  source?: string
  child?: boolean
  status?: 'synced' | 'partial' | 'held' | 'excluded' | 'blocked'
  parser?: Pick<ParserContext, 'finished' | 'child'>
  archived?: boolean
  observedTerminal?: boolean
  reason?: string
}

// Shared terminal-hint restoration invariant for sync.ts and boundary.ts.
// AGY is always false, parser.finished preserves false, and snapshot-less Claude child sessions
// remain false without explicit termination evidence (synced alone is not termination evidence).
export function resolveTerminalHint(input: TerminalHintInput): SessionTerminalHint {
  if (input.host === 'agy') {
    return { terminal: false, archived: false }
  }
  if (input.status !== undefined && input.status !== 'synced') {
    return { terminal: false, archived: false }
  }
  const archived = Boolean(
    input.archived ||
    (input.source ? input.source.includes('archive') || input.source.endsWith('_zst') : false)
  )
  const isChild = Boolean(
    input.child ||
    input.parser?.child ||
    input.source === 'claude_subagents' ||
    input.source === 'qwen_subagents'
  )
  if (input.observedTerminal !== undefined) {
    return { terminal: input.observedTerminal, archived }
  }
  if (input.parser !== undefined) {
    return { terminal: input.parser.finished, archived }
  }
  if (input.host === 'claude' && isChild) {
    return { terminal: input.reason === TERMINAL_CONFIRMED_REASON, archived }
  }
  return { terminal: true, archived }
}
