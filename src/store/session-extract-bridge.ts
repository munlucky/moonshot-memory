import { inputDigest } from '../domain/records.js'
import { propose } from '../domain/knowledge.js'
import {
  EXTRACT_SYSTEM_PROMPT,
  serializeSessionsForExtraction,
  verifyExtractedKnowledge,
  type RawSession,
  type VerifiedKnowledge
} from '../domain/session-extract.js'
import type { Binding } from './bindings.js'
import { withProject } from './project.js'
import { sessionStatus, showSession } from './sessions.js'

export type ExtractBridgeOptions = {
  maxSessions?: number
  maxAssistantChars?: number
  taskId?: string
  apply?: boolean
}

// Reads stored, masked/clear session events from the project's SQLite/segment store
// into RawSession[] for extraction and deterministic grounding verification.
export function loadStoredSessionsForExtraction(
  binding: Binding,
  opts: { maxSessions?: number; maxAssistantChars?: number } = {}
): RawSession[] {
  const maxSessions = opts.maxSessions ?? 60
  const maxAssistantChars = opts.maxAssistantChars ?? 400
  const status = sessionStatus(binding)
  const list = status.sessions.slice(-maxSessions)
  const sessions: RawSession[] = []

  for (const row of list) {
    const key = String(row.session_key)
    const events: RawSession['events'] = []
    let from = 0
    while (true) {
      const page = showSession(binding, key, from, 100)
      for (const e of page.events) {
        if (e.masking !== 'clear' && e.masking !== 'masked') continue
        if (!e.body) continue
        if (e.role === 'user') {
          events.push({ role: 'user', body: e.body })
        } else if (e.role === 'assistant') {
          events.push({ role: 'assistant', body: e.body.slice(0, maxAssistantChars) })
        } else {
          events.push({ role: 'tool', body: e.body.slice(0, maxAssistantChars) })
        }
      }
      if (!page.more || page.events.length === 0) break
      from += page.events.length
    }
    if (events.length) {
      sessions.push({ id: key.slice(0, 12), events })
    }
  }
  return sessions
}

export function serializeStoredSessions(binding: Binding, opts: ExtractBridgeOptions = {}) {
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  return {
    sessions: sessions.length,
    prompt: EXTRACT_SYSTEM_PROMPT,
    transcript: serializeSessionsForExtraction(sessions)
  }
}

export function verifyAndApplyExtracted(
  binding: Binding,
  candidates: unknown,
  opts: ExtractBridgeOptions = {}
): {
  sessions: number
  verified: VerifiedKnowledge[]
  proposals: Array<{ proposal_id: string; claim: string; type: string }>
} {
  const sessions = loadStoredSessionsForExtraction(binding, opts)
  const verified = verifyExtractedKnowledge(candidates, sessions)
  const proposals: Array<{ proposal_id: string; claim: string; type: string }> = []

  if (opts.apply && verified.length) {
    const taskId = opts.taskId ?? 'session-extract'
    withProject(binding, p => {
      for (const item of verified) {
        const request_id = 'ext-' + inputDigest('extract-propose', [taskId, item.type, item.claim]).slice(0, 24)
        const res = propose(p, {
          task_id: taskId,
          request_id,
          kind: item.type === 'choice' ? 'decision' : 'preference',
          basis: 'user_statement',
          claim: item.claim,
          evidence_ids: []
        })
        proposals.push({ proposal_id: res.proposal_id, claim: item.claim, type: item.type })
      }
    })
  }

  return { sessions: sessions.length, verified, proposals }
}
