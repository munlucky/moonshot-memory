import { join } from 'node:path'
import {
  agyShapes, claudeShapes, codexShapes, qwenShapes,
  PRIVACY_SENTINELS as markers, SYNTHETIC_UUIDS as ids
} from '../../test/fixtures/real-session-shapes.mjs'

// Hand-labelled selected events. Never derive expectations from audit or parser output.
// Each tuple is [host event id, role, masking, selected body, tool status].
export function parserGold() {
  return [
    { id: 'CX-main', host: 'codex', session: ids.codexSession, terminal: true, events: [
      ['u-2', 'user', 'masked', 'Atlas [email 1]'],
      ['a-2', 'assistant', 'clear', 'PUBLIC_FIXTURE codex reply']
    ] },
    { id: 'CX-other', host: 'codex', reject: 'PROJECT_MISMATCH', status: 'excluded', events: [] },
    { id: 'CL-main', host: 'claude', session: ids.claudeSession, terminal: true, events: [
      ['claude-u-1', 'user', 'masked', 'PUBLIC_FIXTURE_RAW_CLAUDE_MAIN_SENTINEL_902 [API key 1] [email 1] 88888888-8888-4888-8888-888888888888'],
      ['claude-a-1', 'assistant', 'clear', 'PUBLIC_FIXTURE main end_turn answer']
    ] },
    { id: 'CL-child', host: 'claude', session: ids.claudeSession, agent: 'agent-sub-wave1b',
      terminal: false, audit: 'partial:INCOMPLETE_TURN', events: [
        ['claude-sub-u-1', 'subagent', 'clear', 'PUBLIC_FIXTURE_RAW_CLAUDE_SUB_SENTINEL_903'],
        ['claude-sub-a-1', 'tool', 'metadata', null, 'started'],
        ['claude-sub-tr-1', 'tool', 'metadata', null, 'unknown']
      ] },
    { id: 'CL-meta', host: 'claude', reject: 'SIDECAR_META_JSON', status: 'excluded',
      audit: 'held:UNSUPPORTED_FORMAT', events: [] },
    { id: 'CL-tail', host: 'claude', session: 'claude-pending-session', terminal: false,
      pending: true, status: 'partial', reason: 'INCOMPLETE_TURN', events: [
        ['claude-pend-u-1', 'user', 'clear', 'PUBLIC_FIXTURE pending tail prompt'],
        ['claude-pend-a-1', 'assistant', 'clear', 'PUBLIC_FIXTURE pending tail reply']
      ] },
    { id: 'AG-cli', host: 'agy', session: ids.agyCliAuthorized, terminal: false, events: [
      [null, 'user', 'masked', 'Atlas [API key 1]'],
      [null, 'assistant', 'clear', 'PUBLIC_FIXTURE agy_cli authorized reply']
    ] },
    { id: 'AG-app', host: 'agy', session: ids.agyAppAuthorized, terminal: false, events: [
      [null, 'user', 'clear', 'PUBLIC_FIXTURE_RAW_AGY_APP_AUTH_SENTINEL_907'],
      [null, 'assistant', 'clear', 'PUBLIC_FIXTURE agy_app authorized reply']
    ] },
    { id: 'AG-denied', host: 'agy', reject: 'PROJECT_UNKNOWN', status: 'held', events: [] },
    { id: 'QW-main', host: 'qwen', session: ids.qwenSession, terminal: true, duplicates: 1, events: [
      ['qwen-u-1', 'user', 'masked', 'Atlas [email 1]'],
      ['qwen-a-2', 'assistant', 'clear', 'PUBLIC_FIXTURE qwen final model reply without stop_reason']
    ] },
    // These two child formats are synthetic only. No observed Qwen child corpus.
    { id: 'QW-child', host: 'qwen', session: ids.qwenSession, agent: 'qwen-sub-agent-1',
      terminal: false, status: 'partial', reason: 'INCOMPLETE_TURN', events: [
        ['qwen-sub-u-1', 'subagent', 'clear', 'PUBLIC_FIXTURE_RAW_QWEN_SUB_SENTINEL_910']
      ] },
    { id: 'QW-orphan', host: 'qwen', reject: 'PARENT_UNKNOWN', status: 'held', events: [] }
  ]
}

export const appendedGold = [
  ['u-100', 'user', 'clear', 'PUBLIC_FIXTURE archive zst prompt'],
  ['a-100', 'assistant', 'clear', 'PUBLIC_FIXTURE archive zst reply']
]

const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
const transcript = id => join('brain', id, '.system_generated', 'logs', 'transcript.jsonl')

export function parserInputs(targetRoot, otherProjectRoot) {
  const cx = codexShapes({ targetRoot, otherProjectRoot })
  const cl = claudeShapes({ targetRoot })
  const ag = agyShapes()
  const qw = qwenShapes({ targetRoot })
  const { email, token } = markers.syntheticSecretsInBody
  cx.synced[3].payload.item.content[0].text = 'Atlas ' + email
  ag.authCliPublic[0].content = '<USER_REQUEST>Atlas ' + token + '</USER_REQUEST><ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>'
  qw.mainWithTools[1].message.parts[0].text = 'Atlas ' + email
  const user = qw.mainWithTools[1]
  return {
    files: [
      ['CX-main', 'codex', 'main.jsonl', jsonl(cx.synced)],
      ['CX-other', 'codex', 'other.jsonl', jsonl(cx.otherProject)],
      ['CL-main', 'claude', 'main.jsonl', jsonl(cl.mainSyncedWithPostTermination)],
      ['CL-child', 'claude', 'subagents/agent-a.jsonl', jsonl(cl.subagentResolvedToolNoFinalAssistant)],
      ['CL-meta', 'claude', 'subagents/agent-a.meta.json', JSON.stringify(cl.pairedMetaJson)],
      ['CL-tail', 'claude', 'tail.jsonl', jsonl(cl.mainPendingTailRows) + cl.mainPendingTailFragment],
      ['AG-cli', 'agy_cli', transcript(ids.agyCliAuthorized), jsonl(ag.authCliPublic)],
      ['AG-app', 'agy_app', transcript(ids.agyAppAuthorized), jsonl(ag.authAppPublic)],
      ['AG-denied', 'agy_cli', transcript(ids.agyCliUnauthorized), ag.unauthCliRaw],
      ['QW-main', 'qwen', 'main.jsonl', jsonl([user, user, qw.mainWithTools.at(-1)])],
      ['QW-child', 'qwen', 'subagents/child.jsonl', jsonl(qw.subagentSynced.slice(0, 1))],
      ['QW-orphan', 'qwen', 'subagents/orphan.jsonl', jsonl(qw.subagentParentUnknown)]
    ],
    append: jsonl(cx.archiveSyncedZst.slice(1))
  }
}
