# Wave 1B: 4호스트 실제 세션 형식 조사 및 기준선 대조 리포트

- **조사 일자**: 2026-12-15
- **기준 커밋**: `0fb15ae` (`src/` 무변경, `sync-state.json` `schema_version: 1` 무변경)
- **실행 도구**: `research/session-format-audit.mjs` (`audit_mode: read_only_4stage`, `schema_version: 1`)
- **실제 조사 실행 여부**: **EXECUTED (로컬 승인 범위 읽기 전용 실측 완료)**
  - 1단계(메타데이터) → 2단계(승인 범위 읽기 전용 구조 조사) → 3단계(allowlist 기반 익명화 집계) → 4단계(비노출 자가 검증 통과 후 리포트 작성) 파이프라인을 준수했다.
  - 실제 세션 본문(`.jsonl`, `.jsonl.zst`, `transcript.jsonl`)을 모델 문맥에 직접 읽거나 출력하지 않았으며, 호스트 디렉터리와 `<MOONMEM_HOME>`에 대한 쓰기 작업은 `0건`이다.
  - 익명화 JSON 출력 자가 검증(`sanitization_self_check`): `ok: true`, `violation_count: 0`.

---

## 1. 조사 범위 및 바인딩 문맥 (읽기 전용)

로컬 `<MOONMEM_HOME>`의 승인된 범위 매니페스트(`codex`, `codex_archive`, `claude`, `qwen`)와 단일 대상 프로젝트 체크아웃(`<TARGET_BINDING_ROOT>`), 그리고 AGY 1단계 메타데이터 대상 루트(`<AGY_CLI_BRAIN_ROOT>`, `<AGY_APP_BRAIN_ROOT>`)를 명시적 CLI 인수로 전달해 조사했다. AGY v2 대화별 승인 매니페스트는 존재하지 않았으므로 임의 승인을 생성하지 않았고, 미승인 AGY 대화 본문은 `0 bytes`도 읽지 않았다.

| 항목 | 실측 값 | 비고 |
|---|---:|---|
| `configured_roots_count` | 1 | 단일 승인 대상 `<TARGET_BINDING_ROOT>` |
| `bindings_file_loaded` | `true` | `<MOONMEM_HOME>`의 `bindings.json` 읽기 전용 로드 |
| `bindings_loaded_count` | 7 | 로컬에 등록된 전체 바인딩 수 |
| `sibling_worktrees_detected` | 2 | `git worktree list` 기준 활성 형제 worktree 수 |
| `approved_siblings_detected` | 0 | 수집 승인(`status: active`)이 있는 형제 worktree 수 |
| `historical_target_roots_count` | 1 | 대상 프로젝트 바인딩 이력 루트 수 |
| `symlink_or_junction_blocked` (전 호스트 합계) | 0 | 심볼릭 링크·junction 범위 이탈 차단 0건 |
| `unsafe_entries` / `read_errors` (전 호스트 합계) | 0 / 0 | 하드링크 이상 및 읽기 오류 0건 |

### 1.1 호스트별 조사 규모 요약

| 호스트 | 구성 출처 | 1단계 총 파일 수 | 2단계 분석 대상 | 2단계 읽은 바이트 | 호환성 / 관찰 상태 |
|---|---|---:|---:|---:|---|
| **Codex** | `codex`, `codex_archive` | 398 | 398 | 737,699,335 | 실측 완료 |
| **Claude Code** | `claude`, `claude_subagents` | 312 | 243 (`.jsonl` 125 + `.meta.json` 118) | 91,471,293 | 실측 완료 |
| **AGY** | `agy_cli`, `agy_app` | 554 (`transcript.jsonl`) | 0 (미승인 554건 본문 미열람) | 0 | **`NOT_AUTHORIZED`** |
| **Qwen** | `qwen`, `qwen_subagents` | 13 | 13 (`qwen_subagents` 0) | 482,175 | 본 대화 실측 완료 / 서브에이전트 **`NOT_OBSERVED`** |
| **합계** | 4호스트 (10출처) | **1,277** | **654** | **829,652,803** | `sanitization_self_check: ok (0 violations)` |

> AGY `stage1_metadata`의 `other_files_in_root`(`agy_cli` 3,852건, `agy_app` 33,816건)는 `brain/<uuid>/.system_generated/logs/transcript.jsonl` 계약 대상 외 파일이므로 분류 매트릭스 모수(`1,277`건)에서 분리 집계했다.

---

## 2. 기준선 대조표 (`0fb15ae` 기준)

| 호스트 | 기준선 항목 | 기준선 수치 | 실측 수치 | 증감 (`실측 - 기준선`) | 실측 상세 및 증감 원인 |
|---|---|---:|---:|---:|---|
| **Codex** | 보류 (`held`) | `238` | `241` | `+3` | `codex_jsonl` 0, `codex_zst` 90 (`+0`), `codex_archive_jsonl` 13 (기준 10 대비 `+3`), `codex_archive_zst` 138 (`+0`). `241`건 전부 `held:PROJECT_UNKNOWN` (`CWD_DELETED_UNKNOWN`). 동기화 가능 `8`건(기존 7 synced + 1 partial → 현재 8 synced, 0 partial), 타 프로젝트 제외 `149`건. |
| **Claude Code** | 보류 (`held`) | `188` | `188` | `0` | `claude` 메인 5건(기타 `.json` 2, 기타 확장자 3) + `claude_subagents` 183건(1:1 대응 `.meta.json` 118, 기타 `.json` 64, `NO_PUBLIC_EVENTS` 1) = 정확히 `188`건. |
| **Claude Code** | 미완료 (`partial:INCOMPLETE_TURN`) | `118` | `118` | `0` | 메인 `0`건, `claude_subagents` `118`건(100%). 동기화 가능 메인 세션 `6`건, 타 프로젝트 제외 `0`건. |
| **AGY** | 승인 표본 / 호환성 | 승인 없음 | 승인 `0` (`agy_cli` 239 / `agy_app` 315 미승인) | `0` | 두 출처 모두 v2 대화별 승인 매니페스트 미제공으로 `NOT_AUTHORIZED`. 본문 읽기 `0 bytes`. 호환성 완료로 판정하지 않음. |
| **Qwen** | 정상 수집 (`synced`) | `13` | `13` | `0` | 본 대화 `13`건 전원 `synced`, 보류 `0`, 미완료 `0`, 제외 `0`. `qwen_subagents` 표본 `0`건(`NOT_OBSERVED`). |

---

## 3. 전체 3축 분류 매트릭스 (`baseline_verdict` / `observed_cause` / `recommended_action`)

전체 `1,277`건(`classification_matrix` 18개 행)의 3축 분류 결과다.

| 호스트 | 출처 (`source`) | 기존 파서 판정 (`baseline_verdict`) | 실측 원인 (`observed_cause`) | 권장 처리 (`recommended_action`) | 건수 |
|---|---|---|---|---|---:|
| `codex` | `codex_jsonl` | `synced` | `OK_SYNCABLE` | `keep_synced` | 8 |
| `codex` | `codex_jsonl` | `excluded:PROJECT_MISMATCH` | `CWD_OTHER_PROJECT` | `silent_exclude_other_project` | 11 |
| `codex` | `codex_zst` | `excluded:PROJECT_MISMATCH` | `CWD_OTHER_PROJECT` | `silent_exclude_other_project` | 72 |
| `codex` | `codex_zst` | `held:PROJECT_UNKNOWN` | `CWD_DELETED_UNKNOWN` | `hold_unrecoverable` | 90 |
| `codex` | `codex_archive_jsonl` | `excluded:PROJECT_MISMATCH` | `CWD_OTHER_PROJECT` | `silent_exclude_other_project` | 10 |
| `codex` | `codex_archive_jsonl` | `held:PROJECT_UNKNOWN` | `CWD_DELETED_UNKNOWN` | `hold_unrecoverable` | 13 |
| `codex` | `codex_archive_zst` | `excluded:PROJECT_MISMATCH` | `CWD_OTHER_PROJECT` | `silent_exclude_other_project` | 56 |
| `codex` | `codex_archive_zst` | `held:PROJECT_UNKNOWN` | `CWD_DELETED_UNKNOWN` | `hold_unrecoverable` | 138 |
| `claude` | `claude` | `synced` | `OK_SYNCABLE` | `keep_synced` | 6 |
| `claude` | `claude` | `held:UNSUPPORTED_FORMAT` | `NON_JSONL_OTHER_JSON` | `review_unknown_format` | 2 |
| `claude` | `claude` | `held:UNSUPPORTED_FORMAT` | `NON_JSONL_OTHER_EXT` | `review_unknown_format` | 3 |
| `claude` | `claude_subagents` | `held:UNSUPPORTED_FORMAT` | `SIDECAR_META_JSON_PAIRED` | `silent_exclude_sidecar` | 118 |
| `claude` | `claude_subagents` | `held:UNSUPPORTED_FORMAT` | `NON_JSONL_OTHER_JSON` | `review_unknown_format` | 64 |
| `claude` | `claude_subagents` | `held:NO_PUBLIC_EVENTS` | `NO_PUBLIC_EVENTS` | `hold_unrecoverable` | 1 |
| `claude` | `claude_subagents` | `partial:INCOMPLETE_TURN` | `INCOMPLETE_STOP_REASON_TOOL_USE_RESOLVED_NO_FINAL_ASSISTANT` | `wait_active_turn` | 118 |
| `agy` | `agy_cli` | `blocked:AGY_CLI_NO_READ_ONLY_EXPORT` | `NOT_AUTHORIZED` | `collect_after_approval` | 239 |
| `agy` | `agy_app` | `blocked:AGY_APP_NO_READ_ONLY_EXPORT` | `NOT_AUTHORIZED` | `collect_after_approval` | 315 |
| `qwen` | `qwen` | `synced` | `OK_SYNCABLE` | `keep_synced` | 13 |
| **합계** | | | | | **1,277** |

---

## 4. 호스트별 상세 조사 결과

### 4.1 Codex (`codex`, `codex_archive`)

#### 4.1.1 파일 형식·크기·출처 분포 (1단계)
- **총 파일 수**: `398`건 (심볼릭 링크·junction 차단 `0`, 안전 위반 `0`, 읽기 오류 `0`)
- **형식·출처 분포**:
  - 일반 JSONL (`.jsonl`): `42`건 (`codex_jsonl` 19, `codex_archive_jsonl` 23)
  - 압축 JSONL (`.jsonl.zst`): `356`건 (`codex_zst` 162, `codex_archive_zst` 194) — 전체의 **89.4%**가 Zstd 압축 파일
- **크기 분포**: `10KB-100KB` 223건, `100KB-1MB` 118건, `1MB-10MB` 50건, `10MB-64MB` 4건, `>64MB` 3건.
  - 디스크 크기 `>64MB` 파일 3건이 관측되었다. 이번 조사에서는 해당 파일들이 첫 행(`session_meta`)의 `cwd` 검사에서 먼저 `PROJECT_UNKNOWN` 또는 `PROJECT_MISMATCH`로 판정되어 `SOURCE_TOO_LARGE`로 표면화되지 않았으나, 향후 대상 프로젝트 귀속 시 64 MiB 상한 초과(`SOURCE_TOO_LARGE`) 가능성을 염두에 두어야 한다.

#### 4.1.2 `PROJECT_UNKNOWN` / `PROJECT_MISMATCH` 원인 분해 및 귀속·승인 분리

| 원인 분류 | 건수 | 기존 파서 판정 | 귀속·승인 해석 |
|---|---:|---|---|
| `OK_SYNCABLE` (`CWD_MATCHED`) | 8 | `synced` | `<TARGET_BINDING_ROOT>`와 실경로 일치 |
| `META_MISSING` | 0 | — | 관측되지 않음 (`session_meta` 누락 0건) |
| `CWD_MISSING` | 0 | — | 관측되지 않음 |
| `CWD_DELETED_IN_BINDING_HISTORY` (대상 프로젝트 / 타 프로젝트) | 0 / 0 | — | `bindings.json` 이력과 일치하는 삭제 `cwd` 0건 |
| `CWD_DELETED_UNKNOWN` | 241 | `held:PROJECT_UNKNOWN` | 디스크에 존재하지 않는 삭제 경로이며 `bindings.json` 이력에도 미등록 (예: 임시·일회성 worktree 또는 삭제된 작업 폴더). 기존 보류 `238`건 대비 `codex_archive_jsonl`에서 `+3`건 증가해 `241`건. |
| `CWD_SIBLING_WORKTREE_APPROVED` | 0 | — | 활성 형제 worktree 중 승인된 바인딩 `0`건 (`approved_siblings_detected: 0`) |
| `CWD_SIBLING_WORKTREE_UNAPPROVED` | 0 | — | `git worktree list`에서 활성 형제 worktree `2`건을 감지했으나 현재 조사 대상 Codex 파일 중 해당 경로를 가리키는 세션은 `0`건 |
| `CWD_OTHER_PROJECT` | 149 | `excluded:PROJECT_MISMATCH` | 디스크에 실존하는 타 프로젝트 경로(`codex_jsonl` 11, `codex_zst` 72, `codex_archive_jsonl` 10, `codex_archive_zst` 56) |
| `MULTI_WORKSPACE_ROOTS` (1차 판정 / 구조 관측) | 0 / **12** | (선행 `cwd` 실패로 마스킹) | 1차 오류 원인으로 집계된 건수는 `0`이나, 2단계 구조 관측에서 `files_with_multi_workspace_roots: 12`건 확인 (`runtime_workspace_roots` 최종 분포: `"1"` 387, `"2"` 9, `"absent"` 2). 대상 프로젝트 세션에서 재현 시 `PROJECT_UNKNOWN` 유발 가능. |
| `LEGACY_OR_OTHER` | 0 | — | 관측되지 않음 |

#### 4.1.3 `task_complete` 종료 신호 및 구조 집계 (2단계)
- **`task_complete` 분포 (전체 398건 기준)**:
  - `with_task_complete`: `376`건 (94.5%)
  - `without_task_complete`: `22`건 (5.5%)
  - `activity_after_last_task_complete`: `8`건 (2.0%)
  - `with_turn_aborted`: `32`건 (8.0%, `turn_aborted` 이벤트 총 34회)
  - `with_pending_bytes`: `0`건
- **allowlist 기반 행·페이로드 구조**:
  - `row_types`: `event_msg` 65,692 / `response_item` 63,157 / `UNKNOWN_VALUE` 21,272 / `turn_context` 1,452 / `session_meta` 404 / `compacted` 115.
    - 398개 파일에서 `session_meta`가 `404`회 등장해 일부 파일에 복수 `session_meta` 행이 존재함이 확인되었다(대상 프로젝트 세션에 출현할 경우 `0fb15ae`는 `MIXED_SESSION`으로 보류).
  - `payload_types` 주요 항목: `item_completed` 41,222 / `token_count` 20,536 / `custom_tool_call` 16,944 / `custom_tool_call_output` 16,940 / `reasoning` 15,037 / `message` 9,035 / `function_call_output` 2,404 / `function_call` 2,220 / `UNKNOWN_VALUE` 1,418 / `task_started` 1,351 / `task_complete` 1,316 / `agent_message` 342 / `web_search_call` 50 / `turn_aborted` 34.
  - 미등록 키 집계: `unknown_row_key_count: 199,927`, `unknown_payload_key_count: 360,285`.

---

### 4.2 Claude Code (`claude`, `claude_subagents`)

#### 4.2.1 비-JSONL 파일 분류 및 `.meta.json` 구조 (기준선 보류 `188`건과 정확 일치)
- **총 파일 수**: `312`건 (`subagents/` 디렉터리 `1`개, 심볼릭 링크·안전 위반·읽기 오류 각 `0`건)
- **확장자 분포**: `.jsonl` 125건(메인 6 + 서브에이전트 119), `.meta.json` 118건, `.json` 66건, `.txt` 2건, `other_extension` 1건.
- **비-JSONL 187건 + JSONL 보류 1건 = 총 188건 분해**:
  - `SIDECAR_META_JSON_PAIRED`: **118건** — `subagents/` 내부의 `.meta.json` `118`건 전부가 동일 stem의 `.jsonl` 파일과 **1:1 대응**한다(`meta_json_orphan: 0`). 반대로 `.meta.json`이 없는 `subagents/*.jsonl`은 정확히 `1`건(`jsonl_in_subagents_without_meta: 1`)이며, 이 1건이 유일한 `held:NO_PUBLIC_EVENTS` 파일이다.
  - `NON_JSONL_OTHER_JSON`: **66건** — 메인 `claude` 2건, `claude_subagents` 64건. 현재 allowlist 구조 조사가 적용되지 않은 일반 `.json`이므로 Wave 2에서 스키마·용도 확인 전까지 무조건 silent exclude하지 않고 `review_unknown_format`으로 분류한다.
  - `NON_JSONL_OTHER_EXT`: **3건** — 메인 `claude`의 `.txt` 2건 및 `other_extension` 1건(`review_unknown_format`).
  - `NO_PUBLIC_EVENTS`: **1건** — `claude_subagents`의 미대응 `.jsonl` 1건(`hold_unrecoverable`).
- **`.meta.json` allowlist 키 구조 (`118`건 전수 검사, `parse_errors: 0`)**:
  - `agentType`: 118 / 118 (100%)
  - `description`: 118 / 118 (100%)
  - `model`: 118 / 118 (100%)
  - `finished`: **6 / 118 (5.1%)**
  - `unknown_key_count`: `944` (파일당 평균 8개의 비-allowlist 키 존재)
  - **종료 증명 필드 존재 여부 판정**: allowlist 종료 키(`finished`)는 **6/118건에서만 관측**되었고 나머지 **112/118건에서는 종료 증명 필드가 미확인**이다. 따라서 `.meta.json`만으로 서브에이전트 118건 전체의 종료를 증명할 수 없다.

#### 4.2.2 전체 스트림 종료 구조 분석 (전 행 순회, mtime 미사용)

기준선 `partial:INCOMPLETE_TURN` `118`건과 실측 `118`건이 정확히 일치하며(`delta: 0`), **118건 전부 `claude_subagents`에서 발생**했다. 메인 세션(`6`건)과 서브에이전트(`119`건) 사이에 결정적인 구조 차이가 확인되었다.

| 분석 축 | 전체 `.jsonl` (125건) | 메인 `claude` (6건) | 서브에이전트 `claude_subagents` (119건) | 미완료 한정 (`partial`, 118건) |
|---|---:|---:|---:|---:|
| `synced` / `partial` / `other` | 6 / 118 / 1 | **6 / 0 / 0** | **0 / 118 / 1** | 0 / 118 / 0 |
| 마지막 유효 `assistant.stop_reason` | `end_turn` 6, `tool_use` 118, `none` 1 | **`end_turn` 6 (100%)** | **`tool_use` 118**, `none` 1 | **`tool_use` 118 (100%)** |
| `last_end_turn_present` / `absent` | 6 / 119 | **6 / 0** | **0 / 119** | **0 / 118** |
| 마지막 `user` vs `assistant` 위치 | `assistant_after_user` 6, `tool_result_user_after_assistant` 118, `no_assistant` 1 | **`assistant_after_user` 6** | **`tool_result_user_after_assistant` 118**, `no_assistant` 1 | **`tool_result_user_after_assistant` 118 (100%)** |
| `tool_use` ↔ `tool_result` 대응 | `all_matched` 121, `unmatched` 3, `no_tool_use` 1 | `all_matched` 3, `unmatched` 3 (미매칭 21 / 총 509 호출, 498 결과) | **`all_matched` 118**, `unmatched` **0**, `no_tool_use` 1 (미매칭 **0** / 총 546 호출, 657 결과) | **`all_matched` 118 (100%)**, 미매칭 **0** |
| 마지막 `assistant` 이후 후속 행 수 | `1`행: 6, `2-3`행: 105, `4-10`행: 12, `11+`행: 1 | `2-3`행: 1, `4-10`행: 4, `11+`행: 1 | `1`행: 6, `2-3`행: 104, `4-10`행: 8 | `1`행: 6, `2-3`행: 104, `4-10`행: 8 |
| 마지막 `end_turn` 이후 후속 행 수 | `2-3`행: 1, `4-10`행: 4, `11+`행: 1 | `2-3`행: 1, `4-10`행: 4, `11+`행: 1 | 해당 없음 (`end_turn` 0건) | 해당 없음 |
| 미완성 끝줄 (`pendingBytes > 0`) | **0건** | **0건** | **0건** | **0건** |

#### 4.2.3 종료 신호 이후 후속 이벤트 및 핵심 발견
1. **메인 세션 (6/6 `synced`)**:
   - 6건 모두 마지막 유효 `assistant`가 `stop_reason: "end_turn"`으로 종료되며, 그 뒤에 `2~11+`개의 후처리 행(`UNKNOWN_VALUE` 25, `attachment` 10, `last-prompt` 6, `system`[`subtype: stop_hook_summary`] 6, `custom-title` 2, `agent-name` 1)이 기록된다.
   - `0fb15ae` 파서는 `summary`, `user`, `assistant`, `tool_result` 외 행 유형을 무시하므로 메인 세션 6건은 후속 메타 이벤트가 있어도 정상적으로 `synced` 판정을 유지한다.
   - 참고: 정상 종료된 메인 세션 중 3건에서는 스트림 중간에 미매칭 `tool_use` 21건이 남아 있었으나 최종 `assistant`의 `end_turn`으로 턴이 완결되었다.
2. **서브에이전트 (118/118 `partial:INCOMPLETE_TURN`, 1건 `held:NO_PUBLIC_EVENTS`)**:
   - 미완료 118건 **전부**(`100%`)에서 `stop_reason: "end_turn"`이 단 한 번도 기록되지 않았고(`0/118`), 마지막 유효 `assistant`의 `stop_reason`은 `tool_use`였다.
   - 동시에 118건 **전부**에서 모든 `tool_use`(총 546건)에 대응하는 `tool_result`(총 657건)가 후속 `user` 행으로 완결되어 미매칭 `tool_use`는 `0`건이었으며, `pendingBytes`도 `0`건이었다.
   - 마지막 유효 `assistant` 이후 기록된 후속 행(`1~10`행)은 `user`(`tool_result`) 118건, `attachment` 120건, `UNKNOWN_VALUE` 20건, 그리고 필터링된 `assistant` 8건(`row_keys.isApiErrorMessage: 8`과 일치)으로 구성된다.
   - 전체 `claude` 스트림의 `row_types`에는 `UNKNOWN_VALUE` 3,574건, `attachment` 2,033건, `result` 104건 등이 포함되며 `unknown_row_key_count`는 49,522건이다.
   - **결론**: `118`건의 미완료 원인은 `pendingBytes`나 미해결 `tool_use`가 아니라 **`INCOMPLETE_STOP_REASON_TOOL_USE_RESOLVED_NO_FINAL_ASSISTANT`**(도구 결과까지 기록되었으나 후속 최종 `assistant`의 `end_turn`이 없는 서브에이전트 종료 패턴)다. 다만 최종 `assistant` 부재 상태가 진행 중 턴인지 종료된 서브에이전트인지 스트림 단독으로 확정할 명시 신호가 아직 증명되지 않았으므로(mtime 추정 금지, `.meta.json` `finished`는 6/118만 존재), 현재 권장 처리는 보수적으로 `wait_active_turn`으로 유지하고 Wave 2에서 결정적 종료 근거를 검증해야 한다.

---

### 4.3 AGY (`agy_cli`, `agy_app`) — `NOT_AUTHORIZED`

`src/adapters/sessions/agy-scope.ts`의 대화별 명시 승인 경계를 준수해, 승인 매니페스트(`--agy-manifest`)가 없는 모든 AGY 대화는 **1단계 메타데이터 건수·크기만 집계**하고 **2단계 본문을 `0 bytes`도 열지 않았다**.

| 항목 | `agy_cli` (`antigravity-cli`) | `agy_app` (`antigravity`) |
|---|---:|---:|
| `compatibility_status` | **`NOT_AUTHORIZED`** | **`NOT_AUTHORIZED`** |
| `manifest_entry_present` / `v2_conversations_declared` | `false` / `false` | `false` / `false` |
| `legacy_verified_finals_blocked` | `false` | `false` |
| `blocked_reason` | `AGY_CLI_NO_READ_ONLY_EXPORT` | `AGY_APP_NO_READ_ONLY_EXPORT` |
| `approved_conversation_count_in_manifest` | 0 | 0 |
| UUID 대화 디렉터리 수 (`conversation_dirs_uuid`) | 240 | 315 |
| `transcript.jsonl` 파일 수 | **239** | **315** |
| 루트 내 기타 파일 수 (`other_files_in_root`) | 3,852 | 33,816 |
| 심볼릭 링크 차단 / 안전 위반 / 읽기 오류 | 0 / 0 / 0 | 0 / 0 / 0 |
| `transcript.jsonl` 크기 분포 | `1B-1KB` 15, `1KB-10KB` 79, `10KB-100KB` 68, `100KB-1MB` 77 | `1KB-10KB` 7, `10KB-100KB` 195, `100KB-1MB` 96, `1MB-10MB` 17 |
| 2단계 읽은 바이트 (`bytes_read_total`) | **0** | **0** |
| 승인 표본 분석 건수 / 미승인 스킵 건수 | 0 / 239 | 0 / 315 |
| 2단계 스텝 구조 (`step.type`, `source`, `status`, `truncated_fields`, `tool_calls`, `step_index`, `created_at`, `0fb15ae` 거절 사유) | **`NOT_AUTHORIZED`** | **`NOT_AUTHORIZED`** |

- **판정 원칙**: Wave 1B에서 승인된 AGY 표본은 `0`건이므로, `agy_cli`와 `agy_app`의 실제 파서 호환성은 **완료로 판정하지 않고 `NOT_AUTHORIZED`로 명시**한다. (`research/session-agy-sources.md`의 과거 Phase A 정적 표본 5건 관찰은 Wave 1B 승인 실측을 대체하지 않는다.)

---

### 4.4 Qwen (`qwen`, `qwen_subagents`)

- **기준선 대조**: 기준선 `13`건 정상 수집 대비 실측 `13`건 `synced` (`delta_synced: 0`), 보류 `0`, 미완료 `0`, 제외 `0`.
- **1단계 메타데이터**:
  - 총 파일 수 `13`건, 전부 `.jsonl` (`10KB-100KB` 구간 13건), 부가 파일 `0`건, `subagents/` 디렉터리 `0`개, 심볼릭 링크·안전 위반·읽기 오류 각 `0`건.
- **2단계 구조 집계 (`bytes_read_total: 482,175`, 총 308행)**:
  - `row_types`: `system` 154, `tool_result` 71, `assistant` 70, `user` 13.
  - `message_roles`: `user` 84 (`user` 13 + `tool_result` 71), `model` 70 (모든 `assistant` 행이 `message.role: "model"` 사용).
  - `provenance`: `system` 154, `tool_result` 71, `UNKNOWN_VALUE` 70 (`assistant` 행의 비-allowlist 값), `real_user` 13 (`user` 행 100%가 `real_user`).
  - `stop_reasons`: **`missing` 70 / 70 (100%)** — `assistant` 행에 `stop_reason` / `finishReason` 필드가 존재하지 않는다. `0fb15ae` 파서는 텍스트 블록이 있고 `functionCall`이 없는 `assistant` 행을 턴 종료로 판정해 `13/13`을 정상 `synced` 처리한다.
  - `parts_stats`: `rows_with_parts` 154, `text_parts` 42, `functionCall_parts` 71, `functionResponse_parts` 71 (71:71 완전 대응), `thought_parts` 0, `tool_use_parts` 0, `tool_result_parts` 0, `inlineData_parts` 0, `other_part_entries` 0.
  - `row_keys`: 전 행(308) 공통으로 `cwd`, `gitBranch`, `parentUuid`, `provenance`, `sessionId`, `timestamp`, `type`, `uuid`, `version`이 존재하며, `message` 154, `subtype` 154, `systemPayload` 154, `toolCallResult` 71, `model` 70, `usageMetadata` 70이 관측되었다. `unknown_row_key_count: 70` (`assistant` 행당 1건).
- **서브에이전트 상태**: **`NOT_OBSERVED`** (`subagent_files: 0`, `subagents_dirs_found: 0`). 실제 표본이 없으므로 Claude 서브에이전트 구조와의 유사성을 추정하지 않는다.

---

## 5. 미관측(`NOT_OBSERVED`) 및 미승인(`NOT_AUTHORIZED`) 항목 목록

| 대상 | 항목 | 상태 | 근거 및 제한 |
|---|---|---|---|
| **AGY (`agy_cli`)** | 239개 `transcript.jsonl`의 2단계 스텝 구조 및 `0fb15ae` 파서 거절 사유 | `NOT_AUTHORIZED` | v2 대화별 승인 매니페스트 미제공, 본문 읽기 `0 bytes` |
| **AGY (`agy_app`)** | 315개 `transcript.jsonl`의 2단계 스텝 구조 및 `0fb15ae` 파서 거절 사유 | `NOT_AUTHORIZED` | v2 대화별 승인 매니페스트 미제공, 본문 읽기 `0 bytes` |
| **Qwen (`qwen_subagents`)** | 서브에이전트 디렉터리·파일 형식·종료 구조·부모 연결 | `NOT_OBSERVED` | 승인 범위 내 `subagents/` 0개, 서브에이전트 파일 0건 |
| **Codex** | 활성 형제 worktree(`CWD_SIBLING_WORKTREE_APPROVED` / `UNAPPROVED`) 및 `CWD_DELETED_IN_BINDING_HISTORY` 실표본 | `NOT_OBSERVED` | 활성 형제 worktree 2건은 감지되었으나 현재 Codex 파일 중 해당 경로를 가리키는 표본 0건, 바인딩 이력 일치 삭제 경로 0건 |
| **Claude Code** | `subagents/*.meta.json` 112/118건의 종료 증명 필드 및 기타 `.json` 66건 내부 스키마 | `NOT_OBSERVED` | `.meta.json` allowlist 종료 키(`finished`)는 6/118건에서만 관측; 일반 `.json` 66건은 allowlist 스키마 미확정 |

---

## 6. Wave 2 구현 입력 명세

### 6.1 호스트별 Sidecar Allowlist 명세

| 호스트 / 출처 | 대상 패턴 | 관측 건수 | Wave 2 권장 처리 | 불변 조건 |
|---|---|---:|---|---|
| `claude_subagents` | `subagents/<stem>.meta.json` (동일 `<stem>.jsonl`과 1:1 대응 시) | 118 | `silent_exclude_sidecar` (보류 잡음에서 제거, 별도 카운터만 유지) | 대응 `.jsonl`이 없는 고아 `.meta.json`은 계속 `review_unknown_format` / 보류 유지 |
| `claude` / `claude_subagents` | 기타 `.json` (66건: 메인 2, 서브에이전트 64), `.txt` (2건), 기타 확장자 (1건) | 69 | `review_unknown_format` 유지 | 정체·스키마 검증 전까지 일괄 silent exclude 금지 |
| `codex` / `qwen` | 비-JSONL 부가 파일 | 0 | 현행 `UNSUPPORTED_FORMAT` 보류 유지 | 신규 부가 파일 출현 시 가시성 유지 |

### 6.2 Claude Code 종료 판정 규칙 후보
1. **메인 세션 (`claude`)**: 현행 `assistant` + `stop_reason === "end_turn"` 기준 유지(6/6 정상 수집, 후속 `stop_hook_summary`/`last-prompt`/`attachment` 무시 동작 정상).
2. **서브에이전트 (`claude_subagents`, 118건 전원 `INCOMPLETE_STOP_REASON_TOOL_USE_RESOLVED_NO_FINAL_ASSISTANT`)**:
   - **금지 사항**: `mtime` 기반 경과 시간 추정 금지, `.meta.json`의 `finished` 필드 단독 신뢰 금지(`6/118`건에서만 관측).
   - **Wave 2 검증 후보**:
     - 후보 A (부모-자식 교차 종료 근거): 부모 메인 세션 JSONL에 해당 서브에이전트(`agentId`) 호출에 대응하는 완료 `tool_result`가 기록되고, 서브에이전트 스트림에 `pendingBytes === 0` 및 미매칭 `tool_use === 0`이 확인되는 경우에만 결정적 종료로 승격하는 방안 검토.
     - 후보 B (비-allowlist 후속 행 스키마 조사): 서브에이전트 말미에 관측된 `attachment` 120건, `UNKNOWN_VALUE` 20건, `isApiErrorMessage` 8건 및 `.meta.json` 미등록 키(944건)를 로컬 승인 표본에서 구조 allowlist로 확장 검토해 공식 종료 마커 유무를 확인.
     - 결정적 종료 근거가 입증되기 전까지는 `wait_active_turn` 보수 판정을 유지해 오수집을 방지한다.

### 6.3 Codex 귀속·승인 분리 및 파서 보강 명세

| 범주 | 관측 건수 | 프로젝트 귀속 가능 여부 | 수집 승인 여부 | Wave 2 처리 규칙 |
|---|---:|---|---|---|
| `<TARGET_BINDING_ROOT>` 일치 | 8 | 확정 (`CWD_MATCHED`) | 승인됨 | `keep_synced` |
| 타 프로젝트 실존 경로 (`CWD_OTHER_PROJECT`) | 149 | 타 프로젝트 확정 | 미승인 (대상 외) | `silent_exclude_other_project` |
| 삭제된 `cwd` — 바인딩 이력 없음 (`CWD_DELETED_UNKNOWN`) | 241 | 불명 | 미승인 | `hold_unrecoverable` 유지. 추측 귀속 금지. (운영 가시성 개선: 보류 사유를 `PROJECT_UNKNOWN` 하위 코드 `CWD_DELETED_UNKNOWN`으로 세분화 표시) |
| 삭제된 `cwd` — 바인딩 이력 존재 (`CWD_DELETED_IN_BINDING_HISTORY`) | 0 (미관측) | 이력상 귀속 후보 | **별도 승인 필요** | `restore_candidate_needs_approval` (`LIFECYCLE.md` 준수: 자동 수집 금지). 향후 바인딩/Relay 실행 시 worktree 이력 보존을 검토. |
| 활성 형제 worktree (`CWD_SIBLING_WORKTREE`) | 0 (활성 형제 2건 감지) | 동일 Git 저장소 | **승인 분리 (자동 전파 금지)** | 승인된 형제(`sync` 활성)와 미승인 형제를 분리 집계하고, 미승인 형제는 명시 승인 전까지 `collect_after_approval` 유지 |
| 복수 `runtime_workspace_roots` / 복수 `session_meta` / `>64MB` | 12 / (404행/398파일) / 3 | 개별 검사 필요 | 조건부 | 대상 프로젝트 세션에서 `runtime_workspace_roots`가 2개 이상이거나 `session_meta`가 중복되는 경우의 명시적 보류·진단 코드 유지(`parser_multi_root_review`), `>64MB` 상한 초과 시 기존 `SOURCE_TOO_LARGE` 유지 |

### 6.4 AGY 승인 흐름 입력 명세
- 로컬에 존재하는 후보 규모: `agy_cli` `239`건(`conversation_dirs_uuid: 240`), `agy_app` `315`건(`conversation_dirs_uuid: 315`), 합계 `554`건.
- **Wave 2 진입 전제**:
  1. `agy-scope.ts`의 v2 대화별 명시 승인 경계 유지 (`conversations` 배열의 `conversation_id` + `project_id` + `binding_id` 매칭, 구 `verified_finals` 필드는 빈 배열 포함 `AGY_REAPPROVAL_REQUIRED`로 즉시 차단).
  2. 사용자가 직접 선택한 소수 대화에 대해 v2 승인 매니페스트를 생성·적용(`session sync enable --dry-run` → `--apply <digest>`)한 뒤, `agy_cli`와 `agy_app`을 각각 독립적으로 2단계 실측해야 호환성 상태를 `NOT_AUTHORIZED`에서 승격할 수 있다.
  3. 본문 열람 전 경로·대화 ID·바인딩 대조 및 `full_reconcile=ENABLED`, `incremental_offset=DISABLED` 원칙을 유지한다.

### 6.5 Qwen 분기 및 Allowlist 유지보수 항목
- `qwen` 본 대화 13건은 현행 `0fb15ae` 파서로 `100%` 정상 수집되며(`message.role: "model"`, `stop_reason` 부재 시 텍스트 존재 + `functionCall` 부재 기반 종료 판정, `functionCall`/`functionResponse` 71:71 매칭), 기존 완료 판정 규칙을 유지해야 한다.
- `assistant` 행 70건에서 관측된 `provenance: UNKNOWN_VALUE`(70건)와 `unknown_row_key_count: 70`(행당 1키)은 Wave 2에서 스키마 드리프트 모니터링 대상으로 둔다.
- `qwen_subagents`는 `NOT_OBSERVED` 상태이므로 Wave 2에서 Claude 서브에이전트 규칙을 암묵 복사하지 않고, 실제 `qwen_subagents` 표본이 관측될 때까지 별도 분기 가드(`PARENT_UNKNOWN` 보수 보류 포함)를 유지한다.
