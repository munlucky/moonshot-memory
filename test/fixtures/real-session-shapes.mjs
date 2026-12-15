/**
 * 100% synthetic, privacy-safe 4-host session format regression fixtures (Wave 1C).
 *
 * Reproduces the real structural patterns observed in Wave 1B across Codex,
 * Claude Code, AGY (agy_cli / agy_app), and Qwen using purely synthetic
 * PUBLIC_FIXTURE content and caller-supplied temporary directories.
 *
 * Zero personal home paths, zero real session UUIDs, zero real transcripts.
 */

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

export const SYNTHETIC_UUIDS = Object.freeze({
  codexSession: '77777777-7777-4777-8777-777777777777',
  claudeSession: '88888888-8888-4888-8888-888888888888',
  qwenSession: '99999999-9999-4999-8999-999999999999',
  agyCliAuthorized: '11111111-1111-4111-8111-111111111111',
  agyCliToolAndPrivate: '22222222-2222-4222-8222-222222222222',
  agyCliPendingTail: '33333333-3333-4333-8333-333333333333',
  agyCliUnauthorized: '44444444-4444-4444-8444-444444444444',
  agyAppAuthorized: '55555555-5555-4555-8555-555555555555',
  agyAppUnauthorized: '66666666-6666-4666-8666-666666666666'
})

export const PRIVACY_SENTINELS = Object.freeze({
  rawBodies: Object.freeze({
    codex: 'PUBLIC_FIXTURE_RAW_CODEX_SENTINEL_901',
    claudeMain: 'PUBLIC_FIXTURE_RAW_CLAUDE_MAIN_SENTINEL_902',
    claudeSubagent: 'PUBLIC_FIXTURE_RAW_CLAUDE_SUB_SENTINEL_903',
    claudeMeta: 'PUBLIC_FIXTURE_RAW_CLAUDE_META_SENTINEL_904',
    agyCliAuthorized: 'PUBLIC_FIXTURE_RAW_AGY_CLI_AUTH_SENTINEL_905',
    agyCliUnauthorized: 'PUBLIC_FIXTURE_RAW_AGY_CLI_UNAUTH_SENTINEL_906',
    agyAppAuthorized: 'PUBLIC_FIXTURE_RAW_AGY_APP_AUTH_SENTINEL_907',
    agyAppUnauthorized: 'PUBLIC_FIXTURE_RAW_AGY_APP_UNAUTH_SENTINEL_908',
    qwenMain: 'PUBLIC_FIXTURE_RAW_QWEN_MAIN_SENTINEL_909',
    qwenSubagent: 'PUBLIC_FIXTURE_RAW_QWEN_SUB_SENTINEL_910',
    outsideEscape: 'PUBLIC_FIXTURE_RAW_OUTSIDE_ESCAPE_SENTINEL_911'
  }),
  unknownKeys: Object.freeze({
    codexRow: 'syntheticUnknownCodexRowKey',
    codexPayload: 'syntheticUnknownCodexPayloadKey',
    claudeRow: 'syntheticUnknownClaudeRowKey',
    claudeMeta: 'syntheticUnknownClaudeMetaKey',
    agyRow: 'syntheticUnknownAgyRowKey',
    qwenRow: 'syntheticUnknownQwenRowKey'
  }),
  unknownValues: Object.freeze({
    codexRowType: 'synthetic_unknown_codex_row_type',
    codexPayloadType: 'synthetic_unknown_codex_payload_type',
    claudeRowType: 'synthetic_unknown_claude_row_type',
    qwenProvenance: 'synthetic_unknown_qwen_provenance'
  }),
  syntheticSecretsInBody: Object.freeze({
    token: 'sk-syntheticFixtureToken9999',
    email: 'synthetic.fixture@example.invalid',
    bearer: 'Bearer syntheticBearerFixture8888'
  })
})

function ts(sec) {
  return new Date(Date.UTC(2026, 11, 15, 0, 0, sec)).toISOString()
}

function toJsonl(rows) {
  return rows.map(r => JSON.stringify(r)).join('\n') + '\n'
}

function writeTextFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  return Buffer.byteLength(content, 'utf8')
}

function writeZstdJsonl(filePath, rows) {
  mkdirSync(dirname(filePath), { recursive: true })
  const compressed = zstdCompressSync(Buffer.from(toJsonl(rows), 'utf8'))
  writeFileSync(filePath, compressed)
  return compressed.length
}

function codexTurnRows(secStart, userBody, assistantBody, { includeTaskComplete = true } = {}) {
  const rows = [
    {
      timestamp: ts(secStart),
      type: 'event_msg',
      payload: { type: 'task_started' }
    },
    {
      timestamp: ts(secStart + 1),
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'UserMessage',
          id: `u-${secStart}`,
          content: [{ type: 'text', text: userBody }]
        }
      }
    },
    {
      timestamp: ts(secStart + 2),
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'AgentMessage',
          id: `a-${secStart}`,
          content: [{ type: 'Text', text: assistantBody }]
        }
      }
    }
  ]
  if (includeTaskComplete) {
    rows.push({
      timestamp: ts(secStart + 3),
      type: 'event_msg',
      payload: { type: 'task_complete' }
    })
  }
  return rows
}

/**
 * Pure Codex synthetic session row generators covering Wave 1B shapes.
 */
export function codexShapes({
  targetRoot,
  deletedHistoryRoot,
  deletedUnknownRoot,
  approvedSiblingRoot,
  unapprovedSiblingRoot,
  otherProjectRoot
}) {
  const secretSuffix =
    ` ${PRIVACY_SENTINELS.syntheticSecretsInBody.token}` +
    ` ${PRIVACY_SENTINELS.syntheticSecretsInBody.email}` +
    ` ${PRIVACY_SENTINELS.syntheticSecretsInBody.bearer}` +
    ` ${SYNTHETIC_UUIDS.codexSession}`

  const meta = (id, cwd, extraPayload = {}, extraRow = {}) => ({
    timestamp: ts(0),
    type: 'session_meta',
    ...extraRow,
    payload: {
      id,
      cwd,
      runtime_workspace_roots: [cwd],
      ...extraPayload
    }
  })

  return {
    synced: [
      meta(
        SYNTHETIC_UUIDS.codexSession,
        targetRoot,
        { [PRIVACY_SENTINELS.unknownKeys.codexPayload]: 'PUBLIC_FIXTURE_UNKNOWN_PAYLOAD' },
        { [PRIVACY_SENTINELS.unknownKeys.codexRow]: 'PUBLIC_FIXTURE_UNKNOWN_ROW' }
      ),
      {
        timestamp: ts(1),
        type: PRIVACY_SENTINELS.unknownValues.codexRowType,
        payload: { type: PRIVACY_SENTINELS.unknownValues.codexPayloadType }
      },
      ...codexTurnRows(2, `${PRIVACY_SENTINELS.rawBodies.codex}${secretSuffix}`, 'PUBLIC_FIXTURE codex reply')
    ],
    deletedInHistory: [
      meta('codex-deleted-history', deletedHistoryRoot),
      ...codexTurnRows(10, 'PUBLIC_FIXTURE deleted history prompt', 'PUBLIC_FIXTURE deleted history reply')
    ],
    deletedUnknownZst: [
      meta('codex-deleted-unknown-zst', deletedUnknownRoot),
      ...codexTurnRows(20, 'PUBLIC_FIXTURE deleted unknown zst prompt', 'PUBLIC_FIXTURE deleted unknown zst reply')
    ],
    siblingApproved: [
      meta('codex-sibling-approved', approvedSiblingRoot),
      ...codexTurnRows(30, 'PUBLIC_FIXTURE approved sibling prompt', 'PUBLIC_FIXTURE approved sibling reply')
    ],
    siblingUnapproved: [
      meta('codex-sibling-unapproved', unapprovedSiblingRoot),
      ...codexTurnRows(40, 'PUBLIC_FIXTURE unapproved sibling prompt', 'PUBLIC_FIXTURE unapproved sibling reply')
    ],
    otherProject: [
      meta('codex-other-project', otherProjectRoot),
      ...codexTurnRows(50, 'PUBLIC_FIXTURE other project prompt', 'PUBLIC_FIXTURE other project reply')
    ],
    multiWorkspaceRoots: [
      meta('codex-multi-roots', targetRoot, {
        runtime_workspace_roots: [targetRoot, otherProjectRoot]
      }),
      ...codexTurnRows(60, 'PUBLIC_FIXTURE multi root prompt', 'PUBLIC_FIXTURE multi root reply')
    ],
    metaMissing: [
      {
        timestamp: ts(70),
        type: 'event_msg',
        payload: {
          type: 'user_message',
          id: 'u-no-meta',
          message: 'PUBLIC_FIXTURE missing session_meta prompt'
        }
      },
      {
        timestamp: ts(71),
        type: 'event_msg',
        payload: { type: 'task_complete' }
      }
    ],
    postTaskCompleteActivity: [
      meta('codex-trailing-activity', targetRoot),
      ...codexTurnRows(80, 'PUBLIC_FIXTURE completed turn prompt', 'PUBLIC_FIXTURE completed turn reply'),
      {
        timestamp: ts(85),
        type: 'event_msg',
        payload: { type: 'turn_aborted', reason: 'synthetic_interrupt' }
      },
      {
        timestamp: ts(86),
        type: 'event_msg',
        payload: {
          type: 'user_message',
          id: 'u-trailing-86',
          message: 'PUBLIC_FIXTURE trailing user activity after task_complete'
        }
      }
    ],
    noTaskComplete: [
      meta('codex-no-task-complete', targetRoot),
      ...codexTurnRows(90, 'PUBLIC_FIXTURE unfinished prompt', 'PUBLIC_FIXTURE unfinished reply', {
        includeTaskComplete: false
      })
    ],
    archiveSyncedZst: [
      meta('codex-archive-synced-zst', targetRoot),
      ...codexTurnRows(100, 'PUBLIC_FIXTURE archive zst prompt', 'PUBLIC_FIXTURE archive zst reply')
    ],
    archiveDeletedUnknown: [
      meta('codex-archive-deleted-unknown', deletedUnknownRoot),
      ...codexTurnRows(110, 'PUBLIC_FIXTURE archive deleted prompt', 'PUBLIC_FIXTURE archive deleted reply')
    ]
  }
}

/**
 * Pure Claude Code synthetic session shapes covering Wave 1B main, subagent,
 * termination, and sidecar patterns.
 */
export function claudeShapes({ targetRoot }) {
  const secretSuffix =
    ` ${PRIVACY_SENTINELS.syntheticSecretsInBody.token}` +
    ` ${PRIVACY_SENTINELS.syntheticSecretsInBody.email}` +
    ` ${SYNTHETIC_UUIDS.claudeSession}`

  return {
    mainSyncedWithPostTermination: [
      {
        type: 'user',
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        uuid: 'claude-u-1',
        cwd: targetRoot,
        timestamp: ts(10),
        message: {
          role: 'user',
          content: `${PRIVACY_SENTINELS.rawBodies.claudeMain}${secretSuffix}`
        }
      },
      {
        type: 'assistant',
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        uuid: 'claude-a-1',
        cwd: targetRoot,
        timestamp: ts(11),
        [PRIVACY_SENTINELS.unknownKeys.claudeRow]: 'PUBLIC_FIXTURE_UNKNOWN_CLAUDE_ROW',
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'PUBLIC_FIXTURE main end_turn answer' }]
        }
      },
      {
        type: 'system',
        subtype: 'stop_hook_summary',
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        timestamp: ts(12),
        hookCount: 1,
        preventedContinuation: false
      },
      {
        type: 'last-prompt',
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        timestamp: ts(13),
        lastPrompt: 'PUBLIC_FIXTURE last prompt mirror'
      },
      {
        type: 'attachment',
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        timestamp: ts(14)
      },
      {
        type: 'custom-title',
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        timestamp: ts(15),
        customTitle: 'PUBLIC_FIXTURE title'
      },
      {
        type: PRIVACY_SENTINELS.unknownValues.claudeRowType,
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        timestamp: ts(16)
      }
    ],
    mainUnresolvedToolUse: [
      {
        type: 'user',
        sessionId: 'claude-unresolved-session',
        uuid: 'claude-unres-u-1',
        cwd: targetRoot,
        timestamp: ts(20),
        message: { role: 'user', content: 'PUBLIC_FIXTURE run tool request' }
      },
      {
        type: 'assistant',
        sessionId: 'claude-unresolved-session',
        uuid: 'claude-unres-a-1',
        cwd: targetRoot,
        timestamp: ts(21),
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_open_001', name: 'read_file', input: { path: 'PUBLIC_FIXTURE' } }
          ]
        }
      }
    ],
    mainPendingTailRows: [
      {
        type: 'user',
        sessionId: 'claude-pending-session',
        uuid: 'claude-pend-u-1',
        cwd: targetRoot,
        timestamp: ts(30),
        message: { role: 'user', content: 'PUBLIC_FIXTURE pending tail prompt' }
      },
      {
        type: 'assistant',
        sessionId: 'claude-pending-session',
        uuid: 'claude-pend-a-1',
        cwd: targetRoot,
        timestamp: ts(31),
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'PUBLIC_FIXTURE pending tail reply' }]
        }
      }
    ],
    mainPendingTailFragment: '{"type":"assistant","partial_tail":',
    subagentResolvedToolNoFinalAssistant: [
      {
        type: 'user',
        isSidechain: true,
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        agentId: 'agent-sub-wave1b',
        uuid: 'claude-sub-u-1',
        cwd: targetRoot,
        timestamp: ts(40),
        message: { role: 'user', content: PRIVACY_SENTINELS.rawBodies.claudeSubagent }
      },
      {
        type: 'assistant',
        isSidechain: true,
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        agentId: 'agent-sub-wave1b',
        uuid: 'claude-sub-a-1',
        cwd: targetRoot,
        timestamp: ts(41),
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 'toolu_sub_001', name: 'search_files', input: { query: 'PUBLIC_FIXTURE' } }
          ]
        }
      },
      {
        type: 'user',
        isSidechain: true,
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        agentId: 'agent-sub-wave1b',
        uuid: 'claude-sub-tr-1',
        cwd: targetRoot,
        timestamp: ts(42),
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_sub_001', content: 'PUBLIC_FIXTURE tool result payload' }
          ]
        }
      },
      {
        type: 'attachment',
        isSidechain: true,
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        agentId: 'agent-sub-wave1b',
        timestamp: ts(43)
      },
      {
        type: 'assistant',
        isSidechain: true,
        isApiErrorMessage: true,
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        agentId: 'agent-sub-wave1b',
        uuid: 'claude-sub-err-1',
        cwd: targetRoot,
        timestamp: ts(44),
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'PUBLIC_FIXTURE filtered api error' }]
        }
      }
    ],
    subagentNoPublicEvents: [
      {
        type: 'progress',
        isSidechain: true,
        sessionId: SYNTHETIC_UUIDS.claudeSession,
        agentId: 'agent-no-public',
        timestamp: ts(50)
      }
    ],
    pairedMetaJson: {
      agentType: 'research',
      description: PRIVACY_SENTINELS.rawBodies.claudeMeta,
      model: 'synthetic-claude-model',
      [PRIVACY_SENTINELS.unknownKeys.claudeMeta]: 'PUBLIC_FIXTURE_UNKNOWN_META_VALUE'
    },
    orphanMetaJson: {
      agentType: 'research',
      description: 'PUBLIC_FIXTURE orphan sidecar meta',
      model: 'synthetic-claude-model',
      finished: true
    },
    otherJson: {
      [PRIVACY_SENTINELS.unknownKeys.claudeMeta]: 'PUBLIC_FIXTURE_OTHER_JSON_BODY'
    },
    otherText: 'PUBLIC_FIXTURE non-jsonl text note\n'
  }
}

/**
 * Pure AGY synthetic transcript shapes covering authorized public, tool/private,
 * incomplete trailing line, and unauthorized transcripts.
 */
export function agyShapes() {
  const userContent = (body) =>
    `<USER_REQUEST>${body}</USER_REQUEST>\n<ADDITIONAL_METADATA>SYNTHETIC_METADATA</ADDITIONAL_METADATA>`

  const authCliPublic = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: ts(0),
      content: userContent(
        `${PRIVACY_SENTINELS.rawBodies.agyCliAuthorized} ${PRIVACY_SENTINELS.syntheticSecretsInBody.token}`
      )
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(1),
      content: 'PUBLIC_FIXTURE agy_cli authorized reply',
      thinking: 'SYNTHETIC_THINKING_EXCLUDED',
      model: 'synthetic-agy',
      input_tokens: 12,
      cache_read_tokens: 4,
      output_tokens: 8
    }
  ]

  const authCliToolAndPrivate = [
    {
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: ts(10),
      content: 'SYNTHETIC_SYSTEM_STEP'
    },
    {
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: ts(11),
      content: userContent('PUBLIC_FIXTURE agy tool conversation request')
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(12),
      tool_calls: [{ name: 'synthetic_tool', args: { key: 'PUBLIC_FIXTURE' } }],
      truncated_fields: ['tool_calls'],
      thinking: 'SYNTHETIC_TOOL_THINKING'
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts(13),
      content: 'SYNTHETIC_GENERIC_PRIVATE_STEP'
    },
    {
      step_index: 4,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: ts(14)
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(15),
      content: 'PUBLIC_FIXTURE agy final reply after tool steps'
    }
  ]

  const authCliPendingTailRows = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: ts(20),
      content: userContent('PUBLIC_FIXTURE agy incomplete tail prompt')
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(21),
      content: 'PUBLIC_FIXTURE agy incomplete tail reply'
    }
  ]

  const authAppPublic = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: ts(30),
      content: userContent(PRIVACY_SENTINELS.rawBodies.agyAppAuthorized)
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(31),
      content: 'PUBLIC_FIXTURE agy_app authorized reply'
    }
  ]

  return {
    authCliPublic,
    authCliToolAndPrivate,
    authCliPendingTailRows,
    authCliPendingTailFragment: '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE"',
    // Deliberately non-JSON after sentinel so any accidental read/parse would fail loudly
    unauthCliRaw: `${PRIVACY_SENTINELS.rawBodies.agyCliUnauthorized} {MUST_NEVER_BE_READ\n`,
    authAppPublic,
    unauthAppRaw: `${PRIVACY_SENTINELS.rawBodies.agyAppUnauthorized} {MUST_NEVER_BE_READ\n`
  }
}

/**
 * Pure Qwen synthetic session shapes covering Wave 1B main model/tool patterns,
 * summary/resume, sidecar file, and synthetic subagents.
 */
export function qwenShapes({ targetRoot }) {
  const baseMeta = (sessionId, uuid, sec, extra = {}) => ({
    sessionId,
    uuid,
    parentUuid: null,
    cwd: targetRoot,
    gitBranch: 'synthetic-branch',
    version: '0.0.1-synthetic',
    timestamp: ts(sec),
    ...extra
  })

  return {
    mainWithTools: [
      {
        ...baseMeta(SYNTHETIC_UUIDS.qwenSession, 'qwen-sys-1', 0),
        type: 'system',
        provenance: 'system',
        subtype: 'init',
        systemPayload: { mode: 'synthetic' }
      },
      {
        ...baseMeta(SYNTHETIC_UUIDS.qwenSession, 'qwen-u-1', 1),
        type: 'user',
        provenance: 'real_user',
        message: {
          role: 'user',
          parts: [
            {
              text: `${PRIVACY_SENTINELS.rawBodies.qwenMain} ${PRIVACY_SENTINELS.syntheticSecretsInBody.email}`
            }
          ]
        }
      },
      {
        ...baseMeta(SYNTHETIC_UUIDS.qwenSession, 'qwen-a-1', 2),
        type: 'assistant',
        provenance: PRIVACY_SENTINELS.unknownValues.qwenProvenance,
        model: 'synthetic-qwen-model',
        usageMetadata: { totalTokenCount: 42 },
        [PRIVACY_SENTINELS.unknownKeys.qwenRow]: 'PUBLIC_FIXTURE_UNKNOWN_QWEN_KEY',
        message: {
          role: 'model',
          parts: [{ functionCall: { name: 'list_dir', args: { target: 'PUBLIC_FIXTURE' } } }]
        }
      },
      {
        ...baseMeta(SYNTHETIC_UUIDS.qwenSession, 'qwen-tr-1', 3),
        type: 'tool_result',
        provenance: 'tool_result',
        toolCallResult: { ok: true },
        message: {
          role: 'user',
          parts: [{ functionResponse: { name: 'list_dir', response: { items: [] } } }]
        }
      },
      {
        ...baseMeta(SYNTHETIC_UUIDS.qwenSession, 'qwen-a-2', 4),
        type: 'assistant',
        provenance: PRIVACY_SENTINELS.unknownValues.qwenProvenance,
        model: 'synthetic-qwen-model',
        usageMetadata: { totalTokenCount: 64 },
        message: {
          role: 'model',
          parts: [{ text: 'PUBLIC_FIXTURE qwen final model reply without stop_reason' }]
        }
      }
    ],
    mainSummaryResume: [
      {
        ...baseMeta('qwen-summary-session', 'qwen-sum-1', 10),
        type: 'summary',
        provenance: 'summary',
        summary: 'PUBLIC_FIXTURE qwen compact summary'
      },
      {
        ...baseMeta('qwen-summary-session', 'qwen-res-1', 11),
        type: 'user',
        provenance: 'resume',
        isResume: true,
        message: {
          role: 'user',
          parts: [{ text: 'PUBLIC_FIXTURE qwen resumed context' }]
        }
      },
      {
        ...baseMeta('qwen-summary-session', 'qwen-res-u-2', 12),
        type: 'user',
        provenance: 'real_user',
        message: {
          role: 'user',
          parts: [{ text: 'PUBLIC_FIXTURE qwen follow-up request' }]
        }
      },
      {
        ...baseMeta('qwen-summary-session', 'qwen-res-a-2', 13),
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ text: 'PUBLIC_FIXTURE qwen follow-up response' }]
        }
      }
    ],
    sidecarJson: {
      [PRIVACY_SENTINELS.unknownKeys.qwenRow]: 'PUBLIC_FIXTURE_QWEN_SIDECAR'
    },
    subagentSynced: [
      {
        ...baseMeta(SYNTHETIC_UUIDS.qwenSession, 'qwen-sub-u-1', 20, {
          isSidechain: true,
          agentId: 'qwen-sub-agent-1'
        }),
        type: 'user',
        provenance: 'real_user',
        message: {
          role: 'user',
          parts: [{ text: PRIVACY_SENTINELS.rawBodies.qwenSubagent }]
        }
      },
      {
        ...baseMeta(SYNTHETIC_UUIDS.qwenSession, 'qwen-sub-a-1', 21, {
          isSidechain: true,
          agentId: 'qwen-sub-agent-1'
        }),
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ text: 'PUBLIC_FIXTURE qwen subagent reply' }]
        }
      }
    ],
    subagentParentUnknown: [
      {
        ...baseMeta('qwen-sub-orphan-session', 'qwen-sub-orphan-u-1', 30),
        type: 'user',
        provenance: 'real_user',
        message: {
          role: 'user',
          parts: [{ text: 'PUBLIC_FIXTURE qwen subagent without agentId or parentSessionId' }]
        }
      }
    ]
  }
}

/**
 * Materializes a complete isolated 4-host synthetic workspace inside `baseDir`.
 */
export function buildFourHostAuditWorkspace(baseDir, { includeQwenSubagents = false } = {}) {
  const targetRoot = join(baseDir, 'repos', 'target-project')
  const approvedSiblingRoot = join(baseDir, 'repos', 'sibling-approved')
  const unapprovedSiblingRoot = join(baseDir, 'repos', 'sibling-unapproved')
  const otherProjectRoot = join(baseDir, 'repos', 'other-project')
  // Intentionally NOT created on disk:
  const deletedHistoryRoot = join(baseDir, 'repos', 'deleted-in-history')
  const deletedUnknownRoot = join(baseDir, 'repos', 'deleted-unknown')

  for (const dir of [targetRoot, approvedSiblingRoot, unapprovedSiblingRoot, otherProjectRoot]) {
    mkdirSync(dir, { recursive: true })
  }

  // Read-only Moonmem home with bindings & sync-state files (schema_version: 1)
  const moonmemHome = join(baseDir, 'moonmem-home')
  const bindingsFile = join(moonmemHome, 'bindings.json')
  const bindings = [
    {
      project_id: 'proj-target',
      binding_id: 'bind-target',
      root: targetRoot,
      git: { family: 'git-family-target' },
      relay: [{ worktreePath: deletedHistoryRoot }]
    },
    {
      project_id: 'proj-target',
      binding_id: 'bind-sibling-approved',
      root: approvedSiblingRoot,
      git: { family: 'git-family-target' }
    },
    {
      project_id: 'proj-target',
      binding_id: 'bind-sibling-unapproved',
      root: unapprovedSiblingRoot,
      git: { family: 'git-family-target' }
    },
    {
      project_id: 'proj-other',
      binding_id: 'bind-other',
      root: otherProjectRoot,
      git: { family: 'git-family-other' }
    }
  ]
  writeTextFile(bindingsFile, JSON.stringify(bindings, null, 2))
  writeTextFile(
    join(moonmemHome, 'projects', 'proj-target', 'sync-bind-target.json'),
    JSON.stringify({
      schema_version: 1,
      project_id: 'proj-target',
      binding_id: 'bind-target',
      status: 'active'
    })
  )
  writeTextFile(
    join(moonmemHome, 'projects', 'proj-target', 'sync-bind-sibling-approved.json'),
    JSON.stringify({
      schema_version: 1,
      project_id: 'proj-target',
      binding_id: 'bind-sibling-approved',
      status: 'active'
    })
  )
  writeTextFile(
    join(moonmemHome, 'projects', 'proj-target', 'sync-bind-sibling-unapproved.json'),
    JSON.stringify({
      schema_version: 1,
      project_id: 'proj-target',
      binding_id: 'bind-sibling-unapproved',
      status: 'disabled'
    })
  )

  // 1. Codex fixtures
  const codexDir = join(baseDir, 'hosts', 'codex')
  const codexArchiveDir = join(baseDir, 'hosts', 'codex-archive')
  const codex = codexShapes({
    targetRoot,
    deletedHistoryRoot,
    deletedUnknownRoot,
    approvedSiblingRoot,
    unapprovedSiblingRoot,
    otherProjectRoot
  })
  writeTextFile(join(codexDir, '01-synced.jsonl'), toJsonl(codex.synced))
  writeTextFile(join(codexDir, '02-deleted-in-history.jsonl'), toJsonl(codex.deletedInHistory))
  writeZstdJsonl(join(codexDir, '03-deleted-unknown.jsonl.zst'), codex.deletedUnknownZst)
  writeTextFile(join(codexDir, '04-sibling-approved.jsonl'), toJsonl(codex.siblingApproved))
  writeTextFile(join(codexDir, '05-sibling-unapproved.jsonl'), toJsonl(codex.siblingUnapproved))
  writeTextFile(join(codexDir, '06-other-project.jsonl'), toJsonl(codex.otherProject))
  writeTextFile(join(codexDir, '07-multi-workspace-roots.jsonl'), toJsonl(codex.multiWorkspaceRoots))
  writeTextFile(join(codexDir, '08-meta-missing.jsonl'), toJsonl(codex.metaMissing))
  writeTextFile(join(codexDir, '09-post-task-complete-activity.jsonl'), toJsonl(codex.postTaskCompleteActivity))
  writeTextFile(join(codexDir, '10-no-task-complete.jsonl'), toJsonl(codex.noTaskComplete))
  writeZstdJsonl(join(codexArchiveDir, '11-archive-synced.jsonl.zst'), codex.archiveSyncedZst)
  writeTextFile(join(codexArchiveDir, '12-archive-deleted-unknown.jsonl'), toJsonl(codex.archiveDeletedUnknown))

  // 2. Claude Code fixtures
  const claudeDir = join(baseDir, 'hosts', 'claude')
  const claude = claudeShapes({ targetRoot })
  writeTextFile(join(claudeDir, '01-main-synced.jsonl'), toJsonl(claude.mainSyncedWithPostTermination))
  writeTextFile(join(claudeDir, '02-main-unresolved-tool.jsonl'), toJsonl(claude.mainUnresolvedToolUse))
  writeTextFile(
    join(claudeDir, '03-main-pending-tail.jsonl'),
    toJsonl(claude.mainPendingTailRows) + claude.mainPendingTailFragment
  )
  writeTextFile(join(claudeDir, '04-other-config.json'), JSON.stringify(claude.otherJson))
  writeTextFile(join(claudeDir, '05-notes.txt'), claude.otherText)
  writeTextFile(
    join(claudeDir, 'subagents', 'agent-sub1.jsonl'),
    toJsonl(claude.subagentResolvedToolNoFinalAssistant)
  )
  writeTextFile(
    join(claudeDir, 'subagents', 'agent-sub1.meta.json'),
    JSON.stringify(claude.pairedMetaJson)
  )
  writeTextFile(
    join(claudeDir, 'subagents', 'agent-orphan.meta.json'),
    JSON.stringify(claude.orphanMetaJson)
  )
  writeTextFile(
    join(claudeDir, 'subagents', 'agent-no-events.jsonl'),
    toJsonl(claude.subagentNoPublicEvents)
  )

  // 3. AGY fixtures (agy_cli and agy_app)
  const agyCliDir = join(baseDir, 'hosts', 'agy-cli', 'antigravity-cli')
  const agyAppDir = join(baseDir, 'hosts', 'agy-app', 'antigravity')
  const agy = agyShapes()
  const agyTranscriptPath = (productRoot, convId) =>
    join(productRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')

  const agyCliAuthBytes =
    writeTextFile(agyTranscriptPath(agyCliDir, SYNTHETIC_UUIDS.agyCliAuthorized), toJsonl(agy.authCliPublic)) +
    writeTextFile(
      agyTranscriptPath(agyCliDir, SYNTHETIC_UUIDS.agyCliToolAndPrivate),
      toJsonl(agy.authCliToolAndPrivate)
    ) +
    writeTextFile(
      agyTranscriptPath(agyCliDir, SYNTHETIC_UUIDS.agyCliPendingTail),
      toJsonl(agy.authCliPendingTailRows) + agy.authCliPendingTailFragment
    )
  writeTextFile(agyTranscriptPath(agyCliDir, SYNTHETIC_UUIDS.agyCliUnauthorized), agy.unauthCliRaw)
  writeTextFile(join(agyCliDir, 'brain', SYNTHETIC_UUIDS.agyCliAuthorized, 'notes.md'), 'PUBLIC_FIXTURE agy note\n')

  const agyAppAuthBytes = writeTextFile(
    agyTranscriptPath(agyAppDir, SYNTHETIC_UUIDS.agyAppAuthorized),
    toJsonl(agy.authAppPublic)
  )
  writeTextFile(agyTranscriptPath(agyAppDir, SYNTHETIC_UUIDS.agyAppUnauthorized), agy.unauthAppRaw)

  const agyV2Manifest = join(baseDir, 'manifests', 'agy-v2-manifest.json')
  writeTextFile(
    agyV2Manifest,
    JSON.stringify(
      [
        {
          source: 'agy_cli',
          conversations: [
            {
              conversation_id: SYNTHETIC_UUIDS.agyCliAuthorized,
              project_id: 'proj-target',
              binding_id: 'bind-target'
            },
            {
              conversation_id: SYNTHETIC_UUIDS.agyCliToolAndPrivate,
              project_id: 'proj-target',
              binding_id: 'bind-target'
            },
            {
              conversation_id: SYNTHETIC_UUIDS.agyCliPendingTail,
              project_id: 'proj-target',
              binding_id: 'bind-target'
            }
          ]
        },
        {
          source: 'agy_app',
          conversations: [
            {
              conversation_id: SYNTHETIC_UUIDS.agyAppAuthorized,
              project_id: 'proj-target',
              binding_id: 'bind-target'
            }
          ]
        }
      ],
      null,
      2
    )
  )

  const agyLegacyManifest = join(baseDir, 'manifests', 'agy-legacy-manifest.json')
  writeTextFile(
    agyLegacyManifest,
    JSON.stringify(
      [
        {
          source: 'agy_cli',
          conversations: [
            {
              conversation_id: SYNTHETIC_UUIDS.agyCliAuthorized,
              project_id: 'proj-target',
              binding_id: 'bind-target',
              verified_finals: []
            }
          ]
        },
        {
          source: 'agy_app',
          conversations: [
            {
              conversation_id: SYNTHETIC_UUIDS.agyAppAuthorized,
              project_id: 'proj-target',
              binding_id: 'bind-target',
              verified_finals: []
            }
          ]
        }
      ],
      null,
      2
    )
  )

  // 4. Qwen fixtures
  const qwenDir = join(baseDir, 'hosts', 'qwen')
  const qwen = qwenShapes({ targetRoot })
  writeTextFile(join(qwenDir, '01-main-tools.jsonl'), toJsonl(qwen.mainWithTools))
  writeTextFile(join(qwenDir, '02-main-summary-resume.jsonl'), toJsonl(qwen.mainSummaryResume))
  writeTextFile(join(qwenDir, '03-sidecar.json'), JSON.stringify(qwen.sidecarJson))
  if (includeQwenSubagents) {
    writeTextFile(join(qwenDir, 'subagents', 'qwen-sub-synced.jsonl'), toJsonl(qwen.subagentSynced))
    writeTextFile(
      join(qwenDir, 'subagents', 'qwen-sub-parent-unknown.jsonl'),
      toJsonl(qwen.subagentParentUnknown)
    )
  }

  return {
    baseDir,
    targetRoot,
    approvedSiblingRoot,
    unapprovedSiblingRoot,
    otherProjectRoot,
    deletedHistoryRoot,
    deletedUnknownRoot,
    moonmemHome,
    bindingsFile,
    codexDir,
    codexArchiveDir,
    claudeDir,
    agyCliDir,
    agyAppDir,
    agyV2Manifest,
    agyLegacyManifest,
    qwenDir,
    expectedAuthorizedBytes: {
      agy_cli: agyCliAuthBytes,
      agy_app: agyAppAuthBytes
    }
  }
}

/**
 * Creates an outside directory containing a sensitive sentinel file and links
 * a Windows junction / POSIX directory symlink inside `hostRoot` pointing to it.
 */
export function attachEscapeJunction(outsideRoot, linkPath) {
  mkdirSync(outsideRoot, { recursive: true })
  mkdirSync(dirname(linkPath), { recursive: true })
  writeFileSync(
    join(outsideRoot, 'escaped-secret.jsonl'),
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'escaped-secret-id',
        body: PRIVACY_SENTINELS.rawBodies.outsideEscape
      }
    }) + '\n',
    'utf8'
  )
  symlinkSync(outsideRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  return linkPath
}
