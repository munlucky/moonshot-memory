# 6개 프로젝트 × 10개 출처 대조 및 격리 복원 리허설 (Stage 8 · 검수 15)

- 기준 일시: 2026-12-13 (Windows · Node v24.18.0)
- 기준 계약: [SOT §10](../docs/SOT.md), [ROLLOUT](../docs/sot/ROLLOUT.md), [CLIENTS](../docs/sot/CLIENTS.md), [기준선](session-completion-baseline.md), [P6 격리 검증](local-session-p6.md)
- 실행 도구: `node research/session-rollout.mjs --reconcile-isolated` ([session-rollout.mjs](session-rollout.mjs)), [batch.ts](../src/adapters/sessions/batch.ts)

## 판정 요약 (격리 리허설과 실홈 이관 분리)

| 구분 | 판정 | 근거 및 한계 |
|---|---|---|
| 격리 6개 프로젝트 × 10개 출처 대조 및 백업/복원 리허설 | **PASS** | 임시 홈 전용(`live_home_touched: false`), 6개 프로젝트 109파일·72고유 세션(`6+48+6+6+6=72`)·182신규 사건·재실행 신규 `0`·자동 승인 `0`·오프라인 L4 재색인 복원·타 프로젝트 위키 `65/65` 및 근거 `65/65` 차단·보호 자료 유출 `0`건 확인 |
| 실홈(`~/.moonshot-memory`) 6개 프로젝트 수집·대조·이관 | **BLOCKED / NOT_RUN** | 작업 트리 격리 경계 및 사용자 승인 전 실홈 쓰기 금지 원칙에 따라 실홈·실제 호스트 파일 미변경. 미확인 실홈 수치는 `0`으로 간주하지 않음 |
| `agy_cli` / `agy_app` 수집 | **BLOCKED (fail-closed)** | 검증 가능한 읽기 전용 내보내기 출처 미확보로 각각 `AGY_CLI_NO_READ_ONLY_EXPORT`, `AGY_APP_NO_READ_ONLY_EXPORT` 유지 |
| 사용자 위키 승인 / `main` 반영 / 설치 / 원격 공유 | **NOT_RUN** | 자동 승인·자동 병합·자동 push 금지 원칙 유지. 신규 발견 후보 6건은 격리본에서 모두 `pending` 상태로 유지 |

> 전체 검수 15의 **격리 검증과 대조 도구는 PASS**이나, 실홈 적용·사용자 승인·실제 호스트 72회 검증이 남아 있으므로 **전체 인수 PASS는 선언하지 않는다.**

---

## 1. 격리 리허설 절차 및 불변식 검증

[ROLLOUT](../docs/sot/ROLLOUT.md) 확대 순서 그대로 6개 프로젝트 각각에 대해 원격 없는 임시 Git 저장소와 격리 홈(`home-source` → `home-rehearsal`)을 생성해 아래 단계를 검증했다.

1. **기준선 백업 복사**: [history-profiles.ts](../src/cli/history-profiles.ts) 기준의 13건 승인 v1 위키와 13건 L1 검사를 `home-source`에 구성한 뒤, 디코딩·재직렬화 없이 바이트 단위 SHA-256 검증 복사본을 `home-rehearsal`에 복제. 리허설 전후 `home-source` 원본 불변 확인.
2. **미리보기 무쓰기 및 원본 불변**: `batchSources` 미리보기 단계에서 `sessions/` 신규 파일 0건 확인. 적용 전후 입력 소스 파일 전체 SHA-256 불변 확인(호스트 파일 삭제·수정 없음).
3. **재적용 멱등성**: 적용 직후 동일 manifest로 재실행 시 6개 프로젝트 × 10개 출처 모두 `rerun_new = 0`, `stored = 0` 확인.
4. **호스트 분리·순서·분기·부모·근거 대조**:
   - Codex·Claude·Qwen이 동일한 합성 `session_id`를 사용해도 프로젝트·호스트별 고유 `session_key` 54개(`6 × 9`)가 모두 분리됨.
   - Claude 주 세션에서 `seq` 순서와 분기(`parent_event_key`가 동일 사용자 이벤트를 가리키는 두 분기 응답) 보존 확인.
   - Claude·Qwen 하위 세션(`claude_subagents`, `qwen_subagents`)의 `parent_session_key`가 각 호스트 주 세션 키와 정확히 일치하고, 부모 식별자가 없는 하위 파일은 `PARENT_UNKNOWN`으로 격리됨.
   - L1 검사 근거(`evidence_id`)와 명시적으로 연결한 `derive(..., discover: true)` 실행 시 프로젝트당 L2 경험 1건과 미승인 후보 1건이 생성되며 승인 위키는 증가하지 않음(`auto_approved_wikis = 0`).
5. **오프라인 L4 `session reindex` 복원**: 프로젝트별 합성 소스 폴더 전체와 `index.sqlite`(+WAL/SHM)를 삭제한 뒤 `rebuildSessions`를 실행해 54개 세션 및 전체 사건 해시, L2 경험, SDK stdio `memory_recall` 기준 응답 해시가 적용 전과 100% 일치함을 확인(미승인 후보는 `memory_recall` 비노출 유지).
6. **프로젝트 간 격리**: 각 프로젝트에서 타 5개 프로젝트의 위키 ID(`65/65`)와 근거 ID(`65/65`)가 모두 `unavailable_ids`로 차단되고, 타 프로젝트 바인딩의 `showSession`은 `INVALID_REFERENCE`로 거부됨.

---

## 2. 프로젝트별 총계 및 지식/검토 집계 (격리 리허설)

### 2-1. 프로젝트별 L0 세션 대조 요약

모든 행에서 `unique_sessions = existing + new + partial + held + excluded` 등식이 성립한다.

| 순서 | 프로젝트 | files | unidentified | unique | existing | new | partial | held | excluded | new_events | body_held | masked | rerun_new |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `moonshot-memory` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 28 | 1 | 1 | 0 |
| 2 | `moonshot-relay` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 28 | 1 | 1 | 0 |
| 3 | `moon-blog` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 32 | 3 | 1 | 0 |
| 4 | `ontology-knowledge-platform` | 19 | 5 | 12 | 1 | 8 | 1 | 1 | 1 | 30 | 2 | 1 | 0 |
| 5 | `공인중개사 시험준비` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 30 | 2 | 1 | 0 |
| 6 | `ai-reunion-saju` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 34 | 4 | 1 | 0 |
| **합계** | **6개 프로젝트** | **109** | **25** | **72** | **6** | **48** | **6** | **6** | **6** | **182** | **13** | **6** | **0** |

### 2-2. 프로젝트별 지식/검토 분리 집계 (경험·후보·승인·대기·정정)

`approved`는 기존 기준선 승인 위키 수와 동일하며 리허설 중 자동 승인은 `0`건이다.

| 순서 | 프로젝트 | episodes | candidates | approved | pending | corrections | 타 프로젝트 위키 차단 | 타 프로젝트 근거 차단 |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | `moonshot-memory` | 1 | 4 | 3 | 1 | 0 | 10/10 | 10/10 |
| 2 | `moonshot-relay` | 1 | 3 | 2 | 1 | 0 | 11/11 | 11/11 |
| 3 | `moon-blog` | 1 | 3 | 2 | 1 | 0 | 11/11 | 11/11 |
| 4 | `ontology-knowledge-platform` | 1 | 3 | 2 | 1 | 0 | 11/11 | 11/11 |
| 5 | `공인중개사 시험준비` | 1 | 3 | 2 | 1 | 0 | 11/11 | 11/11 |
| 6 | `ai-reunion-saju` | 1 | 3 | 2 | 1 | 0 | 11/11 | 11/11 |
| **합계** | **6개 프로젝트** | **6** | **19** | **13** | **6** | **0** | **65/65** | **65/65** |

---

## 3. 출처별 합계 및 6개 프로젝트 × 10개 출처 대조표 (격리 리허설)

### 3-1. 10개 출처별 6개 프로젝트 합계

| 출처 | files | unidentified | unique | existing | new | partial | held | excluded | new_events | body_held | masked | rerun_new | remaining_reason |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `codex_jsonl` | 43 | 7 | 30 | 6 | 6 | 6 | 6 | 6 | 62 | 13 | 6 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH, UNSUPPORTED_FORMAT` |
| `codex_zst` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` |
| `codex_archive_jsonl` | 12 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` |
| `codex_archive_zst` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` |
| `claude` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 30 | 0 | 0 | 0 | `NONE` |
| `claude_subagents` | 12 | 6 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `PARENT_UNKNOWN` |
| `qwen` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 30 | 0 | 0 | 0 | `NONE` |
| `qwen_subagents` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` |
| `agy_cli` | 6 | 6 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `AGY_CLI_NO_READ_ONLY_EXPORT` |
| `agy_app` | 6 | 6 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `AGY_APP_NO_READ_ONLY_EXPORT` |
| **합계** | **109** | **25** | **72** | **6** | **48** | **6** | **6** | **6** | **182** | **13** | **6** | **0** | *(출처별 사유 참조)* |

> 참고: `codex_archive_jsonl`의 파일 12건 중 6건은 `codex_jsonl` 주 세션의 접두 사본으로 중복 제거(`copies = 6`)됐고, 나머지 6건이 고유 보관 세션으로 반영됐다.

### 3-2. 프로젝트 × 출처별 상세 내역

모든 프로젝트에서 `codex_zst`(1/0/1/0/1/0/0/0/2/0/0/0/`NONE`), `codex_archive_jsonl`(2/0/1/0/1/0/0/0/2/0/0/0/`NONE`), `codex_archive_zst`(1/0/1/0/1/0/0/0/2/0/0/0/`NONE`), `claude`(1/0/1/0/1/0/0/0/5/0/0/0/`NONE`), `claude_subagents`(2/1/1/0/1/0/0/0/2/0/0/0/`PARENT_UNKNOWN`), `qwen`(1/0/1/0/1/0/0/0/5/0/0/0/`NONE`), `qwen_subagents`(1/0/1/0/1/0/0/0/2/0/0/0/`NONE`), `agy_cli`(1/1/0/0/0/0/0/0/0/0/0/0/`AGY_CLI_NO_READ_ONLY_EXPORT`), `agy_app`(1/1/0/0/0/0/0/0/0/0/0/0/`AGY_APP_NO_READ_ONLY_EXPORT`)가 동일 구조로 검증됐으며, 프로젝트별 도메인 보호 자료가 집중된 `codex_jsonl` 행의 차이는 아래와 같다.

| 순서 | 프로젝트 | 출처 | files | unidentified | unique | existing | new | partial | held | excluded | new_events | body_held | masked | rerun_new | remaining_reason |
|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | `moonshot-memory` | `codex_jsonl` | 7 | 1 | 5 | 1 | 1 | 1 | 1 | 1 | 8 | 1 | 1 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH` |
| 2 | `moonshot-relay` | `codex_jsonl` | 7 | 1 | 5 | 1 | 1 | 1 | 1 | 1 | 8 | 1 | 1 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH` |
| 3 | `moon-blog` | `codex_jsonl` | 7 | 1 | 5 | 1 | 1 | 1 | 1 | 1 | 12 | 3 | 1 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH` |
| 4 | `ontology-knowledge-platform` | `codex_jsonl` | 8 | 2 | 5 | 1 | 1 | 1 | 1 | 1 | 10 | 2 | 1 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH, UNSUPPORTED_FORMAT` |
| 5 | `공인중개사 시험준비` | `codex_jsonl` | 7 | 1 | 5 | 1 | 1 | 1 | 1 | 1 | 10 | 2 | 1 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH` |
| 6 | `ai-reunion-saju` | `codex_jsonl` | 7 | 1 | 5 | 1 | 1 | 1 | 1 | 1 | 14 | 4 | 1 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH` |

---

## 4. 프로젝트 도메인별 개인정보·보호 자료 제외 검증

각 프로젝트 디렉터리 전체(`sessions/`, `collection/`, `episodes/`, `session-links/`, `notes/`, `wiki/`, `evidence/`, `index.sqlite`)를 바이트 단위로 검사해 금지 표식 유출 `0`건을 확인했다.

| 순서 | 프로젝트 | 검증한 도메인 제외 항목 | 처리 결과 | 유출 건수 |
|---:|---|---|---|---:|
| 1 | `moonshot-memory` | API 키/시크릿, 이메일, 도구 원본 인자·출력 | `body_held: 1`, `masked: 1`, 도구 `metadata` 전용 | 0 |
| 2 | `moonshot-relay` | 시크릿 키, 로컬 사용자 경로, 도구 원본 인자·출력 | `body_held: 1`, `masked: 1`, 도구 `metadata` 전용 | 0 |
| 3 | `moon-blog` | 미공개 원고, 영수증 원문, 분석 계정, 휴대전화 번호, 도구 원본 | `body_held: 3`, `masked: 1`, 도구 `metadata` 전용 | 0 |
| 4 | `ontology-knowledge-platform` | 위키 본문 원문, DB 시크릿, 이메일, `.db` 그래프 파일, 도구 원본 | `body_held: 2`, `masked: 1`, `.db` `UNSUPPORTED_FORMAT` | 0 |
| 5 | `공인중개사 시험준비` | 시험 문항, 학습 기록, 휴대전화 번호, 도구 원본 | `body_held: 2`, `masked: 1`, 도구 `metadata` 전용 | 0 |
| 6 | `ai-reunion-saju` | 개인정보·주민등록번호, 상담 원문, 결제 내역, 리포트 원문, 이메일, 도구 원본 | `body_held: 4`, `masked: 1`, 도구 `metadata` 전용 | 0 |

---

## 5. 실홈 이관 보류 사유 및 후속 조건

1. **실홈 미변경(BLOCKED / NOT_RUN)**: 작업 트리 환경에서는 실홈(`~/.moonshot-memory`) 바인딩과 실제 사용자 호스트 로그에 쓰기·이관을 수행하지 않는다. 실제 이관은 사용자가 승인한 바인딩 환경에서 프로젝트별 백업·미리보기 digest 확인 후 1번 프로젝트부터 순차 수행해야 한다.
2. **agy 출처 미지원(BLOCKED)**: `agy_cli`와 `agy_app`은 검증된 읽기 전용 내보내기 출처가 확보될 때까지 `AGY_CLI_NO_READ_ONLY_EXPORT` / `AGY_APP_NO_READ_ONLY_EXPORT`로 차단 상태를 유지한다.
3. **사용자 검토 필수**: 자동 승인은 0건이며, 실홈 이관 후 생성되는 후보(`pending`)는 사용자가 `moonmem review`로 차이와 근거를 확인한 뒤 명시적으로 `approve`할 때만 L3 위키로 승격된다.
