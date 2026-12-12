# Moonshot Relay 워크플로우와 검증 시나리오

[설계 기준](../SOT.md) · 2026-12-12 관찰 · moonshot-relay f63ad45a6838f5f7cb5ec7a7cbd5c184cac96ff5

Relay의 작업 계약, 실행 원장, 검증, Jev 판단, 복구와 랜딩은 Relay가 소유한다. Memory는 관련 경험과 **관찰 시점이 명시된 사본**만 제공한다. 아래 연동은 구현할 계약이다. Relay 자체의 실행 동작은 현재 코드에서 확인했다.

## 1. 연결 경계

로컬 참조 경로는 두 프로젝트가 같은 상위 디렉터리에 있는 경우를 기준으로 한다.

- [RunContext와 허용 판단](../../../moonshot-relay/src/core/run-context.ts) getAllowedJevActions, [실행 루프](../../../moonshot-relay/src/core/loop-runner.ts) 566~613, 1239~1279, 1488, 2001~2140. preparation, slice_execution, final_gate의 권한을 Memory가 재구현하지 않는다.
- [상태 출력](../../../moonshot-relay/src/cli/relay.ts) 197~270, [타임라인](../../../moonshot-relay/src/storage/run-observability.ts) buildRunTimeline, [원장 타입](../../../moonshot-relay/src/storage/run-store.ts) RunRecord와 VerificationRecord를 참조했다.
- [agy 어댑터](../../../moonshot-relay/src/adapters/agy-adapter.ts)의 READ_ONLY_AGY_SETTINGS는 mcp(*)를 거부한다. [Qwen](../../../moonshot-relay/src/adapters/qwen-adapter.ts)은 읽기 전용 실행에 plan과 safe-mode를 사용한다. [Claude](../../../moonshot-relay/src/adapters/claude-adapter.ts), [Codex](../../../moonshot-relay/src/adapters/codex-adapter.ts)도 각각 호스트 실행 경로를 갖는다. 일반 CLI에서의 MCP 성공과 Relay 안에서의 도구 노출은 별도 검증 대상이다.

### 쓰기 경로

1. 독립 클라이언트에서 이전 관련 경험을 recall로 찾는다. 필요한 항목만 사용자가 검토한 작업 참고 자료로 넘긴다. 기존 Task SOT와 라이브 코드가 우선한다. 실행 중 Worker와 Jev 사이의 인계는 기존 RunContext, pendingPrompt, conditionalNotes가 담당한다.
2. v1에서는 실행 또는 resume 호출이 반환한 뒤 등록된 원본 프로젝트에서 `moonmem relay import --run R1 --task T1`을 명시적으로 실행한다. 내부에서 `relay status --run-id R1 --timeline --json`을 인수 배열로 호출한다. 실행 자체, resume, DB 직접 접근, 워크트리 수정은 하지 않는다. Relay의 상태 주소 해석은 Relay CLI에 맡긴다.
3. 응답의 runId 일치와 등록한 작업의 연결을 검증한다. status 출력에는 원본 repoRoot와 계약 taskId가 없다. 최초 연결은 사용자가 run ID·작업·프로젝트를 지정하고 대상 worktreePath와 시작 SHA를 확인한 뒤 등록한다. 경로는 로컬 바인딩에만 쓴다. 같은 실행을 다른 프로젝트로 자동 재귀속하지 않는다. 작업 디렉터리 이름이나 SHA만으로 프로젝트를 추론하지 않는다.
4. 종료되지 않은 running은 조회 시점 상태만 표시한다. 최종적으로 확정되지 않은 사건은 영속 근거로 승격하지 않는다. 같은 run을 다시 가져오면 기존 확정 사건을 재사용하고 새 snapshot을 만든다. 같은 내용의 재수집은 중복 생성하지 않는다. 실패하면 마지막 사본의 as_of를 유지한다.
5. 가져온 자료를 읽는 memory_resume은 과거 사본을 표시한다. 실제 재개 가능 여부와 최신 상태는 Relay에서 확인한다. Memory가 불통이어도 원래의 Relay 실행과 복구에는 영향이 없어야 한다. 실시간 판정 턴에 MCP를 강제로 허용하거나 전역 설정을 변경하지 않는다.

### 입력 허용 목록

| Relay 입력 | 보관 및 해석 |
|---|---|
| runId, agent, status, executionPhase, activeSliceId, startBaselineSha, verifiedCheckpointSha, finalCommitSha, landed | snapshot으로 투영한다. as_of는 가져온 시각이다. 미확정 선택 필드는 생략한다 |
| slices[].sliceId, status, verifiedCommitSha | 완료한 슬라이스와 현재 작업의 범위만 표시한다 |
| timeline의 attempt, preserved_changes | event id, 시각, sliceId, attemptCommitSha, turnSettled, restoreAction, restoredToSha를 snapshot에 저장한다. 보존 변경을 새 worker 성공으로 세지 않는다 |
| verification | id, timestamp, attemptId, sliceId, phase, commandIndex, passed, exitCode, timedOut, processSettled를 근거로 기록한다. session_id는 invocationId가 있을 때 run과 함께 범위화한다 |
| decision_call | 종료된 호출의 id, role, trigger, action, sourceAttemptId만 남긴다. 조사와 advisor 응답은 승인 근거가 아니다 |

사건 중복 키는 project_id, runId, eventType, id다. snapshot은 as_of 제외 정규화 내용 해시로 식별한다. 확정 검사 ID의 내용이 바뀌면 덮어쓰지 않고 충돌을 보고한다. snapshot의 시각이 같아 선후가 불명확하면 새로 조회한다. timeline 배열의 마지막 사건을 현재 실행 상태로 간주하지 않는다.

미정착 검사는 unsettled, 정착한 시간 초과는 timed_out, 나머지는 호스트 passed로 구분한다. 타임라인에는 감시 파일 해시와 전체 진단 문맥이 없으므로 기본 comparison은 unknown이다. 명령 원문, stdout·stderr, 로그 경로, 프롬프트, workerSignal 본문, 오류 텍스트, lastJevReport, 질문과 답 본문은 복사하지 않는다. 실패 원인과 해결 과정은 검토한 설명과 근거 ID를 연결한 별도 제안에 남긴다. 자동 수집 정보만으로 주제 검색이나 원인 분석을 보장하지 않는다. 가져온 검사 ID를 참조하는 승인 위키의 topics는 해당 근거에도 색인한다. 사본 원문과 가져오기 확인 digest는 바꾸지 않는다.

## 2. 실전 과제 R1 · 캐시 만료 경계 수정

예제 T1은 S1 재현 테스트와 S2 구현 변경으로 구성한다. E1 등은 합성 ID다. 아래는 같은 실행의 진행과 분기 시험이다. 서로 다른 에이전트를 같은 실행의 Worker로 도중 교체한다고 가정하지 않는다.

| ID | Relay에서 발생한 일 | Memory의 응답과 금지 동작 |
|---|---|---|
| R01 | 준비 중 사용자가 과거 캐시 결정 조회. Jev가 investigate 후 begin_execution | 별도 클라이언트 recall로 위키와 근거를 제공한다. draft를 확정 결정으로 저장하지 않는다 |
| R02 | S1 실패 E1, Jev가 continue_session 선택 | 같은 세션의 후속 지시는 Relay가 전달한다. Memory는 별도 인계를 중복 생성하지 않는다 |
| R03 | 실패한 A1을 보존하고 new_session + restore_checkpoint 선택 | 실패 근거 E1과 복원 SHA를 구분한다. 복원 전 변경을 현재 코드로 설명하지 않는다 |
| R04 | S1 검증 통과, S2가 독립 경계. new_session + keep | S1의 verifiedCommitSha를 유지하고 S2는 미완료로 표시한다. 작업 전체 성공으로 분류하지 않는다 |
| R05 | ask_user 후 paused_clarification | resume은 질문 대기 상태를 보여준다. 선호 기억으로 답변을 대신하거나 실행하지 않는다 |
| R06 | paused_judge_unavailable, paused_blocked, halted_budget 각각 주입 | 상태를 그대로 반환한다. 예산·재시도·중단 사유를 보고 임의로 Worker를 시작하지 않는다 |
| R07 | 실행 정착 여부가 불명확해 halted_unsettled | 읽기 전용 상황 확인만 한다. 작업 재실행·복원·정상 종료 추론을 금지한다 |
| R08 | S2 성공 E2 후 final_gate 검사 실패 E3 | E2와 E3에 phase와 attempt_id를 유지한다. 후속 시험이 통과하기 전 완료로 표시하지 않는다 |
| R09 | 최종 검사 통과 후 final_acceptance_review에서 Jev가 수정 요청 | 검증 성공과 승인 대기를 분리한다. 승인 기록을 만들지 않는다 |
| R10 | approve_completion 후 landing 전제 실패로 paused_blocked | 결정 기록보다 실제 run.status를 우선한다. completed로 승격하지 않는다 |
| R11 | completed, finalCommitSha 존재, landed=false | 실행 완료와 브랜치 미반영을 함께 알린다. 푸시·배포 여부는 모른다 |
| R12 | 후속 상태 조회에서 landed=true | 새 snapshot에 반영한다. E1~E3를 중복 등록하지 않는다. 다른 PC에서 코드가 같다는 결론을 내리지 않는다 |
| R13 | 다음 작업 T2에서 다른 CLI가 같은 증상을 질문 | task_id로 T2만 제한하지 않고 recall → read를 수행한다. 현재 코드와 비교하고 변경이 확인되면 재검증을 안내한다 |

## 3. 실제 검증 방식

일회용 프로젝트와 격리된 Relay 홈에서 네 agent 각각 별도 run을 만든다. 정상 흐름은 R01, R02, R04, R11, R13을 우선 검증한다. 분기 제어가 필요한 나머지는 Relay의 합성 타임라인 계약 시험과 실제 지원 복구 시험을 구분한다. 호출 종료 후 status 원문과 Memory의 허용 필드를 대조하고 같은 출력을 두 번 가져온다. 실제 에이전트가 선택하지 않은 분기는 NOT_RUN으로 남긴다. 평가에는 식별자를 익명화한 합성 자료만 커밋한다.
