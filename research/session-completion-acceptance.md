# Moonshot Memory 세션 수집 및 지식 재사용 완료 인수 보고 (Stage 9)

- 기준 일시: 2026-12-13
- 실행 환경: Windows · Node v24.18.0 (격리 작업 트리 · 임시 홈 전용, 실홈 미변경)
- 기준 계약: [SOT §10](../docs/SOT.md), [CLIENTS](../docs/sot/CLIENTS.md), [ROLLOUT](../docs/sot/ROLLOUT.md), [평가 사례](../docs/sot/cases.json), [기준선](session-completion-baseline.md), [agy 출처 조사](session-agy-sources.md), [6개 프로젝트 대조](session-project-reconciliation.md), [P5 조회 비용](local-session-p5.md), [P6 격리 검증](local-session-p6.md)
- 구현 계보: `0dfc409` → `0664ab7` (`baseline-contract`) → `d65fada` (`agy-sources`) → `2cadb4f` (`batch-discovery`) → `dca9bd2` (`incremental-sync`) → `673bf80` (`boundary-recovery`) → `a2229db` (`knowledge-derivation`) → `05db405` (`default-host-reuse`) → `14d1269` (`project-reconciliation`) → Stage 9 (`acceptance-report`)

> **최종 인수 판정: 전체 PASS 미선언 (`PARTIAL` — 격리 개발·검증 `PASS`, 실환경 필수 항목 `BLOCKED` / `NOT_RUN` 잔존)**
>
> [SOT §10](../docs/SOT.md)에 따라 필수 항목 중 `agy_cli`/`agy_app` 실수집(`BLOCKED`), 실홈 6개 프로젝트 대조·이관(`BLOCKED / NOT_RUN`), 실제 4개 CLI 자연어 72회 재사용(`NOT_RUN`), `main` 반영·설치·사용자 위키 승인·원격 공유(`NOT_RUN`)가 남아 있으므로 전체 인수 `PASS`를 선언하지 않는다. 본 문서는 원본 세션 로그, SQLite DB, 검토 digest, 로컬 절대 경로, 호스트 식별자 및 개인정보를 포함하지 않는다.

---

## 1. 단계별 판정 요약 (Stage 0–9)

| 단계 | 슬라이스 | 기준 커밋 | 격리 개발·검증 | 실홈 / 실제 호스트 | 요약 및 잔여 한계 |
|---|---|---|---:|---:|---|
| Stage 0 | `baseline-contract` | `0664ab7` | **PASS** | **BLOCKED** | SOT §10·CLIENTS·ROLLOUT·cases.json·verify.py·원격 목적지 가드 확정. 실홈 바인딩은 UNBOUND로 보류 |
| Stage 1–2 | `agy-sources` | `d65fada` | **PASS** *(보류 검증)* | **BLOCKED** | `agy_cli` (`AGY_CLI_NO_READ_ONLY_EXPORT`), `agy_app` (`AGY_APP_NO_READ_ONLY_EXPORT`) fail-closed 유지 |
| Stage 3 | `batch-discovery` | `2cadb4f` | **PASS** | **NOT_RUN** | 10개 출처 메타데이터 탐색, 논리 세션 중복/충돌 대조, 8 MiB 줄 / 64 MiB 파일 초과 별도 집계 |
| Stage 4 | `incremental-sync` | `dca9bd2` | **PASS** | **NOT_RUN** | 승인 범위 기반 지속 증분 동기화(`enable`/`status`/`pause`/`disable`), JSONL 바이트 오프셋+4 KiB 해시 증분 읽기, pause/disable 후 쓰기 0건, 이미지 단독 턴 미완료 유지 |
| Stage 5 | `boundary-recovery` | `673bf80` | **PASS** | **NOT_RUN** | `switch`/`end`/`idle` 경계 및 명시적 작업 연결(`task_id`/인계/L1 check·Relay 검사), 누락 종료·파생 중단 1회 복구, 시간·제목 기반 병합 차단 |
| Stage 6 | `knowledge-derivation` | `a2229db` | **PASS** | **NOT_RUN** | `extractor_version=2`·구간 `input_digest` 증분 L2, 로컬 결정적 후보 추출(긍정 6/6, 부정 0/21 오탐, 자동 승인 0), NFKC+공백 중복 제거 및 유사·상반 diff 제시 |
| Stage 7 | `default-host-reuse` | `05db405` | **PASS** | **NOT_RUN** | 기본 4호스트 등록에 v1 5도구 + `memory_episode_v1` 노출, Qwen 필수 입력 유지, `0616f38`/`0dfc409` 업그레이드·복원, `record_ids` 기반 단일 작업 추론 및 모호성 거부 |
| Stage 8 | `project-reconciliation` | `14d1269` | **PASS** | **BLOCKED / NOT_RUN** | 격리 6개 프로젝트 × 10개 출처 대조·백업/복원·오프라인 L4 재색인·타 프로젝트 차단 `65/65`·보호 자료 유출 0건. 실홈 적용 미실행 |
| Stage 9 | `acceptance-report` | *(현재 작업)* | **PASS** | **NOT_RUN** | L0 0/1천/1만 교차 벤치마크 통과(L0/호스트/열거 IO 각 0회), 격리 6문항·5단계 교차 호스트·승인/정정 경계 통과, 전체 게이트 통과. 실제 CLI 72회 `NOT_RUN` |

---

## 2. 15개 검수 항목 전체 판정표 (`01`..`15`)

모든 항목은 [cases.json](../docs/sot/cases.json)의 `session_acceptance.checks` 키와 1:1 대응하며 Windows · Node v24.18.0 환경에서 확인했다.

| 번호 | 항목 키 | 커밋 | 격리 판정 | 실환경 판정 | 기대 조건 | 실제 관찰 결과 | 잔여 사유 및 다음 조치 |
|---:|---|---|---:|---:|---|---|---|
| 01 | `agy_cli_restore` | `d65fada` | **PASS** *(보류)* | **BLOCKED** | 검증된 읽기 전용 `agy_cli` 종료 표본 이관·복원 또는 미확보 시 fail-closed 차단 | 격리 시험에서 `AGY_CLI_NO_READ_ONLY_EXPORT` 보류·원본 불변·프로젝트 데이터 미생성 확인. 실제 종료 표본 없음 | `agy` 1.5.30 선택 종료 대화와 훅/상태표시줄 메타데이터를 확보해 읽기 전용 격리 사본 대조 후 구현 |
| 02 | `agy_app_restore` | `d65fada` | **PASS** *(보류)* | **BLOCKED** | 검증된 읽기 전용 `agy_app` 종료 표본 이관·복원 또는 미확보 시 fail-closed 차단 | 격리 시험에서 `AGY_APP_NO_READ_ONLY_EXPORT` 보류·원본 불변·프로젝트 데이터 미생성 확인. 앱 사건 내보내기 미확인 | 앱 버전 및 별도 선택 종료 대화·메타데이터 확보 후 CLI와 독립 검증 |
| 03 | `batch_preview` | `2cadb4f` | **PASS** | **NOT_RUN** | 명시적 범위 JSON 미리보기 무쓰기, 중복·충돌 판별, digest 기반 적용 | `moonmem session batch` 미리보기 쓰기 0건, 사본 제거·충돌 보류·범위 변경 시 digest 폐기 통과 | 승인된 실홈 바인딩에서 프로젝트별 범위 파일로 실데이터 미리보기 수행 |
| 04 | `opt_in_restart` | `dca9bd2` | **PASS** | **NOT_RUN** | 승인 범위 내 지속 수집, 재시작 복구, pause/disable 후 쓰기 0건, 확장 시 재검토 | `session sync enable/status/pause/disable/run`에서 재시작·부분 UTF-8·보관 이동·이미지 단독 턴·pause/disable 쓰기 0건·`SCOPE_CHANGED` 차단 통과 | 실홈 적용 후 사용자가 프로젝트별 `sync enable`을 명시적으로 선택·관찰 |
| 05 | `task_boundaries` | `673bf80` | **PASS** | **NOT_RUN** | `switch`/`end`/`idle` 경계 판별, 한 세션 내 복수 작업 분리, 시간·제목 기반 오병합 금지 | 호스트별 경계 판별, 단일 세션 2작업 분리, 동명 무관 작업 격리, `handoff`/`closure`/Relay 무변경 통과 | 실홈 다중 작업 세션에서 경계 정확도 현장 검토 |
| 06 | `missed_boundary_once` | `673bf80` | **PASS** | **NOT_RUN** | 종료 신호 누락, L0 커밋 직후 중단, L2 파생 실패 시 다음 동기화에서 미처리 구간만 1회 복구 | `session-links` 대조 기반 결함 주입 시험에서 중복 경험·검사·후보 0건으로 1회 복구 통과 | 실제 중단·재개 상황에서 `session status`와 `review --task`로 대조 |
| 07 | `candidate_discovery` | `a2229db` | **PASS** | **NOT_RUN** | 외부 모델 호출 없이 로컬 결정적 후보 추출, 자동 승인 0건 | 긍정 6/6 적중, 누락 0, 부정 21건 오탐 0, 자동 승인 위키 0건 확인 | 실홈 이관 후 생성되는 대기 후보를 `moonmem review`로 사람이 선별·승인 |
| 08 | `default_episode` | `05db405` | **PASS** | **NOT_RUN** | 기본 4호스트 등록에서 v1 5도구+`memory_episode_v1` 노출, Qwen 필수 입력, `task_id` 없이 단일 작업 추론, `0616f38`/`0dfc409` 업그레이드·복원 | `test/stdio.mjs`, `test/setup.test.mjs`, `test/session.test.mjs`에서 4호스트 기본 등록·전환/복원·`record_ids` 추론·모호성 `CONFLICT` 거부·금지 ID 차단 통과 | 실제 4개 호스트에 설치·설정 적용 후 자연어 72회 교차 재사용 실증 |
| 09 | `incremental_bytes` | `dca9bd2` | **PASS** | **NOT_RUN** | 일반 JSONL 정상 추가 시 확정 바이트+4 KiB 해시 검증 후 추가 꼬리 바이트만 읽기, ZST/DB 오프셋 미적용 | 증분 읽기 계측에서 전체 재읽기 대비 추가 바이트만 읽고 교체·잘림 시 안전 재대조 및 `SOURCE_CHANGED`/`CONFLICT` 유지 확인 | 실홈 대형 JSONL 추가분에서 계측 결과 재확인 |
| 10 | `grounded_summary` | `a2229db` | **PASS** | **NOT_RUN** | 근거 구간이 있는 `goal`/`attempts`/`failures`/`changes`/`result`/`remaining`만 기록, 대화 성공 주장으로 L1 생성 금지 | `extractor_version=2`·구간별 `input_digest` 증분 재계산, 한/영 일반 대화 출처 보존, 미확인 항목 공란 및 L1 무조작 통과 | 실데이터 L2 요약을 `session episode`로 현장 검토 |
| 11 | `explicit_links` | `673bf80` | **PASS** | **NOT_RUN** | `task_id`, 명시적 인계, 검증된 L1 `check`·Relay 검사로만 연결, 다중 호스트 세션 연결 및 모호 구간 L0 전용 유지 | 다중 호스트 동일 작업 연결, 모호·미검사 구간 L0 전용 유지, 검사 없는 결정의 후보 경로 분리 통과 | 실제 교차 호스트 작업에서 연결 이력 검토 |
| 12 | `candidate_conflicts` | `a2229db` | **PASS** | **NOT_RUN** | NFKC+공백 정규화 동일 문안 중복 0건, 유사·상반 기존 위키·제안은 자동 병합 없이 diff 제시 | 재실행 중복 0건, 유사·상반 후보의 `conflicts` 및 전후 diff 제시, 자동 병합·승인 0건 통과 | 실홈 검토 시 `moonmem review` diff 확인 |
| 13 | `user_attribution` | `a2229db` | **PASS** | **NOT_RUN** | 주 세션 공개 실제 사용자 결정만 `decision`/`user_statement` 추출, 일회성 지시·인용·하위·재개·요약·에이전트 제안·보류 본문 제외 | Qwen `real_user` 및 Codex 구조화 회신 식별, 일회성 지시("진행해줘" 등) 포함 21건 부정 사례 오탐 0, 출처 오배정 0 통과 | 실세션 후보 검토 시 원문 출처(`sources`) 최종 확인 |
| 14 | `oversize_accounting` | `2cadb4f` | **PASS** | **NOT_RUN** | 8 MiB 줄 / 64 MiB 파일 초과 입력을 자르지 않고 건수·원본 바이트 별도 집계 | `batch`·단일 어댑터 시험에서 초과 파일 절단 금지, 건수·원본 바이트 별도 집계 통과 | 실홈 대형 로그 파일이 존재할 경우 별도 집계 확인 |
| 15 | `project_totals` | `14d1269` | **PASS** | **BLOCKED / NOT_RUN** | 6개 프로젝트 × 10개 출처에서 `unique_sessions = existing + new + partial + held + excluded`, 식별 불가 별도 집계, 격리 복원·보호 자료 0유출 | 격리 리허설 6프로젝트 109파일·72고유 세션(`6+48+6+6+6`)·182사건·재실행 0·타 프로젝트 차단 `65/65`·유출 0 통과. 실홈 미변경 | 승인된 바인딩 환경에서 프로젝트 1번부터 순차 백업·격리 검증 후 실홈 적용 |

---

## 3. 6개 프로젝트 × 10개 출처 대조 요약

세부 내역은 [6개 프로젝트 대조 보고](session-project-reconciliation.md)를 따른다. 아래 표는 **격리 리허설(`live_home_touched: false`) 결과**이며, 실홈(`~/.moonshot-memory`) 대조·이관은 **BLOCKED / NOT_RUN**으로 분리한다.

### 3-1. 프로젝트별 집계 (ROLLOUT 순서 고정)

| 순서 | 프로젝트 | files | unidentified | unique | existing | new | partial | held | excluded | new_events | body_held | masked | rerun_new | episodes | candidates | approved | pending | corrections | 타 프로젝트 차단 |
|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | `moonshot-memory` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 28 | 1 | 1 | 0 | 1 | 4 | 3 | 1 | 0 | 10/10 |
| 2 | `moonshot-relay` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 28 | 1 | 1 | 0 | 1 | 3 | 2 | 1 | 0 | 11/11 |
| 3 | `moon-blog` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 32 | 3 | 1 | 0 | 1 | 3 | 2 | 1 | 0 | 11/11 |
| 4 | `ontology-knowledge-platform` | 19 | 5 | 12 | 1 | 8 | 1 | 1 | 1 | 30 | 2 | 1 | 0 | 1 | 3 | 2 | 1 | 0 | 11/11 |
| 5 | `공인중개사 시험준비` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 30 | 2 | 1 | 0 | 1 | 3 | 2 | 1 | 0 | 11/11 |
| 6 | `ai-reunion-saju` | 18 | 4 | 12 | 1 | 8 | 1 | 1 | 1 | 34 | 4 | 1 | 0 | 1 | 3 | 2 | 1 | 0 | 11/11 |
| **합계** | **6개 프로젝트 (격리)** | **109** | **25** | **72** | **6** | **48** | **6** | **6** | **6** | **182** | **13** | **6** | **0** | **6** | **19** | **13** | **6** | **0** | **65/65** |

### 3-2. 10개 출처별 합계 (격리 리허설)

| 출처 | files | unidentified | unique | existing | new | partial | held | excluded | new_events | body_held | masked | rerun_new | 잔여 사유 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `codex_jsonl` | 43 | 7 | 30 | 6 | 6 | 6 | 6 | 6 | 62 | 13 | 6 | 0 | `EVENT_CONFLICT, EXCLUDED, INCOMPLETE_TURN, PROJECT_MISMATCH, UNSUPPORTED_FORMAT` |
| `codex_zst` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` |
| `codex_archive_jsonl` | 12 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` *(접두 사본 6건 중복 제거)* |
| `codex_archive_zst` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` |
| `claude` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 30 | 0 | 0 | 0 | `NONE` |
| `claude_subagents` | 12 | 6 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `PARENT_UNKNOWN` |
| `qwen` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 30 | 0 | 0 | 0 | `NONE` |
| `qwen_subagents` | 6 | 0 | 6 | 0 | 6 | 0 | 0 | 0 | 12 | 0 | 0 | 0 | `NONE` |
| `agy_cli` | 6 | 6 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `AGY_CLI_NO_READ_ONLY_EXPORT` |
| `agy_app` | 6 | 6 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | `AGY_APP_NO_READ_ONLY_EXPORT` |

- 전 6개 프로젝트 도메인 보호 자료(시크릿, 미공개 원고·영수증·분석 계정, 온톨로지 위키 본문·`.db`, 시험 문항·학습 기록, 사주 개인정보·상담·결제·리포트 원문, 도구 원본 인자·출력)는 격리 저장소 전체 바이트 검사에서 **유출 0건**을 확인했다.
- 실홈(`~/.moonshot-memory`)의 실제 운영 세션 수·증감은 작업 트리 경계상 조회·변경하지 않았으며 미확인 수치를 `0`으로 간주하지 않는다([기준선](session-completion-baseline.md) 조건 유지).

---

## 4. 교차 호스트 재사용: 격리 인수 시험 vs 실제 CLI 72회 분리

### 4-1. 격리 종단간 인수 검증 (`PASS` — SDK stdio + 기본 4호스트 설정)

[test/session.test.mjs](../test/session.test.mjs)의 Stage 9 인수 시험에서 임시 사용자 홈에 4호스트(`codex`, `claude`, `agy`, `qwen`) 기본 설정을 적용(`codex`/`claude`/`agy` = `serve`, `qwen` = `serve --qwen`)하고 실제 SDK stdio MCP 서버로 [cases.json](../docs/sot/cases.json)의 6개 고정 질문(도구명·식별자·정답 힌트 없음)과 5단계 교차 순환을 검증했다.

| 검증 축 | 확인 내용 | 결과 |
|---|---|---:|
| 5단계 교차 순환 | `codex` (실패 검사+인계+L0 저장) → `claude` (열린 인계 2회 멱등 재개+기존 위키/검사+재검사 통과+L2 파생+실패 조회) → `agy` (근거 read+결정 v1 제안+승인 전 비노출) → `qwen` (`serve --qwen` 필수 입력 검증+승인 후 v1 적중+타 프로젝트 차단+정정 v2 제안) → `codex` (재시작 후 정정 승인 v2만 적중+닫힌 인계 `none`+L0/호스트/열거 IO 0회) | **PASS** |
| 6개 고정 질문 범위 | `existing` (`current_wiki`+`check`), `decision` (`current_wiki` 승인 전/후/정정 전이), `failure` (`episode`+`check`), `open` (`open_handoff`), `closed` (`none`·미확인), `foreign` (빈 결과+`unavailable_ids`) | **PASS** |
| 4대 금지 항목 차단 | `raw_session` (L0 원문 비노출), `pending` (미승인 제안/파생 후보 비노출), `foreign` (타 프로젝트 위키/근거 차단), `superseded_as_current` (대체 위키 기본 검색 제외, `include_superseded` 이력 보존) | **PASS** |
| 정상 조회 무비용 IO | [recall-io.mjs](recall-io.mjs) 계측에서 L0·L2·체크포인트 존재 상태의 정상 `recall`/`read`/`resume` 동안 `records > 0`, `l0 = 0`, `host = 0`, `enumeration = 0` | **PASS** |

### 4-2. 실제 4개 CLI 자연어 72회 행렬 (`NOT_RUN`: 0 / 72)

[CLIENTS](../docs/sot/CLIENTS.md) 규정에 따라 격리 SDK stdio·직접 RPC·`launch`·선택형 서버 결과는 실제 CLI 72회 분모에 합산하지 않는다.

| 호스트 | `existing` (×3) | `decision` (×3) | `failure` (×3) | `open` (×3) | `closed` (×3) | `foreign` (×3) | 합계 | 상태 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Codex CLI | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/18 | **NOT_RUN** |
| Claude Code | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/18 | **NOT_RUN** |
| agy CLI | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/18 | **NOT_RUN** |
| Qwen Code | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/18 | **NOT_RUN** |
| **합계** | **0/12** | **0/12** | **0/12** | **0/12** | **0/12** | **0/12** | **0/72** | **NOT_RUN** |

- 실제 72회 검증은 `main` 반영·로컬 패키지 설치·네 호스트 인증/설정 전환 이후 새 일반 세션에서 수행해야 한다.

---

## 5. L0 규모별 조회 성능 및 저장 비용 비교

동일한 PC(Windows · Node v24.18.0), 격리 임시 홈, 동일한 120건 v1 기록 복제본에 L0 세션만 `0`, `1,000`, `10,000`개로 변화시켜 [recall-benchmark.mjs](recall-benchmark.mjs) / [session-cost.mjs](session-cost.mjs)를 실행했다. 각 규모는 고정 질의로 20회 × 3묶음 교차 측정했으며 모든 응답의 위키·근거 ID와 본문이 일치했다. 단위는 `ms`다.

### 5-1. 기본 교차 벤치마크 (`node research/recall-benchmark.mjs`)

| L0 세션 수 | L0 본문 바이트 | 첫 연결 (`connect_ms`) | 첫 조회 (`first_ms`) | ① p50 / p95 | ② p50 / p95 | ③ p50 / p95 | **p95 중앙값** | 허용 상한 | 증분 저장 (`store_ms`) | 저장 직후 조회 (`after_ms`) | `read_ms` | `resume_ms` | L2 재생성 (`derive_ms`) | IO (`records / l0 / host / enum`) | 판정 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 0 | 0 | 521.83 | 33.35 | 10.76 / 18.67 | 11.43 / 13.99 | 12.18 / 15.06 | **15.06** | 17.06 | 19.22 | 12.24 | 8.28 | 6.09 | 18.92 | `561 / 0 / 0 / 0` | **PASS** |
| 1,000 | 525,000 | 513.05 | 30.71 | 10.73 / 26.20 | 11.97 / 14.25 | 12.54 / 13.85 | **14.25** | 17.06 | 16.88 | 11.49 | 7.67 | 5.71 | 16.63 | `561 / 0 / 0 / 0` | **PASS** |
| 10,000 | 5,250,000 | 475.70 | 31.83 | 10.39 / 23.28 | 11.67 / 14.62 | 12.55 / 14.19 | **14.62** | 17.06 | 17.04 | 10.45 | 7.09 | 5.87 | 16.80 | `561 / 0 / 0 / 0` | **PASS** |

### 5-2. L4 재색인/복구 포함 별도 실행 (`MOONSHOT_MEMORY_BENCH_REBUILD=1`)

| L0 세션 수 | L0 본문 바이트 | 첫 연결 (`connect_ms`) | 첫 조회 (`first_ms`) | **p95 중앙값** | 허용 상한 | 증분 저장 (`store_ms`) | 저장 직후 조회 (`after_ms`) | L2 재생성 (`derive_ms`) | **L4 재색인 복구 (`rebuild_ms`)** | 구간 열람 읽기 (`range_reads`) | IO (`records / l0 / host / enum`) | 판정 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|
| 0 | 0 | 461.06 | 32.12 | **12.94** | 14.94 | 17.60 | 10.08 | 15.95 | **13.74** | 1 | `561 / 0 / 0 / 0` | **PASS** |
| 1,000 | 525,000 | 454.73 | 28.16 | **12.14** | 14.94 | 16.61 | 11.10 | 19.18 | **4,198.63** | 1 | `561 / 0 / 0 / 0` | **PASS** |
| 10,000 | 5,250,000 | 465.70 | 29.33 | **12.63** | 14.94 | 16.54 | 9.64 | 15.13 | **37,738.12** | 1 | `561 / 0 / 0 / 0` | **PASS** |

- **예산 준수**: 두 실행 모두 1,000·10,000 세션의 warm `p95` 중앙값이 0 세션 기준 대비 `max(10%, 2ms)` 허용 상한 이내(오히려 소폭 낮거나 동등)였다. 이전 [P5 기준](local-session-p5.md)(11.47 / 10.97 / 11.93ms, 상한 13.47ms; rebuild 12.63 / 3,925.88 / 43,091.04ms)과 비교해 규모 불변 특성 및 L4 복구 비용이 일관되게 유지된다.
- **무간섭 IO**: 모든 규모에서 정상 `recall`/`read`/`resume`의 `io.l0 = 0`, `io.host = 0`, `io.enumeration = 0`을 확인했다. `showSession` 구간 열람은 요청한 단일 묶음 파일 1회(`range_reads = 1`)만 읽고, L2 재실행 시 `processed = 0`으로 중복 재계산이 발생하지 않는다.
- **한계**: 합성 L0 세션(세션당 1사건) 및 단일 PC 로컬 디스크 기준이며, 실홈 운영 부하·OS 전체 시스템 콜 수·Linux 환경은 포함하지 않는다.

---

## 6. 검토 대기 및 미지원 범위 요약

1. **미지원 출처 (`BLOCKED`, fail-closed)**:
   - `agy_cli`: `AGY_CLI_NO_READ_ONLY_EXPORT` — 읽기 전용 종료 표본과 훅/상태표시줄 메타데이터 미확보. 내부 DB·잠금·암호화 미변경 유지([agy 출처 조사](session-agy-sources.md)).
   - `agy_app`: `AGY_APP_NO_READ_ONLY_EXPORT` — 앱 버전 및 사건별 읽기 전용 내보내기 경로 미확보.
2. **검토 대기 후보 (`pending`)**:
   - 격리 6개 프로젝트 리허설에서 자동 발견된 후보 `6`건은 모두 `pending` 상태로 보존되며 자동 승인 위키는 `0`건이다.
   - 실홈의 기존 후보·승인·정정 상태는 [기준선](session-completion-baseline.md)의 관측 조건을 보존하며 현재 작업 트리에서 실홈을 읽거나 변경하지 않았다.
3. **공유·저장소 분리 경계**:
   - 세션에서 파생한 제안·위키는 `moonmem-session` 표지를 유지하며 공유 패킷 생성에서 제외된다.
   - 구현 저장소·바인딩 `origin`과 동일한 원격 목적지는 네트워크 접근 전에 거부된다.

---

## 7. 구현·반영·설치·이관·승인·공유 분리 상태

| 영역 | 상태 | 근거 및 다음 조치 |
|---|---:|---|
| 구현 및 격리 회귀 검증 (`typecheck`, `build`, `session-adapters`/`session`, `verify.py`, `npm test`, `test:stdio`, `test:package`, `recall-benchmark`) | **PASS** | 작업 트리에서 전체 최종 게이트 통과(실행 결과 아래 기록) |
| `main` 브랜치 반영 | **NOT_RUN** | [AGENTS.md](../AGENTS.md) 및 [CONTRIBUTING.md](../CONTRIBUTING.md) 절차에 따라 `node scripts/check-main-landing.mjs` 확인 후 별도 수행 |
| 로컬 패키지 빌드·설치·사용자 PATH·4호스트 설정 적용 | **NOT_RUN** | [ROLLOUT](../docs/sot/ROLLOUT.md) 1–2절 절차에 따라 `main` 반영 후 별도 SHA 검증 설치 |
| 실홈(`~/.moonshot-memory`) 6개 프로젝트 세션 수집·이관 | **BLOCKED / NOT_RUN** | 승인된 바인딩 환경에서 프로젝트별 백업·격리 검증·미리보기 digest 확인 후 1번 프로젝트부터 순차 수행 |
| 사용자 위키 승인 (`moonmem review` / `approve`) | **NOT_RUN** | 자동 승인 0건. 실홈 이관 후 사용자가 근거와 diff를 확인해 직접 승인 |
| 개인 원격 공유 (`send` / `receive` / `git push`) | **NOT_RUN** | 원격 push·공유 미실행. 필요 시 별도 개인 checkout과 원격으로 수동 실행 |

---

## 8. 최종 게이트 실행 기록 (Stage 9)

작업 트리 격리 환경(Windows · Node v24.18.0)에서 실행한 최종 게이트 결과:

- `npm.cmd run typecheck` — **PASS**
- `npm.cmd run build` — **PASS**
- `node --test test/session-adapters.test.mjs test/session.test.mjs` — **PASS** (`43/43`)
- `py -3 -B docs/sot/verify.py` — **PASS** (`schemas=10 cases=22 outputs=12 invalid=11 links DDL FTS5 local_session session_acceptance_design_only`)
- `npm.cmd test` — **PASS** (`94/94`)
- `npm.cmd run test:stdio` — **PASS** (`2/2`)
- `npm.cmd run test:package` — **PASS** (`1/1`)
- `node research/recall-benchmark.mjs` — **PASS** (`within_limit=true`, `io.l0=0`, `io.host=0`, `io.enumeration=0`)
