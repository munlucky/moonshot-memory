# Antigravity 세션 출처 01·02

## Phase A 정적 표본과 수집 범위

요청서 170~184행의 비식별 조사 결과다. [공식 Hooks](https://antigravity.google/docs/hooks/)의 제품별 경로 `brain/<conversationId>/.system_generated/logs/transcript.jsonl`에서 CLI(antigravity-cli)와 앱(antigravity) 각각 5개를 관찰했다. 대화 디렉터리명은 UUID 형태였다. 경로 실체를 대조한 단일 링크 파일로, 24시간 넘게 변경이 없었고 읽는 동안 mtime이 같았다. 서버에서 종료 상태를 확인하지 않았다. PASS는 해당 구조나 조사 버전 확인에 한정한다.

| 판정 항목 | 01 CLI | 02 앱 |
|---|---|---|
| 1 조사 버전 PASS | 설치된 agy 1.5.30, 표본 생성 버전 미확인 | 실행 중 Antigravity 프로세스 ProductVersion 2.40.0.0, 표본 생성 버전 미확인 |
| 2 사용자 행 구조 PASS | 5행 | 13행 중 content 잘림 2행 |
| 3 공개 응답 후보 구조 PASS | 도구 없는 본문 3행 모두 파일 마지막 | 후보 61행 중 47행은 파일 마지막도 다음 USER_INPUT 직전도 아닌 중간 위치. content 잘림 3행 |
| 4 사건 순서 | 5개 모두 step_index가 0부터 엄격 증가. 재개 안정성 NOT_RUN | 4개 증가. 나머지 1개는 707행 중 step_index 중복 1개. 재개 안정성 NOT_RUN |
| 5 프로젝트 귀속 | 경로만으로 BLOCKED. ConversationService 미연동·NOT_RUN | 경로만으로 BLOCKED. ConversationService 미연동·NOT_RUN |
| 6 부모·분기 | BLOCKED | BLOCKED. 2개 파일이 SYSTEM_MESSAGE로 시작하고 사용자 행 0개 |
| 7 잘림 구조 PASS | GENERIC의 content | USER_INPUT·PLANNER_RESPONSE·GENERIC·SYSTEM_MESSAGE의 content 및 tool_calls, thinking 잘림 관찰 |
| 8 재개·재작성 | NOT_RUN. 앱과 겹치는 대상 디렉터리 ID 0개 | NOT_RUN. CLI와 사본 관계 미검증 |
| 9 전체 읽기 | 구조 관찰. 3개 정상 후보, 2개 GENERIC ERROR로 끝남 | 구조 관찰. 5개 모두 마지막 행이 응답 후보. 오류·진행 중 행 존재 |
| 10 오프셋 | incremental_offset=DISABLED, append_only=NOT_VERIFIED, full_reconcile=ENABLED | incremental_offset=DISABLED, append_only=NOT_VERIFIED, full_reconcile=ENABLED |
| 11 Hook | 공식 입력 계약 확인. 실제 호출·시점 NOT_RUN | 공식 입력 계약 확인. 실제 호출·시점 NOT_RUN |

두 출처 모두 실수집·화면 대조·취소·배경 상태는 NOT_RUN이다. 정적 표본의 변경 시각이나 마지막 행은 종료 또는 추가 전용 기록의 증거가 아니다. Relay 검증은 합성 격리 환경으로 한정하며 실홈·실제 호스트 로그·설정·서비스에 접근하지 않는다.

### 관찰한 JSONL

관찰한 키는 `step_index`, `source`, `type`, `status`, `created_at`, `content`, `model`, `input_tokens`, `cache_read_tokens`, `output_tokens`, `thinking`, `tool_calls`, `error`, `truncated_fields`다. 모든 키가 필수라는 의미는 아니다. step_index는 정수, created_at은 Z로 끝나는 ISO 문자열이다. 파일 내 시간 역전은 관찰하지 않았다. truncated_fields는 문자열 배열이다.

| type | source | status | 관찰 내용 |
|---|---|---|---|
| USER_INPUT | USER_EXPLICIT | DONE | content 문자열. 18/18에서 시작 공백 허용, `<USER_REQUEST>본문</USER_REQUEST>`, 공백 허용, `<ADDITIONAL_METADATA>…</ADDITIONAL_METADATA>` 순서. 뒤에 추가 문자열이 있는 경우는 CLI 전부와 앱 4행. USER_REQUEST 여는 태그와 닫는 태그 각 1개 |
| PLANNER_RESPONSE | MODEL | DONE | 도구 없는 content 문자열에 별도 thinking이 있을 수 있음. 다른 형태는 content 없이 tool_calls 존재 |
| GENERIC | MODEL | DONE, ERROR, RUNNING | content. ERROR에는 별도 error |
| SYSTEM_MESSAGE | SYSTEM | DONE | 공개 본문 제외 |
| CHECKPOINT | SYSTEM | DONE | 공개 본문 제외 |

### 공개 발화 배치 v2 (2026-12-14)

Phase A의 표본과 제품 버전은 당시 관찰이다. [현행 계약](../docs/sot/CLIENTS.md)은 두 출처 모두 명시적으로 승인한 대화의 전체 파일을 대조한다. 구 매핑의 `verified_finals`와 Hook 입력은 읽기 권한을 주지 않는다. 사용자 요청과 도구 없는 공개 응답을 중간 위치에서도 각각 저장한다. 이 분류는 실제 화면 일치 또는 최종 응답 여부를 입증하지 않는다. 도구 호출이 있는 PLANNER_RESPONSE와 SYSTEM_MESSAGE·CHECKPOINT·GENERIC의 DONE·ERROR·RUNNING은 잘림과 error가 있어도 순서 검사 후 제외한다. 세 상태의 허용은 현재 파서 계약이며, 위 표는 조사 당시에 관찰한 조합만 표시한다. 공개 행의 잘림·오류, 미완성 끝줄, 순서 오류와 미지원 조합은 해당 파일 전체를 보류한다. 실제 화면 대조는 NOT_RUN이다.

### 당시 지원 조건과 보류 경계 (v2 이전)

- 두 출처 모두 행 최상위에 project·workspace·cwd·conversation·version·parent·id 계열 키가 없었다. [귀속 계약](../docs/sot/CLIENTS.md)에 따라 검증된 transcript 근거, 공식 Hook workspacePaths와 바인딩 대조, 명시 승인된 대화별 매핑 순으로 확인한다. 근거 충돌은 보류한다. rootConversationId는 직계 부모를 뜻하지 않는다. 사본 관계가 불확실하면 병합하지 않는다.
- 유일한 USER_REQUEST 내부만 허용한다. 메타데이터·후행 문자열·thinking·도구·GENERIC·SYSTEM_MESSAGE·CHECKPOINT는 공개 본문에서 제외한다. 다른 필드에서 본문이나 비공개 데이터를 추정하지 않는다.
- 도구 없는 응답 본문도 후보다. 중간 응답을 최종으로 취급하지 않는다. DONE, 파일 끝 또는 다음 사용자 행 직전이라는 위치만으로 공개 최종 여부를 확정할 수 없다. 최종 여부가 불명확하거나 잘림·중복 또는 불명확한 순서·사용자 부재·귀속 충돌·미확인 조합이 있으면 보류하고 체크포인트를 전진하지 않는다.
- 매번 파일 전체를 읽고 검증 가능한 부분만 지원한다. 전체 동기화와 배치는 관찰한 사본 전체를 대조한다. 승인 범위의 Stop은 지정한 한 파일과 저장 사건만 대조한다. 아직 발견하지 않은 사본은 이후 전체 대조 대상이다.

### 격리 검증 범위

변경 전 기준 `aeed655`에서 잠금 파일로 설치 후 `npm test` 94건이 통과했다. 기본 임시 폴더에서 `mkdtemp`가 EPERM으로 실패해 테스트 프로세스의 TEMP와 TMP를 작업 트리의 `node_modules/.tmp`로 지정했다. [합성 표본](../test/fixtures/agy.mjs)은 이 기준선에 포함되지 않는다. 실제 세션·호스트 설정·서비스를 이용한 수집 검증은 NOT_RUN이다.

## 이전 조사 · 2026-12-13

이하 BLOCKED 결과는 기존 어댑터의 기록이다. 변경 후 인수에는 출처별 새 측정이 필요하다.

Windows, Node 24.18.0, 기준 0664ab7fbf7dbe1f3e336316d06a169aaf478c42. [P2](local-session-p2.md)의 DB 파일 수는 이번 조사에서 다시 세지 않았다. CLI와 앱 모두 공식 경로 단서는 있다. 현재 작업 트리는 UNBOUND이고 저장소에는 검증할 실제 종료 표본이 없다. 호스트 로그·DB를 열거나 훅을 설치하지 않았다.

| 검수 | 로컬 확인 | 기존 대화 이관 | 이후 수집 | scan 보류 코드 |
|---|---|---|---|---|
| 01 CLI | agy --version 1.5.30 | BLOCKED | BLOCKED | AGY_CLI_NO_READ_ONLY_EXPORT |
| 02 앱 | 시작 메뉴 바로 가기 확인, 대상 실행 파일 버전 미확인 | BLOCKED | BLOCKED | AGY_APP_NO_READ_ONLY_EXPORT |

## 읽기 경로 대조

- CLI에서 agy help conversations, agy conversations list --help, agy acp --help와 최상위 도움말을 확인했다. [대화 관리](https://antigravity.google/docs/cli/conversations/)의 list는 목록·용량을 제공한다. clean과 compact는 원본을 변경한다. --output-format stream-json은 실행 중인 인쇄 모드의 출력이다. 기존 대화를 재개하거나 변경하는 명령은 실행하지 않았다.
- [ACP](https://antigravity.google/docs/ide/extensions/acp/)의 session/load는 이력을 재생하지만 이전 확장 기록을 자동 전환할 수 있다. CLI 목록에는 앱·IDE 대화가 없고 해당 ID를 로드하면 -32002가 발생한다. [변경 이력](https://antigravity.google/changelog)의 앱 2.19.1 PDF 내보내기는 Markdown 파일·산출물에 적용된다. 앱의 사건별 내보내기는 확인하지 못했다. IDE 버전을 앱 버전으로 대체하지 않았다.
- [공식 Hooks](https://antigravity.google/docs/hooks/)는 두 제품 모두 transcriptPath가 가리키는 transcript.jsonl을 명시한다. CLI의 앱 데이터 구분자는 antigravity-cli, 앱은 antigravity다. [CLI 상태 표시줄](https://antigravity.google/docs/cli/statusline/)의 transcript_path는 파일 생성 이전에도 전달될 수 있다. 예시 경로를 조합해 자동 탐색하지 않는다. 문서에서 확인한 필드는 훅 입력이다. 저장된 JSONL 각 행에 같은 필드가 있다고 가정할 수 없다.

| 검증 대상 | CLI | 앱 |
|---|---|---|
| 목록·역사 범위 | list로 요약 가능, 과거 파일 완전성 미확인 | ACP 목록 제외, 일괄 내보내기 미확인 |
| 프로젝트 | 훅 workspacePaths와 cwd를 실제 등록 루트와 대조해야 함 | 동일, 복수 루트·혼합 입력 보류 |
| 세션·부모 | conversationId, 1.5.22부터 rootConversationId | conversationId, 2.38.0부터 rootConversationId |
| 사건 ID·시각·순서 | 저장 행의 안정 키와 재개 후 순서 미검증 | 미검증 |
| 공개 역할·도구 | 훅의 마지막 입력과 도구 알림만으로 공개 대화 전체를 복원할 수 없음 | 동일 |
| 종료 | Stop의 terminationReason·fullyIdle·continuationActive 확인 필요 | 동일 |
| 재개·분기 | ACP 재개·분기 가능, 저장 행 계보 미검증 | 저장 행 계보 미검증 |
| 생성 기기 | 미확인 | 미확인 |

최상위 대화 ID는 직계 부모나 사건 ID를 보장하지 않는다. 같은 ID를 가진 CLI·앱 자료도 프로젝트·순서·내용과 분기 관계를 확인하기 전에는 병합하지 않는다. 같은 문장이 다른 사건에서 반복된 경우 각각 보존한다.

## 검증 결과와 재개 입력

- PASS — [격리 시험](../test/session-import.test.mjs)에서 CLI와 앱 각각 scan·import 미리보기·적용·sync 미리보기·적용의 보류를 확인한다. 임의 transcript.jsonl은 UNSUPPORTED_SOURCE다. 합성 파일과 바인딩 바이트가 유지되고 프로젝트 데이터가 생성되지 않는다.
- NOT_RUN — 두 제품의 실제 원본 전후 해시, 자동 전환 여부, 사건·역할·순서·도구 일치, 혼합 프로젝트 격리, 원본 분리 복원, 재수집 신규 0건, 양쪽 사본 중복 대조. 합성 보류 시험을 실제 수집 성공에 포함하지 않는다.
- 01은 생성 버전을 확인한 CLI 종료 대화와 상태 표시줄 또는 훅의 대응 메타데이터가 필요하다. 02는 앱 버전과 앱에서 별도로 선택한 종료 대화 및 대응 메타데이터가 필요하다. 각 제품에서 바인딩을 확인한 뒤 읽기 전용 격리 사본과 실제 화면의 정답을 대조한다. 훅 전체 인수·출력·숨은 문맥은 저장하지 않는다.
- 확인된 형식만 기존 Transcript와 selectEvents로 연결한다. 출처별로 읽기 전후 해시와 재처리 결과를 비교하고, 격리본에서 원본 없이 재색인한 뒤 사건·분기·근거를 확인한다. 지속 수집은 새 턴·재시작·중단과 훅 누락을 추가 검증한다. 한쪽만 통과하면 다른 쪽은 계속 보류한다.
