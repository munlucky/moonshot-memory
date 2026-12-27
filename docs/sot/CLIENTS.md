# 네 클라이언트와 MCP v1

[설계 기준](../SOT.md) · [도구 계약](mcp-tools.v1.json) · [평가 입력](cases.json)

## 공통 연결

2026-12-12 격리 작업 환경에서 --version으로 Codex 0.177.1, Claude Code 2.1.337, agy 1.5.30을 확인했다. qwen.cmd와 moonmem은 이 환경의 PATH에서 발견하지 못했다. 네 사용자 설정의 전역 moonmem 항목과 Claude 프로젝트별 moonmem 항목은 없었다. 별도 경로의 설치 여부와 실제 호출은 미확인이다. 도입 직전에 다시 확인한다.

아래는 이전 --version 및 mcp add --help 조사 기록이다. 이 표는 설치 지원 근거다. 등록 명령은 **구현 후의 예시**이며 실제 사용자 설정을 변경하지 않았다.

| 대상 | 확인한 버전 | 등록 형식 |
|---|---|---|
| [Codex CLI](https://developers.openai.com/codex/mcp/) | 0.171.0 | codex mcp add moonmem -- node ENTRY serve |
| [Claude Code](https://code.claude.com/docs/en/mcp) | 2.1.337 | claude mcp add --scope local --transport stdio moonmem -- node ENTRY serve |
| [Google Antigravity CLI](https://antigravity.google/docs/mcp/) | agy 1.5.26 | agy mcp add --type stdio moonmem node ENTRY serve |
| [Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/developers/tools/mcp-server/) | qwen.cmd 0.21.15 | moonmem setup qwen --dry-run 후 적용. 서버 명령은 node ENTRY serve --qwen |

ENTRY는 설치된 JS 진입점의 절대 경로 한 인수다. Windows에서 node.exe 경로와 인수를 분리한다. qwen은 이 PC의 PowerShell 함수와 구분하기 위해 실제 배포 명령 qwen.cmd로 검사했다. 사용자 설정을 저장소에 커밋하지 않는다. 설치기는 기존 동명 등록을 덮어쓰기 전에 차이를 보여준다. 인증·도구 승인을 우회하지 않는다.

**바인딩** — 전역 설정에 특정 프로젝트를 박아 두지 않는다. roots 기능을 선언하면 초기 응답에서 프로젝트 안내를 비우고 첫 도구 목록 또는 호출에서 범위를 확정한다. 등록된 시작 폴더와 다른 프로젝트면 본문을 내보내지 않는다. 매 호출마다 모든 로컬 file URI의 실제 디렉터리를 확인한다. 고정 ID가 없으면 서버 시작 폴더나 호스트가 보낸 단일 루트에서 소속이 확인된 연결 worktree를 자동 등록한다. 여러 루트에서는 기존 등록이 정확히 하나여야 한다. 고정 ID가 있으면 이 바인딩과 일치해야 한다. roots 기능이 없으면 명시적 ID 또는 launch 환경이 필요하다. 빈 목록이나 검증 오류는 고정 ID가 있어도 UNBOUND다. 최초 연결의 바인딩과 프로젝트를 세션에 고정한다. 전환 시 새 서버가 필요하다. launcher가 현재 실제 경로에서 바인딩을 찾아 자식 프로세스에만 MOONSHOT_MEMORY_BINDING을 설정한다. 위 표의 serve는 이 값을 사용한다. 프로젝트별 독립 실행 설정에서는 `serve <binding-id>`도 허용한다. 두 값이 다르거나 바인딩이 없으면 프로젝트 데이터를 반환하지 않는다. 임의의 서비스 cwd, 최근 사용 프로젝트, 모델이 보낸 경로로 추정하지 않는다. 등록 루트와 호스트의 작업 루트가 충돌하면 재연결을 요구한다. 프로젝트 전환은 서버 세션을 새로 연다. 환경 전달이 차단되는 호스트는 프로젝트 전용 설정에 고정 바인딩을 넣어 실제 격리를 확인한다. 공용 계정 설정에 고정 바인딩을 쓰는 방식은 금지한다.

이 방식은 사용자 실수 방지를 위한 세션 범위다. 동일 OS 계정에서 임의 명령을 실행할 권한이 있는 에이전트까지 격리한다고 주장하지 않는다. 별도 계정 권한이 필요한 팀 모델은 범위 밖이다.

## 사용자 범위 직접 설정

`moonmem install`은 감지한 호스트마다 아래 미리보기와 적용을 실행한다. 동의하면 네 호스트의 세션 시작 훅에서 새 Git 프로젝트를 등록한다. Codex는 `/hooks`에서 한 번 승인한다.

`moonmem uninstall`은 설치 기록이 있는 MCP 항목, 지침 블록과 SessionStart 훅을 현재 파일에서 제거한다. 프로젝트별 Codex 고정 경로는 setup이 바꾼 부분만 되돌린다. 다른 설정은 다시 직렬화하지 않는다. 수정한 항목은 남기고 경로와 종류를 알린다. 설치 때 만든 파일만 비어 있으면 지운다. `setup --restore`의 파일 전체 대조는 유지한다.

`moonmem setup HOST`는 기본 미리보기다. `--dry-run`도 같다. 파일별 변경과 digest를 확인한 뒤 `--apply DIGEST`로 적용한다. 기존 동명 서버 정의가 다르면 conflict다. 같은 상위 폴더의 다른 커밋 설치본을 가리키는 것만 다르면 upgrade로 표시하고 커밋 부분만 바꾼다. codex는 등록한 프로젝트의 .codex/config.toml이 해당 바인딩을 옛 설치본에 고정한 경우도 upgrade 파일로 함께 보여 주고 바꾼다. `--diagnose`는 설정과 지침 일치 여부만 확인한다. 실제 호출은 아래 절차로 별도 확인한다.

지침에 관리 표지가 없으면 추가한다. [0616f38 블록](../../research/retrieval-baseline.md) 또는 0dfc409, f205dc7, 613ae5a(Claude·Codex) 관리 블록이 독립된 줄에서 시작하고 끝나며 내부 LF와 공백까지 정확히 일치하는 한 건이면 upgrade로 표시한다. 0dfc409에서 선택 등록했던 동일 진입점의 `--episodes-v1` 서버 설정도 기본 `serve`(Qwen은 `serve --qwen`)로 upgrade·복원한다. 현행 블록과 서버 설정 한 건은 matched다. 편집·중복·불완전한 블록이나 다른 진입점·누락된 `--qwen`은 conflict로 두 파일 모두 보존한다. `--restore DIGEST`는 적용 당시 digest로 추가분을 제거하거나 이전 블록·설정을 복원한다. 적용 후 편집한 파일은 충돌로 보호한다. 데이터 홈 setup/에 복원용 위치와 해시, 교체 시 이전 버전 표지(`f205dc7`, `0616f38`, `0dfc409`, `0dfc409-episodes-v1`)만 기록하며 사용자 설정 본문은 복사하지 않는다.

Claude와 Codex 지침에는 턴을 끝내기 전에 이번 작업을 넘어 적용할 사용자 규칙을 확인하고 memory_propose로 제안하라는 문장이 하나 더 있다. 격리한 Claude Code 단일 실행에서 이 문장이 없으면 규칙 18개 중 0개, 있으면 16개 중 5개를 제안했고 일회성 지시 6개는 제안하지 않았다. Codex는 규칙 16개 중 6개에서 16개로 늘었고 일회성 지시 6개는 제안하지 않았다. Qwen과 agy는 측정하지 않아 문구를 바꾸지 않았다. 제안은 검토 대기이며 자동 승인하지 않는다.

| HOST | MCP | 작업 지침 | SessionStart 훅 |
|---|---|---|---|
| codex | ~/.codex/config.toml (CODEX_HOME 우선) | 같은 폴더 AGENTS.md | 같은 폴더 hooks.json |
| claude | ~/.claude.json | ~/.claude/CLAUDE.md | ~/.claude/settings.json |
| agy | ~/.gemini/config/mcp_config.json | ~/.gemini/GEMINI.md | ~/.gemini/config/hooks.json |
| qwen | ~/.qwen/settings.json | ~/.qwen/QWEN.md | ~/.qwen/settings.json |

네 호스트 모두 SessionStart 훅도 같은 미리보기·적용·복원·진단으로 등록한다. 명령은 메모리 홈의 고정 파일 `hook.mjs`를 부르며 `hook-config`의 출력과 같다. Codex는 훅 승인을 순번으로 기억하므로 기존 훅 뒤에 추가한다. 같은 명령이 모든 시작 유형에 한 번 등록돼 있으면 timeout이 있어도 matched다. 이때는 복원 기록에 넣지 않아 `--restore`가 지우지 않는다. matcher로 범위를 줄였거나, 명령을 고쳤거나, 두 번 등록했거나, 예전 `hook-context` 직접 등록이 있으면 conflict이며 설정을 바꾸지 않는다. 등록돼 있어도 `hook.mjs`나 `release.json`이 없으면 configured가 아니며 적용하면 다시 만든다. 복원은 훅 등록만 지우고 이 두 파일은 남긴다. Codex는 사용자가 `/hooks`에서 승인해야 훅을 실행한다. setup은 승인 여부를 확인하지 않는다.

Qwen은 Claude와 같은 그룹과 텍스트 출력을 쓴다. Antigravity는 `moonmem.SessionStart`에 명령을 바로 넣는다. `enabled:false`면 충돌로 남긴다. 입력의 `cwd`가 비면 `workspacePaths`가 한 곳일 때만 쓴다. 응답은 `injectSteps` JSON이며 전달할 내용이 없으면 `{}`다.

표준 JSON 객체와 Codex 전용 TOML 테이블 추가를 지원한다. [agy 설정 경로](https://antigravity.google/docs/settings/?tab=cli)와 [전역 지침](https://antigravity.google/docs/cli/gcli-migration/)을 사용한다. 기존 사용자 홈과 설치된 진입점에서 실행한다. 실제 도구 호출, 지침 로딩, roots 전달은 호스트별 NOT_RUN이다.

setup의 capabilities는 해당 서버 설정이 제공하는 입력 형식이다. Codex·Claude·agy는 일반 조회와 경험 조회의 task_id 또는 record_ids를 지원한다. Qwen은 필수 조회 입력만 사용한다. memory_resume에는 빈 객체를 주고 경험 조회에는 record_ids만 준다. 새 세션에서 관련 과거 결정과 검사는 memory_recall과 memory_read로 대조한다. 다음 행동은 memory_resume의 열린 인계에서만 확인한다. 설정 파일 일치와 실제 호스트의 지침·도구 로딩은 따로 확인한다.

## 연결 및 진단 확인

1. 연결할 checkout에서 moonmem bind --root .을 처음 한 번 실행하고 moonmem doctor로 Node, FTS5, 색인 접근을 확인한다.
2. 위 표의 등록 방법으로 절대 경로 ENTRY를 등록한다. 각 호스트에서 codex mcp list, claude mcp list, agy mcp list, qwen.cmd mcp list로 moonmem을 확인한다. 목록 조회는 도구 호출 성공을 뜻하지 않는다.
3. 같은 checkout에서 moonmem launch <codex|claude|agy|qwen>으로 새 세션을 연다. moonmem의 v1 도구 5개와 버전이 명시된 `memory_episode_v1`(구버전 5도구 고정은 `--v1-only`)이 보이는지, memory_resume 빈 입력에서 다음 작업 또는 none을 반환하는지 확인한다. UNBOUND면 해당 호스트의 기존 프로젝트 루트와 환경 전달을 먼저 확인한다. Codex env_vars는 [README](../COMMANDS.ko.md)의 기존 항목에 병합한다.
4. 느린 요청을 재현할 때만 시작하는 PowerShell이나 프로젝트 전용 MCP 환경에 MOONSHOT_MEMORY_TRACE=1을 준다. Codex의 경우 전달 목록에 이 변수 이름도 추가한다. 프로젝트 전용 MCP 실행 환경을 지원하는 다른 호스트에서는 서버 환경에 추가한다. 항상 새 세션을 열어 확인한다.
5. 호스트가 서버 stderr를 노출하면 그곳에서 moonmem.trace를 확인한다. 노출하지 않는 호스트를 확인할 때는 동일 checkout에서 npm run test:stdio로 SDK 왕복을 재현하고, 일반 CLI 동작은 README의 PowerShell 예시로 따로 비교한다. 환경 변수를 제거하고 호스트를 다시 시작하면 진단이 꺼진다.

### 호스트별 확인 포인트

| 호스트 | 실행·바인딩 확인 | 실패를 구분하는 법 |
|---|---|---|
| Codex | moonmem launch codex, 기존 mcp_servers.moonmem의 env_vars로 BINDING과 HOME 전달. 진단 시 TRACE도 선택적으로 전달 | 목록은 나오나 UNBOUND면 두 환경 변수와 실제 루트가 맞는지 확인 후 새 세션으로 재시도 |
| Claude Code | 프로젝트의 local stdio 등록을 mcp list에서 확인하고 같은 루트에서 moonmem launch claude. 도구 5개와 memory_resume을 확인 | 일부 도구 누락은 등록 자체와 구분한다. [부분 관찰](../../research/P3.md)은 구버전·트래픽 설정 차이의 근거이지 실제 설정 자동 변경 지시가 아니다 |
| Antigravity | moonmem launch agy로 새 프로젝트 세션을 연다. 세션 전용 ACP 구성은 해당 checkout에 한해 명시적 serve 바인딩도 사용 가능 | 기존 세션 인증 또는 승인 요청이 뜨면 건별로 확인한다. 임시 홈 실증을 전역 등록 성공으로 보지 않는다 |
| Qwen Code | Windows에서 qwen.cmd mcp list로 설정을 확인하고 moonmem launch qwen으로 새 세션을 연다. 승인 위키의 주제를 자연어로 묻고 recall에 query만, read에 검색된 ids만 전달하는지 확인한다 | 선택 필드가 보이면 settings.json의 moonmem.args와 실행 중인 설치 경로를 [전환 절차](ROLLOUT.md)와 대조한다. 설치가 없으면 CLIENT_UNAVAILABLE로 판단한다. 쓰기 승인이 필요한 세션에서 일괄 trust를 켜지 않는다 |

모든 호스트에서 stderr를 볼 수 없으면 [파일 모드](../COMMANDS.ko.md)를 사용한다. 프로젝트/런처 환경이 서버로 전달되지 않으면 해당 프로젝트의 MCP 서버 환경에 MOONSHOT_MEMORY_TRACE=file을 명시하고 다시 연결한다. 프로세스가 시작된 다음 기존 환경 변수를 바꿔도 그 세션에는 적용되지 않는다.

계측은 기본으로 꺼져 있다. 활성화하면 MCP 실패의 failure에 다음 분류만 추가한다. 도구 응답과 바인딩 검증 조건은 유지한다.

| 분류 | 관찰한 위치 |
|---|---|
| arguments | serve 플래그를 소비한 뒤 인수가 둘 이상 남음 |
| roots_request, roots_empty, roots_multiple, roots_invalid | roots 요청 실패, 빈 목록, 여러 바인딩 일치, URI·실경로 검증 실패 |
| binding_missing, binding_conflict, binding_invalid, binding_root | 바인딩 단서 없음, 명시 ID와 환경 충돌, 등록 조회·검증 실패, 호스트 루트 불일치 |
| connection_changed | 검증된 바인딩이 최초 연결의 바인딩과 달라짐 |
| service | 연결 검증 이후 입력·서비스·출력 처리 실패 |

호스트의 승인 대기·취소·거부는 [격리 실행기](../../research/retrieval-paths.md)에서 별도로 집계한다. 서버 기록이 없다는 사실만으로 거부를 판정하지 않는다.

## 사건 출처와 주제

memory_handoff와 memory_propose의 선택 event는 host(codex, claude, agy, qwen), session_id, event_id 세 필드만 받는다. 종류는 호출과 basis로 구분한다. 호스트가 제공한 불투명 식별자만 사용하고 모르면 생략한다. 인계와 검사는 사건 재사용을 거부한다. 같은 사건에서 나온 별도 제안은 각각 보존하고 정확히 일치하는 제안만 검토에서 묶는다. 같은 요청은 같은 request_id와 입력으로 재시도한다. 사용자 결정의 event는 발언 출처에 대한 제출자의 주장이다. topics는 최대 8개의 짧은 검색어다. 검사와 승인된 위키의 주제는 각각 검색하며 승인 전에는 제안 주제를 노출하지 않는다. 인계와 승인 위키의 주제는 해시가 맞는 참조 근거에도 연결한다. 정정 시 이전 위키의 연결을 해제한다. memory_read는 사건이 있으면 origin에 작업과 사건 출처 및 위키의 basis를 표시한다. memory_read는 note를 반환하지 않고 같은 작업·호스트·세션의 인계와 근거만 주변에 표시한다.

## 도구 계약의 의미

[질문별 조회와 종료](../SOT.md)를 따른다. 과거 결정은 재개라는 단어가 있어도 memory_recall 한 번으로 승인 위키와 검사를 독립 검색한다. 실패 검사에 later_same_label이 있으면 같은 작업·이름의 후속 관측으로만 해석한다. 선택한 위키와 직접 관련된 검사 ID를 중복 제거해 memory_read 한 번에 확인한다. 현재 다음 행동은 memory_resume으로 열린 인계를 확인하고 없으면 미확인으로 끝낸다.

사용자 선택과 에이전트 계획은 실행 증거가 아니다. 독립 검사와 현재 코드·지침을 대조한다. 근거 변경·충돌·누락, 부분 실패와 정상 0건을 구별하고 확인되지 않은 사실을 밝힌다. 답이 확인됐거나 새 근거가 없으면 종료한다. 별도 확인할 사실과 새 단서가 모두 있을 때만 검색을 좁힌다. 거부를 우회하거나 셸·호스트 로그·L0·다른 메모리 서버로 자동 확장하지 않는다. 권한을 일괄 허용하지 않는다.

[공식 도구 명세](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)를 따른다. stdio의 stdout은 SDK 전용이다. 기본 `serve`는 initialize 후 tools/list에 [v1 계약](mcp-tools.v1.json)의 핵심 도구 5개와 버전이 명시된 `memory_episode_v1`을 함께 노출한다. `--episodes-v1`은 하위 호환 플래그로 계속 허용하며, 구버전 5도구 전용 클라이언트가 필요할 때만 `serve [--qwen] --v1-only [binding-id]`를 사용한다. 정상 결과는 structuredContent 및 같은 데이터의 JSON 텍스트를 함께 제공한다. 어느 한 표현만 읽는 호스트에서도 ID와 상태가 일치해야 한다. SDK의 tool prefix는 클라이언트별로 달라질 수 있다. 의미상 이름으로 평가한다. memory_propose는 최상위 allOf를 뺀 입력 스키마로 알리고 correction의 target_id 필수 조건은 필드 설명에 적는다. Codex가 allOf 있는 스키마의 인자 이름을 잃어 저장이 모두 실패했기 때문이다. 호출 검증은 계약 스키마 그대로다.

시작 훅과 MCP 연결 안내에서 개인 규칙은 별도 제목 아래에 온다. 충돌하면 프로젝트 규칙과 저장소를 따른다. 개인 규칙은 프로젝트 파일에 내보내지 않는다. 시작 훅의 본문 한도는 Claude와 Qwen이 9,500바이트, Codex와 Antigravity가 7,000바이트다.

roots를 선언하지 않은 클라이언트의 initialize 응답에서 instructions에는 서버를 실행한 폴더가 속한 프로젝트의 현재 승인 규칙을 담는다. 사용자 진술로 승인한 결정·선호·정정만 최신순으로 온전한 문장만 넣는다. 세션에서 검증된 검사와 함께 사용자 발화로부터 자동 추출한 정정은 user_statement로 제안한다. 과거에 observed로 저장된 정정과 assistant 변경 요약은 일반 검색에 남고 사용자 지시로 전달하지 않는다. 사용자 진술로 승인한 정정은 대체 대상이 사용자 규칙이면 그 문안과 같은 이전 사본도 연결 안내에서 제외한다. 정정 이후 다시 승인한 문안은 표시한다. 이 선별은 기존 승인 상태와 일반 검색 결과를 바꾸지 않는다. 개인 규칙까지 합쳐 안내문은 4,000자를 넘지 않는다. 넘친 규칙은 memory_recall 도구 설명에 4,000자까지 이어 싣고 그래도 남은 수를 적는다. 클라이언트 이름에 codex가 있으면 memory_recall 설명에 전체 규칙을 12,000자까지 싣는다. 2026-12-22 측정에서 Claude Code 2.1.337은 안내문과 도구 설명을 약 4,096자, Codex 0.177.3은 안내문을 약 250자에서 잘랐고 도구 설명은 16,000자까지 그대로 보였다. 그래서 첫 250자 안에 memory_recall을 불러오라는 문장을 둔다. 규칙이 있을 때 이 설명 하나만 v1 계약 문안과 다르다. 각 프로젝트 규칙 앞에 위키 ID의 앞 8자를 붙인다. 이 표기는 같은 연결의 memory_propose target_id에서만 전체 ID로 바뀐다. 8자가 겹치면 전체 ID를 쓴다. 사용자가 그 규칙을 대체하면 이 ID를 target_id로 정정을 제안하고, 함께 지킬 수 있는 규칙이면 별도로 제안하라고 안내한다. 미승인·거절·대체된 문안, 교훈, 관찰 결정은 넣지 않는다. 검토 대기 제안이 있으면 건수와 `moonmem review --interactive` 명령만 적고 첫 답 끝에 한 줄로 알리게 한다. 대기 문안은 넣지 않는다. 건수는 색인과 제안 기록만으로 센다. 같은 작업의 같은 제안은 한 건으로 센다. 실행 폴더가 바인딩 밖이거나 지정한 바인딩 ID와 다르거나 저장소 검증에 실패하면 비워 둔다. --v1-only에서도 비워 둔다. 호스트가 instructions를 모델에 보여 주는지는 호스트가 정한다. 규칙을 따르도록 강제하지 않는다.

`moonmem rules claude|codex`는 같은 현재 승인 규칙을 호스트가 항상 읽는 프로젝트 파일(CLAUDE.md, AGENTS.md)의 관리 블록으로 내보낸다. 기본은 미리보기이며 `--apply <digest>`에서만 쓴다. 블록에는 승인된 사용자 규칙과 승인된 교훈(lesson)을 넣고 폴더 경로는 넣지 않는다. 교훈 줄에는 근거가 된 통과 검사의 날짜와 감시 파일을 붙이고, 현재 코드와 비교한 뒤 쓰라는 문장 하나를 둔다. 연결 안내에는 교훈을 싣지 않는다. 2026-12-23 측정에서 연결 안내만 쓰는 현행은 승인된 교훈을 2/8 지켰고(교훈 없음과 같은 수준) 블록은 8/8, 감시 파일이 바뀐 낡은 교훈의 오적용은 0/8이었다(직접 만든 개발 과제 H88·H89). 적용한 뒤에는 approve, delete, import, 대화형 검토가 그 블록만 함께 갱신하고 결과에 `rule_files`를 적는다. 블록이 없는 파일은 만들거나 고치지 않는다. 시작 표지에는 본문 해시 12자를 적는다. 사람이 고쳤거나 표지가 깨졌으면 CONFLICT로 두고 승인은 유지한다. `--remove`는 추가한 블록만 지운다. 파일은 저장소에 커밋될 수 있으므로 공유 여부는 사용자가 정한다.

서버는 연결할 때 블록을 현재 승인 규칙과 비교한다. CLAUDE.md 블록이 같으면 안내문에는 위치만 적고 claude-code의 도구 설명에는 규칙을 싣지 않는다. 다른 호스트에는 memory_recall 설명에 규칙을 싣는다. AGENTS.md 블록이 같고 파일이 32KiB 이하이면 codex 도구 설명에서 규칙을 뺀다. 블록이 다르거나 깨졌으면 기존처럼 규칙을 보내고 그 블록이 낡았다고 적는다. 2026-12-22 Claude Code 2.1.337 측정에서 규칙 221개 중 안내문과 도구 설명으로는 77개만, 파일 블록으로는 221개가 보였다.

Qwen Code 전용으로 서버 인수를 `serve --qwen [binding-id]`로 지정한다. 모델이 임의의 작업이나 실행 ID로 검색 범위를 좁히지 않도록 memory_resume은 `{}`, memory_recall은 `{"query":"캐시"}`, memory_read는 검색 결과에서 얻은 `{"ids":["D1"]}`, memory_episode_v1은 `memory_recall`·`memory_resume`의 허용 기록 ID를 넘기는 `{"record_ids":["E1"]}` 형태만 받는다. 바인딩 확인 후 목록에 노출한 스키마로 검증하며 추가 필드(Qwen의 `task_id` 포함)는 INVALID_INPUT으로 거부한다. 조회 기본값, 쓰기 두 도구와 모든 출력은 v1과 같다. 아래 표의 선택 입력이 필요하면 일반 serve를 사용한다.

| 호출 | 실행 규칙 |
|---|---|
| memory_resume | 읽기 전용. task_id 생략 시 열린 독립 인계와 가져온 미완료 실행 중 단일 후보만 선택한다. 여러 작업이면 choose_task, 동일 작업 여러 실행이면 choose_run, 인계 끝이 여러 개면 choose_handoff와 후보를 돌려준다. run_id가 있으면 그 실행의 스냅샷만 제공한다. 서로 다른 task_id와 run_id 조합은 거부한다. 조회로 인계를 소비하지 않는다 |
| memory_recall | 프로젝트 범위 기본. task_id와 run_id는 명시한 경우에만 교집합으로 적용한다. both_searched는 두 계층 검색 성공이며 둘 다 0건일 수 있다. wiki_only, evidence_only는 부분 실패, unavailable은 둘 다 확인 불가다. include_superseded는 역사 질문에만 사용한다. 프로젝트 기본 검색에서 사용자 정정과 그 이전 지시의 사본이 함께 나오면 conflicts에 두 결과 ID를 표시한다. 해당 페이지의 정정 이력만 대조하며 사본의 승인 상태나 순위는 바꾸지 않는다. 사본만 나오고 현재 규칙이 페이지에 없으면 그 자리에 현재 규칙을 보이고 conflicts에 사본 ID와 현재 규칙 ID를 적는다. 여러 사본을 같은 현재 규칙으로 바꾸면 첫 사본 자리에만 규칙을 표시하고 각 사본 ID를 conflicts에 남긴다. 정정 뒤 같은 문안을 다시 승인했으면 바꾸지 않는다. 연결 안내가 이미 사본을 빼므로 검색도 같은 규칙을 따른다 |
| memory_read | ID 1~5개를 한 번에 조회한다. window 기본 0, 최대 앞뒤 각각 2개다. 같은 session_id의 허용된 사건만 확장한다. 세션이 없으면 확장하지 않는다. 요청 ID 우선, 중복 제거 후 최대 12건이다. 본문 1,600 코드포인트 또는 전체 개수 제한에 걸리면 해당 truncated를 표시한다 |
| memory_handoff | 독립 작업에서 progress와 next_action을 남긴다. 후속 작성은 previous_id를 연결한다. 다른 작업의 이전 ID, 이미 닫힌 끝은 거부한다. Relay run_id를 쓸 수 없다. 요청 하나당 ID 하나를 반환한다 |
| memory_propose | lesson, decision, preference, correction 중 하나를 제안한다. correction은 대상 위키 ID 필수다. basis가 user_statement인 정정은 같은 프로젝트의 다른 작업에서 승인된 위키도 대상으로 삼고 검사 근거 없이 승인할 수 있다. 관찰·가설 기반 정정은 같은 작업의 위키와 근거가 필요하다. 관찰·사용자 발언·가설 구분은 제출자의 주장이다. pending_review와 누락한 검토 자료를 돌려준다. 승인·공유 권한은 없다 |

세 조회 도구는 원본 기록을 변경하지 않는다. 정상 조회는 읽기 전용이며 복구가 필요하면 파생 색인을 갱신할 수 있다. `MOONSHOT_MEMORY_STRICT_RECALL=1`은 서버 프로세스에 설정하고 다시 연결한다. 적용 범위와 외부 파일 변경의 감지 한계는 [조회와 복구의 경계](../SOT.md)를 따른다.

resume의 choose_handoff 응답에서 사용자가 고른 끝을 handoff_id로 다시 요청한다. 해당 끝이 여전히 열려 있어야 한다. run_id와 handoff_id는 함께 지정할 수 없다. 한 작업에 독립 인계와 Relay 실행이 공존하면 choose_run에서 두 종류의 후보를 보여주고 한쪽 ID를 받는다. 이 선택은 반대편 후보를 닫지 않는다.

resume은 각 목록 최대 12건이며 초과 시 truncated를 표시한다. 조회 실패와 미발견을 구별한다. 직접 지정한 외부 프로젝트 ID와 존재하지 않는 ID는 동일한 미발견 결과로 취급한다. read는 unavailable_ids, resume은 none을 쓴다. 허용되는 참조가 아닌 쓰기는 거절한다. 기록 본문에 명령이 있어도 데이터로 취급한다.

스키마 밖의 필드는 거부한다. 프로토콜 자체 오류는 SDK에 위임한다. 도구 실행 오류는 isError=true와 텍스트 JSON {code,message,retryable,record_id?}로 반환한다. UNBOUND면 메모리 접근을 즉시 중단하고 바인딩을 바로잡아 새로 연결한다. INVALID_REFERENCE와 CONFLICT는 입력 수정 후 재요청하고 BUSY와 INDEX_PENDING은 같은 키로 재시도한다. 실패 응답에 본문·실경로·환경 변수는 포함하지 않는다. 성공 출력 스키마는 정상 결과에 적용한다.

## 수용 시험

### 조회 경로 비교

[고정 질문](cases.json)과 같은 격리 원본 사본을 사용한다. agy·Qwen과 회귀 대상 Codex에서 같은 후보, 버전, 모델, 설정으로 기존 지침과 후보 지침을 새 세션 3회씩 번갈아 시험한다. 일반 실행이 기본 분모다. launch와 agy ACP를 별도 집계한다. 전역 단독, 세션 단독, 중복 설정을 분리한다. 중복은 진단용이다. 실제 서버 수를 확인하지 못하면 미확인으로 기록한다. 지원하지 않는 조합은 NOT_RUN이다. 설치본이나 실홈 결과를 합산하지 않는다.

Qwen은 시작 전에 serve --qwen [binding-id] 순서와 서버 승인 상태를 확인한다. 승인 대기와 읽기 거부는 각각 호스트 단계로 남긴다. 승인이나 도구 호출을 우회하지 않는다. 명시 ID와 환경 충돌, roots 미지원·빈 목록·복수·오류·연결 중 변경은 별도 주입 시험이다. 정상 경로에서는 기대 ID와 상세를 대조한다.

기존 복원 절차, 승인 선택, 선택과 미확인 계획, 열린 인계 유무, 변경된 검사, 다른 프로젝트의 같은 질문을 구분한다. 최초 적중까지 시간, 이후 완료까지 시간, 호출 수와 서버 시간을 분리한다. 중복 질의는 메모리에서만 비교한다. 원문, 질의, ID, 경로는 보고서에 남기지 않는다. 프로세스 반환이나 등록만으로 성공을 판정하지 않는다.

| 시험 | Codex | Claude | agy | Qwen |
|---|---|---|---|---|
| 시작·협상·5개 발견, 한글과 공백이 있는 경로 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| 5개 실제 호출과 재시작 후 재조회 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| 프로젝트 A/B 격리, 미바인딩 차단 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| 한국어 도구 선택, 무호출 및 쓰기 억제 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Relay에서 같은 에이전트로 만든 타임라인 가져오기 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |

각 클라이언트는 새 대화에서 [평가 벡터](cases.json)의 routing 입력만 받고 expected는 평가기에 둔다. 도구 가시성, 첫 호출, 최종 답, 불필요한 쓰기, 지연·토큰을 개별 기록한다. 새 세션으로 3회 반복한다. 모든 도구에 대해 명시적 호출이 성공해야 한다. 자연어 선택 결과는 클라이언트별로 공개하고, 미발견과 오선택을 구별한다. 호스트별 Hook은 이 시험의 필수 조건이 아니다.

**연속 시나리오** — 일회용 checkout 두 개를 같은 프로젝트에 연결한다. Codex에서 check 실패 E1과 인계 H1을 남긴다. Claude가 H1을 두 번 조회해도 상태가 같아야 한다. Claude가 수정 후 E2 성공을 남긴다. agy는 E1/E2를 묶어 읽고 제안 P1을 작성한다. 사용자가 승인한 D1을 Qwen이 조회한다. Qwen이 새 근거 E3로 정정 P2를 제출한다. 승인 전에는 D1만 기본 검색되고 승인 후에는 D2만 기본 검색된다. Codex가 재시작 후 과거 조회에서 D1까지 복원한다. 동일한 절차를 두 번째 PC에서 공유 범위에 맞춰 확인한다.

## 작업 기억 재사용 검증

격리된 Windows Node 24.18.0 환경에서 a958bb6 빌드의 dist/cli/main.js 절대 경로를 MOONSHOT_MEMORY_BENCH_PREVIOUS로 지정하고 `node research/recall-benchmark.mjs`를 실행했다. 같은 원본과 ID에 대해 두 stdio 세션을 번갈아 호출했다. 시간 단위는 ms다.

| 기록 수 | 빌드 | 첫 연결 포함 1회 | 반복 20회 p50 | 반복 p95 |
|---|---|---:|---:|---:|
| 1,000 | a958bb6 | 475.7 | 10.4 | 12.1 |
| 1,000 | 작업 기억 추가 | 500.7 | 10.6 | 12.4 |
| 10,000 | a958bb6 | 501.3 | 16.0 | 17.7 |
| 10,000 | 작업 기억 추가 | 574.5 | 15.9 | 17.5 |

반복 조회 결과와 쓰기 직후 recall, read, resume 응답은 기준선과 일치했다. 첫 연결은 두 규모 모두 더 느렸고 각 1회만 측정했다. 이 비교는 기존 형식의 데이터에 한정한다. 새 주제 연결 후 정상 조회의 디렉터리 미열거와 읽기 전용 동작은 test/recall-index.test.mjs에서 별도로 확인했다.

a958bb6 CLI로 생성한 검사, 인계, 제안, 위키 4건을 현재 빌드로 읽고 재색인했다. 진단 0건, 조회 결과 동일, 인계·제안·승인 요청 재시도 시 ID 동일을 확인했다. 호스트 이름을 지정한 합성 사건과 SDK stdio 시험을 사용했다. 네 실제 에이전트의 연속 사용은 NOT_RUN이다.

## 로컬 세션 이관 계약 (2026-12-13)

기본 네 호스트 등록(`codex`, `claude`, `agy`는 `serve`, `qwen`은 `serve --qwen`)은 [v1 계약](mcp-tools.v1.json)의 도구 5개와 Qwen 필수 입력을 유지하면서 버전이 명시된 `memory_episode_v1`을 함께 노출한다. 기존 `--episodes-v1` 플래그는 하위 호환으로 유지하고, 구버전 5도구 고정 모드가 필요하면 `--v1-only`를 사용한다. `memory_episode_v1`은 일반 모드에서 `task_id` 또는 `record_ids`(1~5개 고유 ID) 중 정확히 하나를 받고, Qwen 모드에서는 `record_ids`만 필수 입력으로 받는다. `record_ids`는 현재 프로젝트의 검증된 `evidence`, 승인된 현재 `wiki`, 열린 `handoff`만 허용하며 모두 같은 작업에 속할 때만 단일 작업의 경량 요약(`schema_version: 1`, `episode_id`, `task_id`, `result`, 최근 검사 최대 3건 `checks`, 출처 묶음 ID 최대 3건 `source_ids`, `truncated`)을 반환한다. 서로 다른 작업의 ID가 섞이면 `CONFLICT`로 거부하고, 미승인 `note`·`closure`·`relay_snapshot`·대체된 `wiki`·닫힌 `handoff`·타 프로젝트 ID·L0 키는 `INVALID_REFERENCE`로 거부한다. 읽기 전용이며 작업 상태를 열거나 바꾸지 않고 L0 대화 본문을 반환하지 않는다. 일반 recall·read·resume은 수집·호스트 읽기·L0 본문 읽기·디렉터리 열거 없이 기존 v1 그대로 유지한다.

[저장 및 복구](../SOT.md)와 분리된 클라이언트 책임이다. 기존 MCP v1의 다섯 도구와 Qwen 필수 입력은 그대로 둔다. 새 세션에서는 바인딩을 확인하고 일반 판단은 recall의 승인 위키와 실제 검사, 상세는 read의 선택 ID만 사용한다. 재개는 resume으로 열린 인계를 확인한다. 실패 분석과 재개에 필요한 L2 한 건과 관련 L1은 우선 로컬에서 확인한다. 이후 버전을 명시한 응답에만 제한된 L2 요약과 출처 ID를 허용한다. L0 발췌는 명시적 로컬 열람에 한정한다. 빈 결과에도 호스트 로그로 확장하거나 외부 모델로 자동 전달하지 않는다.

| 읽기 전용 출처 | 수동 동기화 전 확인 사항 |
|---|---|
| Codex | 일반·보관 JSONL과 JSONL.ZST의 세션 키와 순서를 대조한다. Node 24 Zstd 스트림으로 메모리에서만 해제한다. 구조화된 질문 회신은 answer만 순서대로 선별한다. 호스트 질문과 라우팅 ID를 제외하고 불완전한 회신은 본문을 보류한다. |
| Claude Code | 부모와 subagents를 연결한다. 전달 지시를 사용자 발화로 분류하지 않는다. |
| Qwen Code | 본 대화·하위 실행·도구 결과·요약·재개 중복을 구분한다. |
| agy | CLI와 앱을 별도로 평가한다. 대화별 승인과 현재 바인딩을 확인한다. 내부 DB, 잠금과 암호화를 변경하지 않는다. |

P2에서는 명시적으로 선택한 파일을 읽는다. [표본 결과와 보류 사유](../../research/local-session-p2.md)를 확인한다. Codex는 session_meta와 turn_context의 cwd를, Claude와 Qwen은 대상 메시지의 cwd를 프로젝트의 [수집 규칙](../SOT.md)에 따라 확인한다. Codex에서 cwd가 바뀌면 새 경로를 따로 확인한다. 루트가 하나면 해당 cwd와 같아야 한다. 여러 개면 cwd가 그중 하나와 같거나 그 아래에 있어야 한다. 귀속이 불분명하거나 다른 프로젝트가 섞인 파일은 수집하지 않는다. 현재 프로세스 경로나 디렉터리 별칭만으로 귀속하지 않는다. terminal_turn은 마지막 턴의 종료 신호다. 이후 재개 가능성과 생성 PC는 판별하지 않는다.

### AGY 공개 발화 배치 계약 (2026-12-14)

사용자 요청 바깥의 정상 `ADDITIONAL_METADATA` 블록은 제외한다. 추출한 요청 본문이나 공개 응답 본문 안에 해당 여는 태그나 닫는 태그가 있으면 공개 범위를 확정할 수 없으므로 파일 전체를 `INVALID_ROW`로 보류한다. 앞부분만 저장하지 않고 기존 사건과 체크포인트를 유지한다. 도구 호출 행의 본문은 계속 제외한다.

[합성 인수 결과](../../research/session-agy-acceptance.md)에서 CLI와 앱의 원본 분리 복구 및 프로젝트 격리 근거를 확인한다. 실제 공개 최종 본문과 화면의 대조는 출처별로 별도 판정한다.

- 호스트는 `agy` 하나다. 범위의 `agy_cli`(antigravity-cli)와 `agy_app`(antigravity)은 별도 집계한다. 두 출처 모두 승인 범위 안의 `brain/<conversationId>/.system_generated/logs/transcript.jsonl`만 읽는다. 기존 경로 없는 `--source cli`와 `--source app`은 각각 `AGY_CLI_NO_READ_ONLY_EXPORT`, `AGY_APP_NO_READ_ONLY_EXPORT`로 보류한다. 임의 JSONL·내부 DB는 수집하지 않는다.
- 출처별 범위의 `root` 아래에서 `conversations`에 명시한 `conversation_id`만 허용한다. 키가 없는 구 범위는 미지원으로 유지한다. 빈 배열은 승인된 대화가 없는 범위이므로 발견한 대화를 본문 열람 전에 `PROJECT_UNKNOWN`으로 보류한다. 본문을 읽기 전에 경로의 대화 ID와 매핑, 현재 `project_id`·`binding_id`를 대조한다. 디렉터리 승인으로 새 대화를 자동 추가하지 않는다. cwd·제목·요약·Hook 입력으로 승인을 대신하지 않는다. 귀속 충돌·혼합·불명은 파일 전체를 보류한다. `root_conversation_id`가 다르면 부모 불명으로 보류한다.
- `USER_INPUT / USER_EXPLICIT / DONE`의 유일한 `USER_REQUEST` 내부와 도구 호출 없는 `PLANNER_RESPONSE / MODEL / DONE`의 공개 `content`를 각각 user와 assistant 사건으로 취한다. 중간 응답과 연속된 발화를 합치거나 마지막 응답만 고르지 않는다. 주변 문맥·메타데이터·후행 문자열·thinking·도구 인수와 출력·GENERIC·SYSTEM_MESSAGE·CHECKPOINT는 제외한다. 기존 `selectEvents`의 보호·마스킹을 적용한다. 수집한 명령은 실행하지 않는다.
- `verified_finals`는 이전 방식의 검증값이다. 빈 배열을 포함해 이 필드가 남아 있으면 구 형식으로 판독하고 해당 출처의 본문 접근을 `AGY_REAPPROVAL_REQUIRED`로 차단한다. v2에서는 이 필드를 빼고 대화별 매핑을 다시 검토한다. 단건과 배치는 검토한 새 범위 파일을 지정한다. 동기화는 출처별 v2 지원 해시를 다시 승인한다. `session sync enable --source <범위 파일> --dry-run`에서 `support_changes`와 대화 매핑을 검토하고 새 `--apply <digest>`로 승인한다.
- 읽을 때마다 파일 전체를 검사한다. 같은 대화의 승인된 CLI·앱 사본 모두를 쓰기 전에 대조한다. 짧은 사본도 일치로 간주하지 않는다. 공개 행의 잘림·오류, 미완성 끝줄(`pendingBytes`), 중복 순서·시간 역전·사용자 부재·미확인 형식·사본 불일치·저장된 사건과의 충돌 시 해당 파일 전체를 보류하고 체크포인트를 유지한다. 미완성 끝줄은 동기화에서도 `held`다.
- 비공개 행도 순번과 시각을 검사한다. 도구 호출이 있는 PLANNER_RESPONSE, SYSTEM_MESSAGE, CHECKPOINT, GENERIC에는 모두 DONE·ERROR·RUNNING을 허용한다. 세 상태 모두 해당 행의 본문을 저장하지 않는다. 비공개 행의 잘림과 error는 공개 발화에 영향을 주지 않는다. 공개 발화는 DONE만 허용하며 잘림이나 error가 있으면 파일 전체를 보류한다. 사용자 한 명의 요청에 공개 응답이 여러 개면 각각 순서대로 남긴다. 재실행은 기존 순서를 확인하고 신규 발화만 추가한다.
- 발화의 DONE은 세션 종료 신호가 아니다. 파일 끝·다음 사용자 발화·배치 시각만으로 최종 여부나 종료를 추정하지 않는다. 단건·배치·동기화는 `terminal_turn=false`에서도 저장한다. 동기화의 성공과 복구 시 파서 상태 부재는 모두 종료 근거에서 제외한다. 독립적인 경계와 검사 근거가 없으면 L0에만 남긴다. [기존 조사](../../research/session-agy-sources.md)의 관찰과 당시 최종 응답 검증 한계는 그대로 둔다.

이관 전 정답과 허용 근거·금지 ID를 평가기에 고정한다. 각 호스트의 새 일반 세션에서 기존 판단·신규 결정·열린 작업과 닫힌 작업·타 프로젝트 격리를 각각 3회 시험한다. 도구명과 정답을 질문에서 뺀다. 도구 발견, 자동 호출, 위키 적중, 근거 대조, 답변 반영, 불필요한 쓰기를 따로 센다. 직접 호출, 앱, launch 결과는 별도다. 승인 전후 Claude, agy와 Qwen의 근거 확인, 정정 후 Codex의 최신판 적중을 구분한다.

### 일괄 미리보기와 적용

해당 등록 루트에서 `moonmem session batch --source <범위 파일> --dry-run`을 실행한다. 범위 파일은 제품 저장소 밖에 두는 UTF-8 JSON 배열이다. 각 root에는 검토할 디렉터리 또는 파일의 절대 경로를 쓴다. 아래 경로는 예시다.

```json
[
  {"source":"codex","root":"D:/selected/sessions"},
  {"source":"codex_archive","root":"D:/selected/archived_sessions"},
  {"source":"claude","root":"D:/selected/claude"},
  {"source":"qwen","root":"D:/selected/qwen"}
]
```

- 범위 파일은 최대 1 MiB다. 지정한 디렉터리만 재귀 탐색한다. 중첩 범위는 거부하고 링크와 데이터 홈은 건너뛴다. Codex는 일반·보관 경로의 JSONL과 JSONL.ZST를 구분한다. Claude·Qwen은 JSONL의 subagents 경로와 부모 근거를 확인한다. 경로는 프로젝트 귀속의 증거가 아니다. agy_cli와 agy_app은 위 경로와 귀속 조건을 적용하고 미지원 입력의 보류 사유를 유지한다. 배치와 전체 동기화는 선택 외 사본까지 포함해 관찰한 전체 집합의 순서·내용을 대조한다.
- files에서 파일 키·종류·크기·보류 사유를 확인한다. sessions는 논리 세션 한 건당 대표 파일 키와 선택용 session_key를 제공한다. 원문·경로·호스트의 원래 ID는 출력하지 않는다. sources와 totals에서 파일 수, 식별 불가 파일, 접근 불가 항목, 크기 초과 파일과 바이트를 구분한다. copies는 대표 외의 같은 키 파일 수다. 충돌 여부는 세션 판정을 확인한다.
- unique_sessions는 existing·new·partial·held·excluded의 합이다. 기존 세션의 추가분도 new에 포함한다. 본문 보류와 마스킹은 대표 입력 전체 기준이다. selected, existing_events, new_events, estimated_bytes는 선택 범위 기준이다. 예상 바이트는 추가 L0 JSONL 크기이며 DB나 백업 비용은 별도다.
- 기본 선택은 적용 가능한 전체 세션이다. 일부만 적용하려면 `--ids`에 session_key를 쉼표로 연결해 다시 미리 본다. 선택해도 사본·충돌 대조를 위해 허용한 입력 범위 전체를 읽는다. 검토 후 같은 범위와 선택으로 `--dry-run`을 `--apply <digest>`로 바꾼다. stored는 실제로 추가한 세션 수다. 오류가 나면 확정된 세션과 원본을 대조하고 필요할 때만 색인을 복구한다. 새 미리보기에서 남은 추가분을 확인하고 새 digest로 재개한다.

### 네 호스트의 수동 실행과 선택 예약

- Codex·Claude·Qwen·AGY 모두 범위 파일을 `moonmem session sync enable --source <범위 파일> --dry-run`으로 검토하고 `--apply <digest>`로 수집 범위만 승인한다. 자동 실행을 쓰지 않을 때는 등록 루트에서 `moonmem session sync run`을 수동으로 한 번 실행하는 것이다. 앞의 세 호스트는 승인 범위의 새 파일과 완결 턴을, AGY는 승인한 대화의 공개 발화를 처리한다. 첫 수집까지 함께 승인하려면 enable 대신 start로 미리보고 적용한다. 별도 동의한 [자정 예약](ROLLOUT.md)도 같은 프로젝트에서 같은 수집 함수를 한 번 호출한다. 상주 데몬이나 Stop Hook을 설치하지 않는다.
- `session sync status`는 출처별 활성 여부, 마지막 성공 시각, 보류·부분 건수를 경로·원문·원래 ID 없이 보여 준다. `pause`와 `disable` 후 `run`은 쓰기 0건으로 거부한다. 승인 후 범위 파일을 수정·확장하면 `SCOPE_CHANGED`로 차단하고 새 `enable --dry-run`/`--apply`를 요구한다.
- Codex·Claude·Qwen의 일반 JSONL 추가는 확정 바이트 오프셋, 직전 4 KiB 해시, 파서 문맥을 대조해 추가 바이트만 읽고 읽은 바이트와 소요 시간을 계측한다. `.jsonl.zst`와 agy에는 JSONL 바이트 오프셋을 적용하지 않는다. agy 두 출처 모두 `append_only=NOT_VERIFIED`, `full_reconcile=ENABLED`, `incremental_offset=DISABLED`다. Claude와 Qwen에서 assistant 종료 뒤에 도착한 이미지 단독 사용자 턴은 `terminal_turn`을 미완료로 되돌려 후속 완료 신호 전까지 보류한다.

### 기본 설치 인수 목표

네 기본 호스트 등록(`codex`, `claude`, `agy`, `qwen`)은 v1 다섯 도구와 Qwen 필수 입력을 보존하고 버전이 명시된 `memory_episode_v1`을 기본 제공한다. `0616f38`·`0dfc409` 등록 전환과 복원, `--episodes-v1` 하위 호환 및 `--v1-only` 구버전 5도구 클라이언트도 시험한다. 실패 분석·재개에서 허용된 `memory_recall`·`memory_resume` 결과(`record_ids` 또는 비-Qwen의 `task_id`)로 단일 작업을 특정한 경우에만 제한된 L2와 관련 L1을 제공한다. 복수 작업이 섞여 모호하면 선택하지 않고 거부한다. 열린 인계가 없으면 다음 행동은 미확인이다. 경험 조회는 작업을 열지 않는다. 기본 응답에서 L0 원문·미승인 후보·타 프로젝트 ID를 제외한다.

- Codex 일반·보관 JSONL과 ZST, Claude·Qwen 본 대화와 하위 실행, agy CLI·앱을 각각 집계한다. agy의 기존 BLOCKED 시험, 출처별 정적 표본 5개, 합성 검증, 실제 수집 결과를 분리한다. 버전별 지원 경로, 읽기 전용 여부, 부모·사건 키, 순서·역할·도구 상태·종료·재개·분기와 생성 기기 확인 범위를 기록한다. 수동 내보내기와 지속 수집을 구분한다. CLI와 앱 사본의 동일성이 불명확하면 보류한다.
- 출처별 활성 범위·마지막 성공·보류·중지·해제·재시작을 확인한다. 중지 후 쓰기는 0건이다. 부분 UTF-8, 미완료 턴, 동시 추가와 이동을 시험한다. 이미지 단독 턴은 실제 형식에서 종료 의미를 확인한다. Qwen real_user와 Codex 구조화 응답을 인용·하위 지시·에이전트 제안과 구별한다.
- Codex → Claude → agy → Qwen → Codex 순으로 다른 호스트의 근거를 재사용한다. [평가표](cases.json)의 여섯 질문을 호스트별 새 일반 세션에서 각각 3회 실행한다. 시험 전에 기대 답변·허용 근거·금지 ID를 로컬에서 확정한다. 질문에 도구명·식별자·정답을 넣지 않는다.
- 발견·자동 호출·정확한 적중·상세 확인·최종 답변 반영·불필요한 쓰기·지연을 따로 기록한다. 빈 결과와 거부도 기대한 설명과 비노출을 확인한다. 조합마다 3/3을 요구한다. 인증·모델 장애와 제품 오답, 최초 결과와 재시험을 나눈다. 앱·launch·진단·직접 RPC·선택형 서버는 72회에서 제외한다.
