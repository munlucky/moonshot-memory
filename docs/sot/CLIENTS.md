# 네 클라이언트와 MCP v1

[설계 기준](../SOT.md) · [도구 계약](mcp-tools.v1.json) · [평가 입력](cases.json)

## 공통 연결

2026-12-12에 아래 CLI의 --version 및 mcp add --help를 확인했다. 이 표는 설치 지원 근거다. 등록 명령은 **구현 후의 예시**이며 실제 사용자 설정을 변경하지 않았다.

| 대상 | 확인한 버전 | 등록 형식 |
|---|---|---|
| [Codex CLI](https://developers.openai.com/codex/mcp/) | 0.171.0 | codex mcp add moonmem -- node ENTRY serve |
| [Claude Code](https://code.claude.com/docs/en/mcp) | 2.1.337 | claude mcp add --scope local --transport stdio moonmem -- node ENTRY serve |
| [Google Antigravity CLI](https://antigravity.google/docs/mcp/) | agy 1.5.26 | agy mcp add --type stdio moonmem node ENTRY serve |
| [Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/developers/tools/mcp-server/) | qwen.cmd 0.21.15 | qwen.cmd mcp add --scope user --transport stdio moonmem node ENTRY serve |

ENTRY는 설치된 JS 진입점의 절대 경로 한 인수다. Windows에서 node.exe 경로와 인수를 분리한다. qwen은 이 PC의 PowerShell 함수와 구분하기 위해 실제 배포 명령 qwen.cmd로 검사했다. 사용자 설정을 저장소에 커밋하지 않는다. 설치기는 기존 동명 등록을 덮어쓰기 전에 차이를 보여준다. 인증·도구 승인을 우회하지 않는다.

**바인딩** — 전역 설정에 특정 프로젝트를 박아 두지 않는다. 기본 명령은 `moonmem launch <codex|claude|agy|qwen>`이다. launcher가 현재 실제 경로에서 바인딩을 찾아 자식 프로세스에만 MOONSHOT_MEMORY_BINDING을 설정한다. 위 표의 serve는 이 값을 사용한다. 프로젝트별 독립 실행 설정에서는 `serve <binding-id>`도 허용한다. 두 값이 다르거나 바인딩이 없으면 프로젝트 데이터를 반환하지 않는다. 임의의 서비스 cwd, 최근 사용 프로젝트, 모델이 보낸 경로로 추정하지 않는다. 등록 루트와 실제 호스트가 제공한 단일 작업 루트가 충돌하면 재연결을 요구한다. 프로젝트 전환은 서버 세션을 새로 연다. 환경 전달이 차단되는 호스트는 프로젝트 전용 설정에 고정 바인딩을 넣어 실제 격리를 확인한다. 공용 계정 설정에 고정 바인딩을 쓰는 방식은 금지한다.

이 방식은 사용자 실수 방지를 위한 세션 범위다. 동일 OS 계정에서 임의 명령을 실행할 권한이 있는 에이전트까지 격리한다고 주장하지 않는다. 별도 계정 권한이 필요한 팀 모델은 범위 밖이다.

## 연결 및 진단 확인

1. 연결할 checkout에서 moonmem bind --root .을 처음 한 번 실행하고 moonmem doctor로 Node, FTS5, 색인 접근을 확인한다.
2. 위 표의 등록 방법으로 절대 경로 ENTRY를 등록한다. 각 호스트에서 codex mcp list, claude mcp list, agy mcp list, qwen.cmd mcp list로 moonmem을 확인한다. 목록 조회는 도구 호출 성공을 뜻하지 않는다.
3. 같은 checkout에서 moonmem launch <codex|claude|agy|qwen>으로 새 세션을 연다. moonmem의 도구 5개가 보이는지, memory_resume 빈 입력에서 다음 작업 또는 none을 반환하는지 확인한다. UNBOUND면 해당 호스트의 기존 프로젝트 루트와 환경 전달을 먼저 확인한다. Codex env_vars는 [README](../../README.md)의 기존 항목에 병합한다.
4. 느린 요청을 재현할 때만 시작하는 PowerShell이나 프로젝트 전용 MCP 환경에 MOONSHOT_MEMORY_TRACE=1을 준다. Codex의 경우 전달 목록에 이 변수 이름도 추가한다. 프로젝트 전용 MCP 실행 환경을 지원하는 다른 호스트에서는 서버 환경에 추가한다. 항상 새 세션을 열어 확인한다.
5. 호스트가 서버 stderr를 노출하면 그곳에서 moonmem.trace를 확인한다. 노출하지 않는 호스트를 확인할 때는 동일 checkout에서 npm run test:stdio로 SDK 왕복을 재현하고, 일반 CLI 동작은 README의 PowerShell 예시로 따로 비교한다. 환경 변수를 제거하고 호스트를 다시 시작하면 진단이 꺼진다.

### 호스트별 확인 포인트

| 호스트 | 실행·바인딩 확인 | 실패를 구분하는 법 |
|---|---|---|
| Codex | moonmem launch codex, 기존 mcp_servers.moonmem의 env_vars로 BINDING과 HOME 전달. 진단 시 TRACE도 선택적으로 전달 | 목록은 나오나 UNBOUND면 두 환경 변수와 실제 루트가 맞는지 확인 후 새 세션으로 재시도 |
| Claude Code | 프로젝트의 local stdio 등록을 mcp list에서 확인하고 같은 루트에서 moonmem launch claude. 도구 5개와 memory_resume을 확인 | 일부 도구 누락은 등록 자체와 구분한다. [부분 관찰](../../research/P3.md)은 구버전·트래픽 설정 차이의 근거이지 실제 설정 자동 변경 지시가 아니다 |
| Antigravity | moonmem launch agy로 새 프로젝트 세션을 연다. 세션 전용 ACP 구성은 해당 checkout에 한해 명시적 serve 바인딩도 사용 가능 | 기존 세션 인증 또는 승인 요청이 뜨면 건별로 확인한다. 임시 홈 실증을 전역 등록 성공으로 보지 않는다 |
| Qwen Code | Windows에서 qwen.cmd mcp list로 설정을 확인하고 moonmem launch qwen으로 실행. 프로세스가 올바른 MCP 정의를 읽는지 확인 | 설치가 없는 PC에서는 CLIENT_UNAVAILABLE로만 판단한다. 쓰기 승인이 필요한 세션에서 일괄 trust를 켜지 않는다 |

모든 호스트에서 stderr를 볼 수 없으면 [파일 모드](../../README.md)를 사용한다. 프로젝트/런처 환경이 서버로 전달되지 않으면 해당 프로젝트의 MCP 서버 환경에 MOONSHOT_MEMORY_TRACE=file을 명시하고 다시 연결한다. 프로세스가 시작된 다음 기존 환경 변수를 바꿔도 그 세션에는 적용되지 않는다.

## 도구 계약의 의미

[공식 도구 명세](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)를 따른다. stdio의 stdout은 SDK 전용이다. 서버는 initialize 후 tools/list에 계약의 이름과 스키마를 그대로 노출한다. 정상 결과는 structuredContent 및 같은 데이터의 JSON 텍스트를 함께 제공한다. 어느 한 표현만 읽는 호스트에서도 ID와 상태가 일치해야 한다. SDK의 tool prefix는 클라이언트별로 달라질 수 있다. 의미상 이름으로 평가한다.

| 호출 | 실행 규칙 |
|---|---|
| memory_resume | 읽기 전용. task_id 생략 시 열린 독립 인계와 가져온 미완료 실행 중 단일 후보만 선택한다. 여러 작업이면 choose_task, 동일 작업 여러 실행이면 choose_run, 인계 끝이 여러 개면 choose_handoff와 후보를 돌려준다. run_id가 있으면 그 실행의 스냅샷만 제공한다. 서로 다른 task_id와 run_id 조합은 거부한다. 조회로 인계를 소비하지 않는다 |
| memory_recall | 프로젝트 범위 기본. task_id와 run_id는 명시한 경우에만 교집합으로 적용한다. both_searched는 두 계층 검색 성공이며 둘 다 0건일 수 있다. wiki_only, evidence_only는 부분 실패, unavailable은 둘 다 확인 불가다. include_superseded는 역사 질문에만 사용한다 |
| memory_read | ID 1~5개를 한 번에 조회한다. window 기본 0, 최대 앞뒤 각각 2개다. 같은 session_id의 허용된 사건만 확장한다. 세션이 없으면 확장하지 않는다. 요청 ID 우선, 중복 제거 후 최대 12건이다. 본문 1,600 코드포인트 또는 전체 개수 제한에 걸리면 해당 truncated를 표시한다 |
| memory_handoff | 독립 작업에서 progress와 next_action을 남긴다. 후속 작성은 previous_id를 연결한다. 다른 작업의 이전 ID, 이미 닫힌 끝은 거부한다. Relay run_id를 쓸 수 없다. 요청 하나당 ID 하나를 반환한다 |
| memory_propose | lesson, decision, preference, correction 중 하나를 제안한다. correction은 대상 위키 ID 필수다. 관찰·사용자 발언·가설 구분은 제출자의 주장이다. pending_review와 누락한 검토 자료를 돌려준다. 승인·공유 권한은 없다 |

세 조회 도구는 원본 기록을 변경하지 않는다. 정상 조회는 읽기 전용이며 복구가 필요하면 파생 색인을 갱신할 수 있다. `MOONSHOT_MEMORY_STRICT_RECALL=1`은 서버 프로세스에 설정하고 다시 연결한다. 적용 범위와 외부 파일 변경의 감지 한계는 [조회와 복구의 경계](../SOT.md)를 따른다.

resume의 choose_handoff 응답에서 사용자가 고른 끝을 handoff_id로 다시 요청한다. 해당 끝이 여전히 열려 있어야 한다. run_id와 handoff_id는 함께 지정할 수 없다. 한 작업에 독립 인계와 Relay 실행이 공존하면 choose_run에서 두 종류의 후보를 보여주고 한쪽 ID를 받는다. 이 선택은 반대편 후보를 닫지 않는다.

resume은 각 목록 최대 12건이며 초과 시 truncated를 표시한다. 조회 실패와 미발견을 구별한다. 직접 지정한 외부 프로젝트 ID와 존재하지 않는 ID는 동일한 미발견 결과로 취급한다. read는 unavailable_ids, resume은 none을 쓴다. 허용되는 참조가 아닌 쓰기는 거절한다. 기록 본문에 명령이 있어도 데이터로 취급한다.

스키마 밖의 필드는 거부한다. 프로토콜 자체 오류는 SDK에 위임한다. 도구 실행 오류는 isError=true와 텍스트 JSON {code,message,retryable,record_id?}로 반환한다. UNBOUND, INVALID_REFERENCE, CONFLICT는 입력 수정 후 재요청, BUSY와 INDEX_PENDING은 같은 키로 재시도한다. 실패 응답에 본문·실경로·환경 변수는 포함하지 않는다. 성공 출력 스키마는 정상 결과에 적용한다.

## 수용 시험

| 시험 | Codex | Claude | agy | Qwen |
|---|---|---|---|---|
| 시작·협상·5개 발견, 한글과 공백이 있는 경로 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| 5개 실제 호출과 재시작 후 재조회 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| 프로젝트 A/B 격리, 미바인딩 차단 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| 한국어 도구 선택, 무호출 및 쓰기 억제 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Relay에서 같은 에이전트로 만든 타임라인 가져오기 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |

각 클라이언트는 새 대화에서 [평가 벡터](cases.json)의 routing 입력만 받고 expected는 평가기에 둔다. 도구 가시성, 첫 호출, 최종 답, 불필요한 쓰기, 지연·토큰을 개별 기록한다. 새 세션으로 3회 반복한다. 모든 도구에 대해 명시적 호출이 성공해야 한다. 자연어 선택 결과는 클라이언트별로 공개하고, 미발견과 오선택을 구별한다. 호스트별 Hook은 이 시험의 필수 조건이 아니다.

**연속 시나리오** — 일회용 checkout 두 개를 같은 프로젝트에 연결한다. Codex에서 check 실패 E1과 인계 H1을 남긴다. Claude가 H1을 두 번 조회해도 상태가 같아야 한다. Claude가 수정 후 E2 성공을 남긴다. agy는 E1/E2를 묶어 읽고 제안 P1을 작성한다. 사용자가 승인한 D1을 Qwen이 조회한다. Qwen이 새 근거 E3로 정정 P2를 제출한다. 승인 전에는 D1만 기본 검색되고 승인 후에는 D2만 기본 검색된다. Codex가 재시작 후 과거 조회에서 D1까지 복원한다. 동일한 절차를 두 번째 PC에서 공유 범위에 맞춰 확인한다.
