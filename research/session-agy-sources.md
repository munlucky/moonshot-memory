# Antigravity 세션 출처 01·02 · 2026-12-13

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

- PASS — [격리 시험](../test/session-adapters.test.mjs)에서 CLI와 앱 각각 scan·import 미리보기·적용·sync 미리보기·적용의 보류를 확인한다. 임의 transcript.jsonl은 UNSUPPORTED_SOURCE다. 합성 파일과 바인딩 바이트가 유지되고 프로젝트 데이터가 생성되지 않는다.
- NOT_RUN — 두 제품의 실제 원본 전후 해시, 자동 전환 여부, 사건·역할·순서·도구 일치, 혼합 프로젝트 격리, 원본 분리 복원, 재수집 신규 0건, 양쪽 사본 중복 대조. 합성 보류 시험을 실제 수집 성공에 포함하지 않는다.
- 01은 1.5.30의 선택된 종료 대화와 상태 표시줄 또는 훅의 대응 메타데이터가 필요하다. 02는 앱 버전과 앱에서 별도로 선택한 종료 대화 및 대응 메타데이터가 필요하다. 각 제품에서 바인딩을 확인한 뒤 읽기 전용 격리 사본과 실제 화면의 정답을 대조한다. 훅 전체 인수·출력·숨은 문맥은 저장하지 않는다.
- 확인된 형식만 기존 Transcript와 selectEvents로 연결한다. 출처별로 읽기 전후 해시와 재처리 결과를 비교하고, 격리본에서 원본 없이 재색인한 뒤 사건·분기·근거를 확인한다. 지속 수집은 새 턴·재시작·중단과 훅 누락을 추가 검증한다. 한쪽만 통과하면 다른 쪽은 계속 보류한다.
