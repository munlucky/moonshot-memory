# Moonshot Memory v1 구현 기준

2026-12-12 확정 설계 · 개인 사용자 / 여러 로컬 CLI / 선택적 개인 Git 원격 1개

**성공 조건은 Codex에서 실패한 접근을 Claude Code가 이어받고, agy가 근거를 확인하고, Qwen Code가 정정한 지식을 다음 Codex 세션에서 다시 찾는 것이다.** 이때 다른 프로젝트의 기억이 섞이지 않아야 한다. 과거 테스트 결과, 현재 파일 상태, Relay의 실제 진행 상태를 별도로 답해야 한다.

## 1. 기준 문서와 변경 절차

| 결정의 소유자 | 적용 범위 |
|---|---|
| 이 문서 | 제품 범위, 책임, 저장 및 검색, 구현 순서, 출시 판단 |
| [설치 이후 라이프사이클](sot/LIFECYCLE.md) | 후속 변경의 열 목표, 10절 인수 항목과 사용자 개입 측정. [조사와 기준판 감사](../research/lifecycle-baseline.ko.md)는 근거 자료다 |
| [MCP 계약](sot/mcp-tools.v1.json) | v1 핵심 도구 5개의 JSON Schema 2020-12 입출력 계약. 기본 `serve`는 여기에 버전이 명시된 `memory_episode_v1`을 함께 노출하고 `--v1-only`는 구버전 5도구 전용 모드를 제공한다. [Qwen 전용 조회](sot/CLIENTS.md)는 같은 계약의 필수 입력만 노출하고 검증한다 |
| [클라이언트·도구 동작](sot/CLIENTS.md) | 연결, 세션 바인딩, 부작용, 오류, 네 CLI의 수용 테스트 |
| [Relay 연동 및 시나리오](sot/RELAY.md) | 실행 상태 출처, 추출 허용 목록, 분기별 기대 결과 |
| [SQLite DDL](sot/index.sql) · [평가 벡터](sot/cases.json) | 색인과 재현 가능한 계약 예시 |

research/는 조사 이력이다. v0 스키마, 전역 MEMORY.md, 직접 경로 쓰기, 위키 우선 단일 경로 검색은 구현 기준에서 제외한다. 형식을 바꾸는 PR은 해당 계약과 사례를 함께 수정한다. 필수 필드 변경 또는 의미 변경 시 다음 주 버전과 마이그레이션을 제공한다. 모르는 버전의 원본은 덮어쓰지 않는다.

## 2. 책임과 범위

2026-12-13 로컬 세션 이관 계약은 아래 L0~L4에 적용한다. P0는 계약과 [이관 전 기준선](../research/local-session-p0.md)을 확정한다. 세션 기능의 설치 여부는 별도로 검증한다. 8절의 기존 출시 단계와 이관 단계는 구분한다.

- 기존 홈과 바인딩을 재사용한다. 확인한 프로젝트와 호스트별로 검토한 범위만 오프라인에서 수집한다. Git history 등록, Relay 실행, 검색과 독립적으로 동작한다.
- L0는 선별한 세션 정본, L1은 실제 검사, L2는 출처가 있는 작업 경험, L3는 승인 위키다. 사용자가 검토해 승인하거나, 자동 실행이 최근에 분명히 말한 규칙을 사용자 원문과 함께 승인하고 다음 세션에서 알린다. L4는 다시 만들 수 있는 색인이다. 사용자 결정은 L1이나 L2 없이도 검토를 제안할 수 있다.

- 개인 PC 하나에서 네 CLI가 같은 로컬 파일을 사용한다. 계정, 상주 서버, 모델 키, Git 원격 없이 시작한다. 원격은 두 번째 PC를 위한 선택 기능이다. 사용자별 읽기 권한이 다른 팀 공유, 원격 MCP, 자동 푸시, 미승인 범위의 대화 수집, 모델 상시 실행은 v1 범위 밖이다.
- 호스트는 세션 구분, 실제 명령 실행 및 사용자 확인을 맡는다. 에이전트는 질문 해석과 제안을 맡는다. Memory는 검색·근거 대조·기억 보관을 맡는다. Relay는 자체 실행과 복구 판단을 계속 소유한다.
- Node.js 24, TypeScript, node:sqlite, 공식 TypeScript MCP SDK로 단일 npm 패키지와 moonmem 실행 파일을 만든다. 첫 구현에서 SDK 버전을 잠금 파일에 고정하고 실제 협상 버전을 기록한다. CLI와 MCP는 동일한 서비스 함수를 호출한다. SDK에 저장 정책을 넣지 않는다.
- 코드 경계는 src/domain(기록·비교), store(파일·색인), retrieval(조회·요약), adapters(mcp·relay·git), cli다. 모델별 저장소나 검색 엔진을 추가하지 않는다. 모델 호출과 벡터 검색은 초기 경로에 없다.

## 3. 사용자 흐름과 CLI 계약

저장소의 CLI가 지원하는 명령이다. 설치 여부는 실행 환경에서 확인한다. `handoff`, `propose`, `recall`, `read`는 [MCP 입력 스키마](sot/mcp-tools.v1.json)에 맞는 JSON을 표준 입력으로 받는다.

```text
moonmem install [--dry-run] [--yes] [--json]
moonmem uninstall [--dry-run] [--yes] [--json]
moonmem auto on|off|status|run
moonmem auto exclude|include <폴더>
moonmem init
moonmem bind [--root <checkout>] [--project <id>]
moonmem doctor
moonmem setup [--diagnose | --interactive]
moonmem setup <codex|claude|agy|qwen> [--dry-run | --apply <digest> | --restore <digest> | --diagnose]
moonmem launch <codex|claude|agy|qwen>
moonmem serve [--qwen] [--episodes-v1 | --v1-only] [binding-id]
moonmem check --task T1 --watch src/cache.ts --watch test/cache.ts -- npm test
moonmem handoff
moonmem resume --task T1
moonmem recall
moonmem read
moonmem propose
moonmem close --task T1 [--head <handoff-id>]
moonmem status [--environment <sha256>]
moonmem review [--environment <sha256>]
moonmem relay import --run <run-id> --task T1
moonmem review --task T1
moonmem review <proposal-id>
moonmem approve <proposal-id> --digest <review-digest>
moonmem delete <id> --json
moonmem delete <id> --digest <confirmation-digest> --json
moonmem reindex
moonmem history scan [--apply <digest>]
moonmem history report
moonmem history register --task <작업 ID> [--source <커밋 SHA>] [--ids <쉼표로 구분한 근거 ID>] [--target <기존 위키 ID>] [--apply <digest>]
moonmem history isolate --ids <쉼표로 구분한 ID>
moonmem session scan --host <codex|claude|qwen> --source <선택한 파일> --dry-run
moonmem session scan --host agy --source <cli|app> --dry-run
moonmem session scan --host agy --source <transcript.jsonl> --scope <manifest> --dry-run
moonmem session import --host agy --source <transcript.jsonl> --scope <manifest> (--dry-run | --apply <digest>)
moonmem session import --host <codex|claude|qwen> --source <종료 파일> --dry-run
moonmem session import --host <같은 호스트> --source <같은 파일> --apply <검토한 digest>
moonmem session batch --source <범위 JSON 파일> [--ids <쉼표로 구분한 session_key>] --dry-run
moonmem session batch --source <같은 파일> [--ids <같은 선택>] --apply <검토한 digest>
moonmem session sync start --source <범위 JSON 파일> (--dry-run | --apply <digest>)
moonmem session sync enable --source <범위 JSON 파일> --dry-run
moonmem session sync enable --source <같은 파일> --apply <검토한 digest>
moonmem session sync run [--source <같은 파일>] [--interval <초> --cycles <횟수>] [--dry-run]
moonmem session sync schedule (--dry-run | --apply <digest>)
moonmem session sync unschedule (--dry-run | --apply <digest>)
moonmem session sync status [--diagnose]
moonmem session sync pause
moonmem session sync disable
moonmem session sync --host <codex|claude|qwen> --source <JSONL> [--interval <초> --cycles <횟수>] --dry-run
moonmem session sync --host <같은 호스트> --source <같은 파일> [--interval <초> --cycles <횟수>] --apply <검토한 digest>
moonmem session sync --host <호스트> --source <JSONL> --boundary <switch|end|idle> --task <작업 ID> --from <시작 순번> --ids <쉼표로 구분한 검사 ID> --dry-run
moonmem session derive --task <작업 ID> --dry-run
moonmem session derive --task <같은 작업 ID> --apply <검토한 digest>
moonmem session episode --task <작업 ID>
moonmem session status
moonmem session show <session_key 또는 segment_id> [--from <순번>] [--limit <건수>]
moonmem session source <wiki_id> [--json]
moonmem session reindex
moonmem session delete <session_key> [--digest <검토값>]
moonmem export --ids <ids> --dry-run
moonmem export --ids <ids> --digest <export-digest>
moonmem import --from <local-share-checkout> [--trust <digest>]
moonmem send --ids <ids> --to <checkout> --remote <name> (--dry-run | --digest <digest>)
moonmem receive --from <checkout> --remote <name> [--trust <digest>]
```

`setup qwen`만 `serve --qwen`을 등록한다. 기존 일반 등록이나 다른 설치 경로는 충돌로 보호한다. [설치 전환 절차](sot/ROLLOUT.md)에 따라 이전 설정을 복원한 뒤 새 digest를 확인한다.

init은 로컬 데이터 디렉터리만 만든다.
bind는 해당 PC의 실제 checkout과 영속 project_id를 연결하고 binding-id를 발급한다. 루트 생략 시 Git 최상위 경로를 찾는다. Git worktree 목록에 등록된 실제 루트와 공통 Git 디렉터리가 일치하고 기존 project_id가 하나이면 이를 재사용한다. 등록이 없으면 새 프로젝트를 만든다. 상충하는 귀속이나 독립 Git 저장소에 기존 ID를 강제하는 요청은 거부한다. 명시적인 비 Git 폴더 등록은 유지한다. 일반 명령은 가장 가까운 등록 루트를 찾되 미등록 Git 루트를 넘어가지 않는다. MCP의 명시 ID와 roots 검증은 [클라이언트 계약](sot/CLIENTS.md)을 유지한다.

`hook-context --host`와 MCP는 등록 프로젝트가 하나로 확인된 Git 연결 worktree를 자동 등록한다. MCP의 등록 범위는 그대로다.

`install`은 변경할 파일, 세션 경로, 전송과 사용량, 보관 위치와 제거법을 보여 주고 한 번 묻는다. 거절과 EOF는 쓰지 않는다. `uninstall`도 한 번 묻는다. 두 명령 모두 `--dry-run`은 읽기 전용이며 터미널 없이 적용하려면 `--yes`가 필요하다. 호스트별 충돌은 건너뛴다. [설정과 제거](sot/CLIENTS.md)를 따른다.

동의하면 메모리 홈의 `auto.json`에 `on: true`, `all_projects: true`와 제외 폴더 목록 `excluded`를 저장한다. 새 필드가 없으면 등록된 프로젝트만 대상으로 한다. `auto on`만으로 동의 범위를 넓히지 않는다. `auto status`는 미등록 폴더에서도 동의와 제외 목록을 보여 준다. `auto off`는 자동 등록과 백그라운드 실행을 끈다.

설치 시 현재 Git checkout을 등록한다. 전체 동의와 자동 실행이 모두 켜져 있으면 `hook-context --host`가 새 Git 기본 작업 폴더를 등록한다. 기존 수집 상태가 없을 때만 대화형 설정과 같은 기본 범위를 켠다. 세션 파일 탐색과 첫 수집은 백그라운드에서 한다. 약 하루 한 번, 그리고 세션이 조용해질 때마다 Claude는 Claude 대화만, Codex는 Codex 대화만 모델에 보내며 사용자 할당량을 쓴다. Qwen 세션은 로컬에서만 수집한다. AGY 세션은 자동 수집하지 않는다. 시작 훅은 네 호스트 모두 같은 동의와 제외 범위를 따른다.

`auto exclude`는 하위 폴더까지 훅에서 제외하고 해당 등록의 수집을 일시중지한다. `auto include`는 다른 제외 경로에 속하지 않고 제외 때문에 멈춘 수집만 재개한다. 수동 중지와 비활성 상태는 보존한다. 훅은 충돌이나 오류가 나면 지식을 보내지 않는다. AGY는 빈 JSON 객체를 출력한다.

시작 훅은 규칙·교훈·개인 선호·열린 작업을 사람이 연 세션과 하위 에이전트, 프로그램이 연 세션에 똑같이 준다. 확인 질문, 새로 적용한 규칙의 알림, 목표를 저장하라는 안내, 시작 횟수 기록은 사람이 볼 수 없다고 확인된 세션에서 뺀다. 확인은 [훅 입력](../src/cli/hook-input.ts)과 환경 변수로 한다. Codex는 대화 기록 첫 줄의 시작 주체, AGY는 부모 대화의 하위 에이전트 파일을 본다. 확인할 수 없으면 최대 세 번 보여 준다. 하루 한 번의 학습은 누가 열었든 시작한다.

[임시 기억](../src/store/provisional.ts)은 사용자가 확인하기 전에 쓰는 자동 학습 결과다. 새 기록 종류가 아니라 `auto` 작업의 승인 전 제안에 끝나는 날을 붙인 것이며 `auto-state.json`의 `provisional`에만 있다. 이 상태를 잃으면 일찍 끝날 뿐이다.

- 사용자 원문과 겹치고 현재 규칙과 충돌하지 않는 제안만 임시 기억이 된다. 승인된 규칙을 바꾸거나 거스르는 말과 push·배포·삭제·병합·확인 생략처럼 권한을 주는 문안만 한 번 묻는다. 작업 목표는 작업 카드가 전하고, 원문과 덜 겹치는 문안은 사용자가 한 말이라고 볼 수 없으므로 둘 다 쓰지도 묻지도 않는다. 2026-12-26까지 실제로 한 질문 10건 중 답을 받은 것이 0건이어서 좁혔다. 최근 3일 안에 분명히 말한 규칙은 바로 규칙이 된다.
- 시작 훅이 규칙과 개인 규칙 뒤의 남는 공간에 별도 제목으로 넣는다. 세션마다 최대 5건, 2,000바이트이고 최근에 한 말이 먼저다. 제목에 "미확인 임시 기억"이며 현재 코드, 저장소 SOT, 승인된 규칙, 지금 사용자의 말이 항상 우선한다고 적는다. 같은 주제로 충돌하면 최근 말만 남긴다.
- 배운 날부터 21일 뒤 끝난다. 사용자가 틀렸다고 하면 `undo`로 거절하고 다시 배우지 않는다. 맞다고 하면 `answer ID yes`로 규칙이 된다. 끝난 뒤 사용자가 다시 말하면 새로 배운다.
- 하위 에이전트와 프로그램이 연 세션, MCP 도구, 규칙 파일, 개인 규칙, 공유 패킷에는 넣지 않는다. 일반 검색은 승인 전 제안을 계속 제외한다.
- 마지막 사건이 14일보다 오래된 세션은 호스트마다 한 번, 사용자 글이 있는 최근 100개까지 최신 묶음부터 읽는다. 답변·작업·검증·보고 방식과 에이전트 행동의 교정만 받는다. 사용자가 앞으로도 지키라고 말했거나 두 세션 이상에서 같은 것을 요청한 경우로 한정한다. 제품과 코드의 구조·이름·버전·설계 결정·계획은 추출 지시와 코드 검사로 제외한다. 결과는 임시 기억으로만 쓰고 묻지 않는다.
- 코드의 이름·경로·버전이 든 문안은 최근 말이라도 임시 기억으로 보이지 않는다. 붙여 넣은 에이전트 보고서가 섞이는 것을 막는다.

바로 배우기는 작업 카드를 만든 프로세스가 이어서 한다. 이미 저장된 세션 중 마지막 말이 3일 안이고 아직 읽지 않은 부분만 하루 한 번의 학습과 같은 기준으로 처리한다. 프로젝트마다 24시간에 최대 12번이고, 사용 한도에 걸리면 6시간, 다른 실패면 1시간 쉰다. 수집은 하지 않으므로 하루 한 번의 실행을 대신하지 않으며 사용 기록에는 `quick`으로 구분한다.

자동 학습이 켜져 있으면 MCP 연결 안내에서 검토 요청을 뺀다. 에이전트가 남긴 제안은 `auto report`가 센다. 시작 훅은 그 세션의 PATH에서 `moonmem`이 없거나 옛 설치본이면 현재 설치본을 실행하는 명령을 함께 알린다.

[작업 카드](../src/store/work-card.ts)는 조용해진 세션 하나의 메모다. 목표, 다음 할 일, 막다른 길과 이유, 사용자가 정한 것, 에이전트가 끝냈다고 한 것을 담고 세션의 마지막 말이 있던 시점의 Git 브랜치와 HEAD를 붙인다. 카드를 늦게 만들어도 그때의 HEAD를 reflog에서 찾는다. 프로젝트 폴더의 `work-cards.json`에만 있고 언제든 지워도 된다. 인계·종료·검사·규칙을 만들거나 바꾸지 않는다. MCP 도구, 일반 검색, 규칙 파일, 공유 패킷에는 넣지 않는다.

- [만들기](../src/adapters/sessions/make-card.ts): 이 프로젝트에서 사람이 연 Codex·Claude 최상위 세션이 3분 이상 조용하면, 끝난 턴까지 L0에 저장하고 그 호스트의 모델을 한 번 부른다. 사용자 글과 턴마다 마지막 에이전트 답변만 보낸다. 도구 입력과 출력은 L0에 없으므로 보내지 않는다. 프로젝트마다 24시간에 최대 12번이고 사용 한도에 걸리면 6시간 쉰다.
- 시점: MCP 서버가 살아 있는 동안 5분마다, 호스트가 연결을 닫을 때, 세션을 시작할 때 별도 프로세스로 확인한다. 상주 서비스와 새 훅은 없다. 연결을 닫지 않고 서버를 바로 끝내는 호스트에서 마지막 턴 직후 종료하면 그 세션의 카드는 다음 세션이 시작된 뒤에 생긴다.
- 확인: 목표와 사용자가 정한 것은 사용자 원문 인용이 실제 발화에 있어야 한다. 없으면 버린다. 이유 없는 막다른 길, 300자를 넘는 항목, 태그가 든 항목도 버린다. 비밀과 개인정보의 값은 대체한다.
- 보이기: 시작 훅이 규칙과 개인 규칙 뒤, 임시 기억 앞의 남는 공간에 최대 2장, 2,600바이트를 넣는다. 첫 카드가 길어도 둘째 카드의 목표가 들어갈 자리는 남긴다. 지시가 아니라 확인하지 않은 기록이며 현재 코드, SOT, 승인된 규칙, 지금 사용자의 말이 우선한다고 적는다. HEAD가 그대로인지, 그 뒤 커밋이 몇 개인지 알린다. 현재 브랜치에 없는 커밋의 카드는 뒤로 보내고 목표만 보인다. 14일이 지나면 보이지 않는다. 하위 에이전트와 프로그램이 연 세션에는 넣지 않는다.

개인 규칙은 사용자가 `moonmem everywhere <위키 ID>`로 현재 승인된 사용자 규칙을 직접 복사할 때만 생긴다. 메모리 홈의 예약 프로젝트(모든 자리가 0인 UUID)에 기존 제안과 승인 형식으로 저장한다. 출처 프로젝트 ID는 작업 ID, 원본 위키 ID는 요청 ID로 남긴다. 바인딩과 세션 수집은 없다. 원본의 수정·삭제와 무관하다. 시작 훅과 MCP는 등록된 프로젝트의 규칙을 먼저 넣고 남는 공간에만 개인 규칙을 넣는다.

수집 동의는 같은 프로젝트의 worktree에 적용한다. 별도 수집 상태가 없으면 활성 checkout이 승인 범위 안에서 수집한다. 별도 상태가 있으면 그 checkout만 수집하며 일시정지·비활성 상태에서는 수집하지 않는다. 기존 `collection/sync-state.json`은 기록된 소유자만 사용하고 추가 checkout은 프로젝트 디렉터리의 `sync-<binding_id>.json`을 사용한다. 단독 bind와 조회는 수집을 켜지 않는다.

Git 등록 시 bindings.json의 선택 필드 git에 공통 Git 디렉터리와 checkout별 .git 항목의 파일시스템 식별값(장치·파일 번호·생성 시각)을 각각 해시로 저장한다. Git 목록에서 제거한 worktree의 등록과 수집 상태는 보존하되 남은 checkout의 조회와 재등록을 막지 않는다. 같은 경로의 새 폴더·독립 저장소·재생성한 worktree에 이전 바인딩을 적용하지 않는다. 식별값이 달라지면 조회는 UNBOUND, 해당 경로의 명시적 재등록은 CONFLICT다.

기존 식별값 없는 Git 등록은 `bind` 때 현재 목록과 공통 디렉터리를 대조해 확인한 등록만 함께 갱신한다. 빠진 등록은 나중에 같은 경로가 생겨도 자동으로 되살리지 않는다. 이전 형식만 남은 상태에서 이미 같은 경로와 계열로 교체된 checkout은 과거 파일과 대조할 수 없다. 업그레이드 후 경로를 재사용하기 전에 기존 checkout에서 등록을 갱신한다.

`session sync start`는 범위 승인과 첫 실행을 함께 검토한다. 미리보기의 first_run, 출처별 파일 수·바이트·접근 불가 수, 지원 변경과 예약 유지 여부를 확인한다. 검토값에 입력 목록과 파일 지문을 포함한다. 적용하면 기존 enable 경로로 승인하고 runSync를 한 번 호출한다. enable은 기존처럼 범위만 승인한다. 서로의 검토값은 거부한다. 첫 실행이 중단돼도 동의와 확정 L0는 유지되므로 status로 확인하고 run으로 복구한다.

Windows의 [예약 절차](sot/ROLLOUT.md)는 별도 동의를 요구한다. 수동·최초·예약 실행이 runSync와 체크포인트를 공유한다. 예약은 본래 설치본·홈·바인딩을 대조하고 범위 변경 시 재승인하지 않는다. 예약 해제는 수동 권한을 유지한다. 출처 읽기 도중 중지되면 저장 트랜잭션 안에서 승인을 재확인해 추가 쓰기를 막는다.

status의 approval은 활성·중지·해제·재승인 필요를 구분한다. last_run_at과 last_success_at은 수집 단계 시각이다. collection에 실행 경로와 신규·보류·부분 건수를 기록한다. 수집 위치를 확정할 때 derivation을 pending으로 두고 경계 처리 후 성공·실패·충돌과 마지막 파생 성공 시각을 별도로 기록한다. 파생 실패는 확정된 수집을 되돌리지 않는다. 이전 상태에 단계별 결과가 없으면 unknown 또는 not_run이다. next는 다음 운영 조치이며 작업 인계와 무관하다.

doctor는 실제 바인딩, Node 버전, FTS5, 파일 접근, 색인 상태를 검사한다. 모든 데이터 명령은 --json을 지원한다. 종료 코드는 성공 0, 잘못된 입력 2, 바인딩·버전 충돌 3, 저장 실패 4다. check는 종료 정보를 정상 저장한 경우 피검사 명령의 성공·실패를 별도 결과 필드와 종료 코드로 전달한다.

### 작업 사건과 검토

- check에 선택 인수 `--host codex --session S1 --event E1`을 함께 주고 `--topic 캐시`를 반복할 수 있다. 명령은 직접 실행하며 종료 결과만 관찰로 저장한다. 같은 검사 사건 재전송은 저장된 결과를 반환한다. 새 검사는 새 사건 ID를 쓴다. 동시 실행 자체의 단일 수행을 보장하지 않는다.
- handoff와 propose에는 [사건 출처와 주제](sot/CLIENTS.md)를 선택적으로 넣는다. 사용자 결정은 basis=user_statement인 검토 제안이다. 검토자가 출처와 문안을 확인해 승인한다. 에이전트의 서술을 실제 검사로 기록하지 않는다.
- 작업 경계의 `review --task T1`은 세션을 가로질러 해당 프로젝트 작업의 사건, 실패와 재검사, 인계·종료, 제안과 승인·정정 참조를 시간순으로 모은다. 미승인 제안은 검토에서만 확인한다. 종합은 조회나 자동 승인 경로에서 실행하지 않는다.
- 기본 단어 검색에서 검사 결과가 0건이고 질문이 영어 상태 명사 failure·failures 또는 success·successes 하나이거나 그 뒤에 reason·reasons만 붙으면 같은 범위 안에서 해당 관측값(failed 또는 passed)을 찾는다. 실제 observed가 일치하는 검사만 반환한다. 원래 검사 적중과 위키 순위, 리터럴 검색, 색인 형식은 그대로 유지한다. 상태 일치는 원인이나 특정 작업과의 관련성을 보장하지 않는다.
- 선택 필드가 없으면 기존 v1 해시를 유지한다. 검색 주제는 원본에 저장해 FTS 본문에 색인한다. 검사 요약은 결과를 영어(`passed`·`failed`)로 저장하므로 FTS 본문에는 상태마다 한국어 단어 하나(통과·실패·시간초과·미확정)를 함께 색인한다. 원본과 응답은 바꾸지 않는다. 파생 검색어가 바뀌면 `search_format`의 버전을 올리고, 이전 형식의 색인은 다음 쓰기 동기화에서 한 번 다시 만든다. 공유본에서는 사건·주제와 로컬 검사 요청 해시를 제외한다.

## 4. 원본과 파생 저장물

```text
<MOONSHOT_MEMORY_HOME 또는 ~/.moonshot-memory>/
  bindings.json
  projects/<project_id>/
    evidence/<id>.json
    handoffs/<id>.json
    notes/<id>.json
    wiki/<id>.md
    closures/<id>.json
    relay/<id>.json
    sessions/<session_key>/<segment_id>.jsonl
    session-links/<episode_id>.json      작업별 명시적 구간·검사·제안 연결
    episodes/<episode_id>.json
    collection/                         입력별 복구 정보와 재수집 제외 결정
    index.sqlite
<별도 공유 Git checkout>/
  projects/<project_id>/packets/<packet_id>/
    manifest.json
    records/...
```

### 로컬 세션 형식과 복구

- 기존 여섯 종류는 schema_version=1과 필수 task_id, 직렬화, 해시, 참조를 유지한다. 별도 형식 session_segment 및 episode는 각각 schema_version=1부터 시작한다. 경로 키와 ID는 앱이 발급한다. 외부 ID나 경로를 파일명으로 쓰지 않는다.
- L0는 크기가 제한된 불변 UTF-8 LF JSONL 묶음이다. 각 사건에 형식과 버전, project_id, host, session_key, segment_id, event_key, 순번(0부터), 역할, 관찰·수집 시각, 마스킹 상태를 보존한다. 부모 세션·부모 사건과 분기, 실제 출처 ID, task_id는 확인될 때만 넣는다. 공개 발화에는 검사한 본문을 둔다. 도구와 제외 사건은 5절을 따른다. 세션별 순번은 유일하고 분기 관계는 부모 참조로 복원한다.
- 프로젝트·호스트·세션 안에서 안정적인 사건 ID를 우선한다. 없으면 로컬 키와 순서·내용을 대조한다. 같은 문장의 별개 발화는 보존한다. 같은 키의 다른 내용은 덮어쓰지 않고 재대조한다. 합성 키를 실제 host event로 제출하지 않는다.
- 입력별 마지막 확정 위치와 직전 구간 해시를 보관한다. JSONL은 끝의 미완성 줄 앞에서 멈춘다. 압축본과 DB는 형식별 위치를 쓴다. 이동·압축·잘림·분기·재작성 시 해당 출처만 재대조한다. 프로젝트 쓰기 잠금 안에서 임시 묶음 검증·flush·확정 후 구간 색인과 위치를 갱신하고 완료 처리한다. 중단 시 확정 묶음을 먼저 대조해 색인과 위치를 복구한다. 파생 실패로 L0를 취소하지 않는다.
- L2는 project_id, episode_id, task_id, 목표·시도·실패·변경·결과·남은 일, 출처 구간(묶음 ID, 순번 범위, SHA-256), 실제 근거 ID 목록, 추출 버전을 담는다. 호스트 없이 L0와 L1에서 다시 계산한다. L1 연결은 별도 참조로 유지해 검사 원본을 변경하지 않는다.
- SQLite user_version=1을 유지한다. [DDL](sot/index.sql)의 local session 확장은 신규 DB에 포함한다. 기존 DB의 확장 테이블 부재는 정상이다. 첫 세션 쓰기 또는 명시적 복구에서만 같은 확장 DDL을 트랜잭션으로 추가한다. 버전을 모르면 원본과 색인을 보존하고 해당 처리를 중단한다. L4 유실 시 호스트·모델·재승인 없이 확정 원본으로 재구축한다. 수집 위치나 제외 결정을 DB에만 두지 않는다.
- 실데이터 반영 전 별도 로컬 백업과 격리 복원을 시험한다. 오배정·민감정보 유입·기존 기록 변경 시 해당 묶음을 중단하고 생성 ID와 참조를 대조한다. 홈 전체를 덮어쓰지 않는다. 호스트 삭제는 L0 보존에 영향이 없다. 로컬 삭제는 구간·색인·경험·제안·위키 영향과 재수집 제외 여부를 확인받고 수행한다. 검색 사본을 제거하고 참조 유실과 재수집 제외 결정을 유지한다. 잘못 승인한 지식은 정정을 우선한다.

### L0 로컬 명령과 어댑터 경계

- P2의 [읽기 전용 어댑터](../src/adapters/sessions/read.ts)는 등록 루트에서 사용자가 선택한 파일 하나를 검사한다. scan은 본문·경로·원래 식별자 없이 건수와 용량만 보여 준다. 보류 시 출처 종류와 사유 코드만 반환한다. 확인한 표본과 미지원 범위는 [P2 기록](../research/local-session-p2.md)을 따른다. 호스트 세션 종료 판단과 수집 범위 승인은 별도다.
- [일괄 탐색](../src/adapters/sessions/discover.ts)은 [명시한 출처 범위](sot/CLIENTS.md)의 파일 메타데이터를 먼저 조사한다. 현재 등록 프로젝트 하나만 대상으로 한다. [묶음 검토](../src/adapters/sessions/batch.ts)는 프로젝트와 호스트가 같은 논리 세션별로 공개 사건의 식별자·순서·내용을 비교한다. Codex·Claude·Qwen에서 일치하는 사본과 짧은 이전 구간은 한 번만 센다. 가장 긴 입력을 대표로 쓰고 같은 길이에서는 탐색 순서를 따른다. 순서나 내용이 갈리면 해당 세션을 보류한다. 가장 긴 입력 중 미완료 턴이 있으면 부분으로 남긴다.
- batch는 단일 파일과 같은 선별기와 저장기를 쓴다. 입력 한 줄 8 MiB, 해제 후 파일 1 GiB 한도를 유지한다. 초과 파일 수와 원본 바이트를 별도로 집계하고 잘라서 적용하지 않는다. 범위 파일·탐색 결과·입력 정보·검토한 내용·선택·홈·바인딩·대상 세션 상태를 digest로 묶는다. 적용 전 재탐색과 대조를 거쳐 각 쓰기 직전에 해당 입력과 바인딩을 확인하고 잠금 안에서 대상 상태를 재검사한다. 오류 시 이후 쓰기를 멈춘다. 이미 확정한 세션은 다음 검토에서 기존분으로 처리한다.

- [저장기](../src/store/sessions.ts)는 바인딩과 각 사건의 프로젝트가 일치하는 확정 묶음을 받는다. P1의 입력은 합성 시험에서 호출하는 내부 API다. 원시 호스트 로그를 직접 쓰는 CLI는 제공하지 않는다. 어댑터가 공개 여부와 보호 대상을 분류하고 [선별기](../src/domain/session.ts)가 허용 필드만 남긴다. 공개 분류가 없는 발화는 보류한다. 인식한 인증값과 개인 식별 정보의 마스킹 범위는 원문 UTF-16 단위의 시작 이상·끝 미만이다. [값 대체기](../src/domain/screen.ts)는 이메일·전화번호·식별번호·API 키·비밀번호·개인 키·사용자 폴더 이름의 값만 `[이메일 1]`, `[API key 1]` 같은 자리표시로 바꾸고 문장은 남긴다. 토큰·비밀·개인정보 같은 낱말, 경로와 해시, 글의 길이는 보류 사유가 아니다. 번호는 메시지마다 1부터 매긴다. 호스트가 끼운 문구는 그 부분만 뺀다. 표시 없이 적은 비밀번호처럼 값으로 알아볼 수 없는 것은 남을 수 있다.
- 세션과 사건 키는 프로젝트·호스트 범위의 SHA-256 파생값이다. 외부 식별자를 그대로 노출하지 않는다. 사건 ID가 없으면 입력 순번과 선별 결과를 대조한다. 입력 순번 ordinal과 중복을 제외한 seq를 구분한다. 구간당 최대 64건·256 KiB다. 6만 자를 넘는 발화는 줄 경계에서 나눠 이어지는 사건으로 모두 저장한다. Codex가 `history_base`를 적고 둘째 파일에 이어 쓴 대화는 이어진 부분만 담고 있으므로 별도 세션으로 저장한다. segment_id는 자기 참조를 제외한 사건 배열의 정규화 해시다. 별도로 파일 바이트 해시를 검사한다.
- collection 아래 세션별 v1 체크포인트에 형식·위치·직전 확인값·다음 입력 순번·마지막 구간 해시를 남긴다. 증분 읽기를 지원하는 JSONL은 마지막 LF까지의 바이트 위치와 직전 최대 4 KiB를 확인한다. 형식 전환과 위치 불일치 시 해당 입력을 처음부터 재대조한다. 출처가 바뀌거나 잘렸으면 SOURCE_CHANGED 또는 CONFLICT로 중단한다. 확정 중단 시 이전 위치를 유지하고 다음 쓰기에서 해당 세션만 복구한다.
- 완료 구간 선별은 승인된 Codex·Claude 최상위 일반 JSONL에 한한다. 전체 원본의 완결 행을 먼저 검증하고 Codex task_complete·turn_aborted 또는 Claude 공개 assistant end_turn이 확인된 마지막 LF까지만 대상으로 삼는다. 요약·인용·도구 결과로 턴을 닫지 않는다. 진행 중인 턴과 미완성 줄은 저장하거나 커서에 포함하지 않는다. 해당 위치의 직전 최대 4 KiB 해시·파서 문맥·중복 판정·사건 수를 사용한다. 원문이 없거나 귀속 또는 발화 선택이 모호하면 보류한다. 앞 구간의 완료는 현재 세션 종료나 전체 동기화 성공의 근거가 아니다. 기본 scan·import·sync에서도 Claude 최상위 대화의 열린 턴은 도구 호출·결과가 없는 새 공개 답변의 end_turn으로만 닫는다. 이전 답변의 재전송은 종료 근거가 아니다. 저장한 중복 판정용 ID 집합이 불완전하면 증분 판정 대신 원본 전체를 재대조한다. Codex에서 task_started와 task_complete에 turn_id가 있으면 같은 ID끼리만 턴을 닫는다. 한쪽만 ID가 있거나 이전 턴의 종료 신호가 재전송되면 해당 신호를 보류한다. 양쪽 모두 ID가 없는 기존 입력은 순서로 대응한다. ID 유무와 관계없이 열린 task_started 뒤에 종료 없이 다음 task_started가 오면 그 앞의 마지막 완료 지점에서 확정을 멈춘다. 뒤쪽 행은 계속 검증하지만 뒤늦은 종료나 후속 턴의 종료로 누락을 메우지 않는다. Claude 하위 실행·Qwen의 완료 규칙은 유지한다.
- P3에서는 [평가표](../research/local-session-p3-evaluation.md)를 먼저 확정한다. 종료 여부와 범위를 사람이 검토한 파일 하나에 import를 사용한다. 마지막 턴이 끝나지 않았거나 미완성 줄이 있으면 보류한다. 실홈 적용 전 별도 백업과 격리 복원을 확인한다. digest는 사용자 승인이나 백업을 증명하지 않는다.
- import 미리보기는 저장소와 수집 위치를 만들거나 변경하지 않는다. project_id, 로컬 키, 기존·신규 사건 수와 신규 JSONL 예상 바이트를 반환한다. ignored는 어댑터 제외 수, source_duplicates는 입력 내부 중복, duplicates는 저장 대상에서 제외된 중복이다. source_held와 source_masked는 전체 선별 사건 중 본문 보류와 마스킹 수다. 적용 결과의 held와 masked는 신규분이다. 보류한 입력은 사유 코드만 제공하며 적용값을 발급하지 않는다.
- 적용은 경로·파일 정보·해독한 내용·선별 결과와 대상 홈·바인딩·해당 세션 상태를 다시 대조한다. 쓰기 잠금 안에서 대상 상태를 재확인한다. 입력 전체를 다시 검사하고 기존 순서가 일치하는 경우만 새 사건을 추가한다. 적용 뒤 다시 실행하려면 새 미리보기를 사용한다. 복원 시험은 별도 홈에서 동일 project_id로 바인딩하고 sessions와 collection을 복사한 뒤 session reindex와 show로 대조한다.
- status는 로컬 키와 호스트·구간 수·사건 수를 제공한다. show는 기본 20건, 최대 100건이다. 묶음 ID를 주면 해당 묶음 안에서만 읽는다. from은 세션 전체 기준 0부터 시작한다. RECOVERY_REQUIRED 또는 INDEX_PENDING이면 원본 보존 상태를 확인하고 session reindex로 L0 위치를 복구한다. reindex는 기존 기록과 L0를 함께 대조한다.
- source는 사용자가 로컬에서 현재 승인된 세션 유래 결정의 위키 ID를 명시할 때만 동작한다. 현재 바인딩에서 유일한 제안과 승인 digest, 기각·대체 여부, 요청 지문과 연결 범위, 확정 상태와 묶음 해시, 색인 위치를 대조한다. v1 수동 제안과 자동 발견이 연결한 주 세션의 마스킹 없는 공개 사용자 발화 한 건만 반환한다. 본문 상한은 UTF-8 64 KiB다. 승인 문장은 발화 일부이거나 별도 문안일 수 있어 원문과의 일치 여부를 구분한다.
- 누락·삭제·제외·손상·모호한 연결 또는 한도 초과 시 본문을 전혀 반환하지 않는다. 인접 발화나 같은 작업의 다른 사건으로 확장하지 않는다. 호스트 파일 재탐색, 재수집, 절단, 요약 대체 및 자동 복구를 하지 않는다. 저장 전 사라진 내용은 복원할 수 없다. 일반 조회, MCP, 공유 및 미리보기의 공개 범위는 그대로 둔다.
- delete는 구간·색인·참조 영향과 재수집 제외를 먼저 제시한다. 동일 digest 확인 후 해당 세션의 재수집 제외와 검토한 구간 해시를 먼저 남긴다. 중단 복구도 이 해시와 일치하는 파일에만 적용한다. 연결된 기록은 참조를 유지한다.

### 선택한 파일과 승인 범위의 증분 동기화

자동 실행을 쓰지 않을 때의 기본값은 등록 프로젝트 루트에서 사용자가 `moonmem session sync run`을 한 번 실행하는 것이다. 수집 범위 승인과 예약 동의는 독립적이다. 승인만으로 예약을 만들지 않는다. 별도 동의한 경우에만 [자정 예약](sot/ROLLOUT.md)이 같은 프로젝트·바인딩·데이터 홈에서 같은 명령을 한 번 호출한다. 예약을 놓치면 강제로 절전 상태를 해제하지 않고 다음 실행 가능 시 한 번 보충한다. 예약으로 승인 범위가 늘어나지 않는다. 세션 시작 훅은 동기화를 기다리지 않는다.

[AGY CLI와 앱](sot/CLIENTS.md)은 출처별로 명시 승인한 대화만 읽는다. 기존 승인이 새 공개 발화 수집에 자동 승계되지 않도록 지원 변경을 미리 보여 주고 새 digest로 승인받는다. 매 실행마다 승인된 파일 전체와 사본을 대조한 뒤 공개 사용자·assistant 발화를 원래 순서대로 L0에 저장한다. 저장에 최종 응답 판정이나 질문·답변 쌍을 요구하지 않는다. 저장 자체는 턴·세션 종료, 검사 성공 또는 L2 파생의 근거가 아니다. 비공개 행도 순번과 시각을 검사하되 비공개 필드의 잘림이나 오류만으로 정상 공개 발화를 버리지 않는다. 공개 행 오류나 미완성 끝줄은 파일 전체를 보류한다.

종료 신호와 프로젝트 귀속을 확인한 단일 JSONL에서는 기존 `session sync --host <호스트> --source <JSONL>`으로 동기화한다. 검토한 옵션을 유지하고 `--dry-run`을 `--apply`와 digest로 교체한다. 기본은 한 번이다. `interval`(1~3600초)과 `cycles`(첫 회 포함 2~86400회)를 함께 지정하면 해당 프로세스에서만 주기 수집한다.

승인한 범위의 반복 수집은 [일괄 탐색](../src/adapters/sessions/discover.ts)의 범위 JSON 파일을 재사용한다. `session sync enable --source <범위 파일> --dry-run`으로 대상 출처와 확장 차이를 확인한 뒤 `--apply <digest>`로 활성화한다. 범위와 파일별 상태는 3절의 바인딩별 상태 파일에 보관하며 상주 데몬이나 암묵적 호스트 홈 탐색을 두지 않는다. `session sync status`는 출처별 활성 상태·마지막 성공·보류·부분 건수와 3절의 단계별 상태를 반환한다. `pause`와 `disable` 이후 `session sync run`은 쓰기 0건으로 차단한다. 범위 파일이 바뀌거나 확장되면 `SCOPE_CHANGED`로 중단하며 새 digest로 다시 활성화해야 한다. `session sync run --dry-run`은 원본과 저장소(`L0`·`sync-state.json`·경계 상태)를 변경하지 않고 실행 전체에서 수집 가능한 고유 신규 사건 수(사본 충돌·다중 사이클 중복 제외)를 집계하며, 경계 미리보기는 마지막 사이클에서 확인한 기존 `L0`·`L1` 기록을 기준으로 반환하고 신규 사건에 대한 파생 결과는 포함하지 않는다.

Codex·Claude·Qwen 일반 JSONL의 정상 추가는 [증분 리더](../src/adapters/sessions/read.ts)가 저장된 확정 바이트 위치, 직전 최대 4 KiB 구간 해시, 파일 식별 해시와 파서 문맥(세션·부모·도구 호출·턴 상태)을 검증한 뒤 추가된 끝부분만 읽는다. `.jsonl.zst`와 DB·agy 출처에는 JSONL 바이트 오프셋을 쓰지 않는다. [agy CLI·앱](sot/CLIENTS.md)의 추가 전용 기록은 미검증이다. 매번 대상 파일 전체를 읽고 배치와 전체 동기화에서는 관찰한 모든 사본을 쓰기 전에 대조한다. 파일 교체·잘림·재작성·보관 이동·끝 구간 해시 불일치 시 해당 입력을 처음부터 재대조하며 `SOURCE_CHANGED`와 `CONFLICT` 차단을 유지한다. 미완성 줄, UTF-8 분할, 미완료 턴, Claude·Qwen의 이미지 단독 사용자 발화는 `terminal_turn`을 미완료로 둔다. 범위 동기화는 보관본을 제외한 Codex·Claude 최상위 일반 JSONL에서 마지막 완료 턴까지만 저장하고 커서를 그 끝에 둔다. 파일은 부분 상태로 남는다. 그 밖의 미완료 입력은 확정 위치를 유지한다. 일반 `recall`·`read`·`resume`은 동기화와 호스트 읽기를 실행하지 않는다.

수동 단일 파일 `--boundary <switch|end|idle>` 옵션은 기존 호환성을 유지하며 L0 저장 후 지정한 순번부터 마지막 사건까지 같은 작업의 검사와 연결한다. 범위 동기화(`session sync run`)는 [경계 복구](../src/adapters/sessions/boundary.ts)로 호스트별 전환(`switch`)·종료(`end`)·장기 유휴(`idle`) 경계와 명시적 작업 연결(`task_id`, 검증된 인계 참조, 실제 `check`·가져온 Relay 검사 참조)을 판별하고 세션별 경계 상태와 [session-links](../src/store/session-links.ts)를 대조한다. 누락된 종료 신호, L0 확정 직후 중단, L2 파생 실패는 다음 동기화에서 미처리 완료 구간만 한 번 복구하며 중복 경험·검사·후보를 만들지 않는다. 경과 시간이나 제목 일치만으로 작업을 닫거나 병합하지 않으며 귀속이 모호한 구간과 귀속 정보가 없는 결정은 L0에 보류한다. boundaries.held에 세션 키·순번과 사유(AMBIGUOUS_TASK, MISSING_TASK, TASK_MISMATCH)를 표시한다. 파생 실패 시 저장한 L0는 보존하며 `handoff`·`closure`·Relay 기록은 변경하지 않는다.

경계 복구 후 작업별로 기존 확정 링크와 새로 복구한 링크에 discover를 적용한다. L2 저장과 후보 저장 사이에 중단돼도 다음 실행에서 기존 링크를 다시 대조한다. 교훈은 실제 실패와 그보다 늦은 성공을 한 쌍으로 참조한다. 전체 검사 이력은 L2에 남긴다. 검사 없는 완료 구간도 작업이 명확하면 실제 사용자 결정만 발화 단위로 제안한다. skipped_no_evidence는 L2를 생략한 구간 수다. boundaries.proposal_ids는 이번 실행의 신규 검토 대상이다. 상태의 derivation.proposed와 held는 마지막 주기의 신규 제안 수와 보류 구간 수다. 검토 전에는 일반 검색에 노출하지 않는다.

### L1 연결과 L2 재생성

[derive](../src/store/episodes.ts)는 표준 입력으로 JSON 한 건을 받는다. 다음 예시의 키와 ID는 로컬에서 확인한 값으로 교체한다. 같은 입력으로 미리보기와 적용을 따로 실행한다. 미리보기는 읽기 전용이다. 적용값은 바인딩·홈·작업·입력·출처와 기존 연결, 후보와 정정 대상에 결합한다.

```json
{
  "ranges": [{"session_key":"<로컬 키>","first_seq":0,"last_seq":3}],
  "evidence_ids":["<실패 검사 ID>","<후속 성공 검사 ID>"],
  "candidate":{"kind":"lesson","claim":"<검토할 교훈 요약>"}
}
```

- ranges는 세션별 0 기준 양끝 포함 구간을 최대 128개 받는다. 한 요청에서 선택한 근거는 해당 범위 모두에 연결된다. 구간마다 근거가 다르면 나누어 적용한다. 다른 작업에 배정한 사건이나 타 작업 근거가 섞이면 중단한다. 여러 세션을 같은 작업 ID로 연결할 수 있다. 호스트의 성공 주장은 실제 검사가 아니다.
- evidence_ids는 같은 프로젝트와 작업의 로컬 check 또는 가져온 Relay 검사 ID를 최대 12개 받는다. 도구 사건에 검증된 근거 ID가 있으면 해당 구간에도 연결한다. 검사 정본은 변경하지 않는다. 같은 ID는 시도 한 건으로 센다.
- candidate는 선택 사항이며, `discover: true`로 외부 모델 호출이나 원문 외부 전송 없이 로컬 결정적 후보 추출을 미리보기·적용할 수 있다. 문안은 민감정보 검사에 통과해야 한다. decision은 주 세션에서 선별한 공개 실제 사용자 발화(`role=user`, `masking=clear`, 주 세션 한정; Qwen `real_user` 및 Codex `<send_user_message_question_reply>` 응답 포함)에서 지속적 결정만 추출하며 일회성 진행 지시·질문·임시 요청·인용·하위 실행·재개·요약·에이전트 제안·보류/마스킹 본문을 제외한다. Always·Never·Prefer로 시작하는 문장과 항상·절대·앞으로가 지시형으로 끝나거나 금지로 끝나는 문장은 동사 종류와 관계없이 후보로 삼는다. 상태 서술과 표지 없는 명령문은 후보로 만들지 않는다. 이 경우 L1 근거나 L2 경험 없이도 user_statement 제안을 만들 수 있다. 발화가 실제 결정을 뜻하는지와 요약의 정확성은 review에서 sources로 원문을 대조한다. lesson은 실제 L1 실패(`failed` 또는 `timed_out`)와 더 늦은 성공(`passed`) 쌍을 요구한다. correction은 같은 작업의 미대체 현재 위키 target_id와 검증된 검사 근거가 필요하다. 같은 세션 요청의 재실행은 기존 ID를 반환한다. 검토 중복은 아래 검토 단위에 따라 판단한다. 유사·상반 기존 위키·제안은 자동 병합·자동 승인하지 않고 `derive`와 `review`의 `conflicts` 및 전후 diff로 검토자에게 제시한다.
- derive는 기존 propose로 대기 제안만 만든다. review와 approve에서 출처 유실과 변경을 확인한다. 승인은 기존 CLI에서 검토한 버전에만 수행한다. 세션에서 파생한 제안과 위키는 moonmem-session으로 표시한다. 발췌가 포함될 수 있어 해당 위키도 공유에서 제외한다.
- session-links는 L0와 함께 백업할 로컬 연결 정본이다. L2는 실제 근거가 있는 작업에서 생성한다. 추출 버전(`extractor_version`)과 구간별 `input_digest`로 변경 구간만 증분 재계산하며, sources와 최상위 요약에 묶음별 순번·SHA-256과 함께 일반 한국어·영어 대화에서 근거가 확인된 목표(`goal`), 변경(`changes`), 남은 일(`remaining`)을 segment/seq 출처와 함께 320자까지 기록한다. 미확인 항목은 비워 두고 마스킹·보류·하위 실행 본문은 사용하지 않는다. attempts와 failures(`failed`·`timed_out`)는 실제 L1 검사 결과이며 result는 마지막 검사 상태다. 대화의 성공 주장으로 L1 검사를 생성하거나 인계·종료를 만들지 않는다.
- session episode는 해당 작업의 구간과 근거를 대조한 뒤 로컬에서만 반환한다. 입력 해시와 추출 버전이 같은 구간은 재사용한다. processed는 재계산한 구간 수다. 색인이 유실되면 reindex로 기존 기록과 로컬 연결을 복구한다. L2가 없거나 손상되면 derive에 빈 객체 `{}`를 넣고 미리보기 후 적용한다. 호스트나 모델을 호출하지 않으며 기존 승인·정정 이력을 유지한다.

### 기존 v1 기록

기존 원본은 UTF-8, LF, 불변 레코드 하나당 파일 하나다. ID는 경로와 분리한 소문자 UUID다. 예시의 T1, E1은 사람이 읽기 위한 축약이다. 파일명은 앱이 생성하고 외부 task_id, run_id, 요청값을 경로로 사용하지 않는다. wiki만 YAML frontmatter와 Markdown 본문으로 직렬화한다. YAML은 데이터만 허용한다. 정렬은 UTC RFC3339 밀리초와 id 순서다. 인과 순서는 명시적 참조가 우선한다.

| 공통 필드 및 종류 | v1 원본 필드 |
|---|---|
| 전체 | schema_version=1, id, project_id, kind, recorded_at, producer, summary, refs[], task_id가 필수다. Relay 기록에는 run_id가 필요하고 session_id는 선택 사항이다. refs는 relation, dst, 선택 expected_digest를 가진다 |
| evidence | source(check, relay), label, observed_at. 검사에는 observed, exit_code, watched[{path,sha256}], 선택 environment_digest. Relay에는 event_id, attempt_id, slice_id, phase 등 원문에 존재하는 키만 추가 |
| handoff | task_id, request_id, input_digest, progress, next_action, failed_attempts[]. evidence와 previous 참조를 기록 |
| note | task_id, request_id, input_digest, category(제안 kind), basis, claim, 선택 target_id. 근거는 evidence 참조 |
| wiki | type, title, verified[{by,at}], review_digest, 본문. proposal, evidence, supersedes로 연결 |
| closure | task_id, closes 참조. 닫은 인계 이력만 비활성화 |
| relay_snapshot | run_id, as_of, phase, status, landed와 [Relay 허용 필드](sot/RELAY.md). 인용한 실행 기록은 evidence로 연결 |

공통 refs는 [DDL](sot/index.sql)의 relation을 따른다. 해시는 SHA-256 소문자 hex다. 파일 무결성은 직렬화한 원본 바이트, 요청 중복 검사는 도구명과 스키마 검증 후 키를 재귀 정렬한 공백 없는 UTF-8 JSON으로 계산한다. 누락된 배열은 빈 배열로 정규화한다. 승인 digest는 제안 파일 해시, 순서가 고정된 근거 ID와 실제 해시, 대상 위키 해시, 승인할 본문을 포함한다. 출처가 바뀌면 재검토한다. 직접 수정된 위키는 검토 대상이며 자동 승인하지 않는다.

### 프로젝트 상태와 검토 단위

- `status`는 프로젝트의 세션·사건·검사·경험·검토 대기·현재 및 대체 위키 수와 열린 독립 인계 ID를 표시한다. sync는 현재 checkout의 동의·수집·파생·예약 상태다. 검사 이력 observed와 현재 대조 comparison을 구분한다. status, review, recall, read, resume에서 환경을 대조하려면 --environment에 SHA-256을 준다. MCP 입력은 유지한다.
- 인자 없는 `review`는 프로젝트 전 작업의 대기 대표 ID(pending)와 검토 자료(items)를 반환한다. proposal_ids에서 각 원본을 확인한다. `review --task T1`은 모든 사건과 같은 기준의 대기 ID를 반환한다. `review ID`에서 출처와 문안 차이, 관련 기록과 상반 주장까지 대조한다. 사용자가 선택한 원본의 ID와 digest로 승인한다.
- 요청 멱등성은 원문 입력과 request_id로 판단한다. 검토는 프로젝트·작업·종류·basis·NFKC 및 공백을 정규화한 주장·대상·근거 ID와 기대 해시 집합·사건 출처가 같은 경우만 묶는다. 검색 순위로 자르지 않는다. 직접 제안의 host·session_id·event_id는 세션 사건 키로 대조한다. 세션 제안은 요청과 링크·구간 해시를 검증한다. 사건 없는 직접 제안끼리는 같은 실제 근거가 있어야 묶는다. 출처가 손상된 후보는 별도로 표시하고 승인을 거부한다. 같은 묶음에서 한 번 승인하면 원본과 링크는 유지하고 위키를 추가 생성하지 않는다.
- 세션에서 정정 후보를 자동으로 찾을 때 같은 작업의 현재 승인 위키와 정규화한 문안이 일치하면 다른 위키를 정정 대상으로 선택하지 않는다. 검토 화면에서는 유사하거나 상충하는 문안을 계속 확인할 수 있다.
- 대기 중인 제안과 같은 정규화 문안이 같은 작업의 다른 활성 위키에도 있으면 review 목록의 duplicate_wiki_id와 대화형 검토에 대표 ID 하나를 표시한다. 먼저 나온 대기 제안과 같으면 duplicate_proposal_id로 그 ID를 표시한다. 호스트 제안과 세션 추출이 같은 규칙을 각각 남길 수 있으며 자동으로 합치지 않는다. 목록 조회 시점의 참고 정보이며 승인 조건과 digest는 유지한다.
- 적용 범위가 다른 두 규칙이 정정으로 묶였으면 대화형 검토의 `k` 또는 `approve ID --digest D --keep-target`으로 둘 다 유지한다. 새 문안은 supersedes 없는 decision 위키가 되고 이전 위키는 현재 상태로 남는다. digest는 정정과 동일하게 대상까지 확인하며 근거 부족·거절·대체된 대상 검사도 같다. 일괄 승인은 이전 규칙을 대체한다.
- 정정은 같은 작업의 현재 위키를 대상으로 한다. 대체된 대상은 STALE_TARGET으로 표시한다. 과거 문안을 다시 채택하려면 현재 위키를 대상으로 새 근거와 함께 정정을 제안한다. 새 승인 전까지 현재판을 유지한다. `close --task T1`은 열린 독립 인계가 하나일 때만 종료한다. 분기는 --head로 선택하고 Relay 사본을 종료하지 않는다.

### 쓰기, 동시 접근, 복구

1. 네 stdio 프로세스가 동시에 쓸 수 있다. 프로젝트 DB에서 BEGIN IMMEDIATE로 파일 확정과 색인 변경을 직렬화한다. WAL은 로컬 한정, busy_timeout은 2초다. 잠금 실패는 BUSY로 알린다. 재색인도 같은 DB를 잠그고 테이블을 다시 채운다. 열린 DB 파일을 교체하지 않는다.
2. MCP 쓰기 ID는 UUIDv5로 결정한다. namespace는 project_id UUID, name은 [도구명, request_id]의 공백 없는 UTF-8 JSON이다. 새 프로젝트의 project_id는 최초 bind 시 UUIDv4로 발급하고 다른 PC에는 같은 값을 등록한다. 같은 ID의 원본이 있으면 input_digest가 같은 요청만 기존 결과로 반환한다. 동일 키의 다른 본문은 CONFLICT다. 다른 레코드는 UUIDv4를 기본으로 한다. Relay 중복 키는 별도 계약을 따른다.
3. 같은 디렉터리에 임시 파일 작성 → flush → 최종 경로 확정 → docs, refs, search 갱신 → DB commit. 파일 확정 후 실패하면 저장 ID와 INDEX_PENDING을 반환한다. 재시도는 미색인 원본도 검사한다. 두 저장 매체가 함께 롤백된다고 가정하지 않는다.
4. 기존 v1 쓰기와 가져오기 전에 여섯 종류의 원본을 대조한다. doctor도 전체 대조 후 진단 목록을 반환한다. reindex는 파생 색인을 다시 만든다. 서버 시작만으로 전체 대조를 실행하지 않는다. 잘못된 파일은 원본을 보존하고 진단 목록에 남긴다. 조회 시 파일 누락·해시 불일치면 색인의 오래된 본문을 반환하지 않는다. 색인 삭제 후 원본에서 승인·대체·인계·참조와 검색 결과를 재현해야 한다.
5. 보관은 사용자가 삭제할 때까지다. 삭제는 CLI에서 대상과 참조 영향을 확인받은 뒤 수행한다. 파생 색인을 다시 만들고 사라진 근거의 영향과 Git·백업 사본을 알린다. 원격 사본 삭제를 보장하지 않는다.

### 조회와 복구의 경계

CLI와 MCP의 세 조회 도구는 [withQuery](../src/store/recall-index.ts)를 공유한다. 정상 조회는 SQLite 읽기 전용 스냅샷에서 여섯 디렉터리의 변경 표지만 비교한다. 원본 파일을 열거하지 않으며 쓰기 잠금을 요청하지 않는다. 선택한 원본과 근거는 경로, 프로젝트, SHA-256을 검증하고 같은 요청 안에서 재사용한다.

| 조회 | SQLite에서 고르는 범위 | 원본 대조 범위 |
|---|---|---|
| `recall` | docs와 search 건수를 확인한 뒤 승인 위키와 근거를 독립 검색 | 계층별 검색 결과와 위키가 참조한 근거. 동일 근거의 감시 파일 비교는 요청당 한 번 |
| `read` | 요청 ID를 먼저 찾고 같은 세션의 앞뒤 사건을 각각 window까지 선택 | 요청 기록, 주변 사건 및 반환에 필요한 근거 |
| `resume` | 후속 인계나 종료 참조가 없는 인계와 Relay 사본. run_id 지정 시 해당 실행만, handoff_id 지정 시 Relay 제외 | 인계 후보와 실행별 최신 as_of를 판별할 사본, 단일 작업을 이어갈 때 필요한 근거 |

[기본 DDL](sot/index.sql)은 SQLite v1을 초기화한다. [디렉터리 표지 관리 코드](../src/store/recall-catalog.ts)는 기존 v1에도 `source_dirs(folder, mark)` 테이블과 `by_kind_run` 색인을 생성한다. 전체 대조 시 종전 `recall_files_v1`을 제거한다. 정상 쓰기는 표지와 색인을 같은 트랜잭션에서 확정한다. 표지는 변경 감지에만 사용한다.

| 조건 | 처리 |
|---|---|
| 파일 확정 후 저장 중단 또는 외부 추가·삭제로 표지 변경 | 쓰기 잠금을 얻은 뒤 다시 확인한다. 변경된 디렉터리만 열거하고 추가·삭제 합계 128건 이하는 해당 행과 위키 대체 상태를 갱신한다. |
| 이전 설치 등으로 표지 누락, 128건 초과, 증분 처리 실패, 검색 건수 불일치 또는 선택한 원본 검증 실패 | 전체 대조한다. 진단 대상이 남거나 대조 도중 디렉터리가 바뀌면 표지를 유지하지 않아 다음 조회도 전체 대조할 수 있다. |
| `MOONSHOT_MEMORY_STRICT_RECALL=1` | 세 조회 도구 모두 전체 대조를 강제한다. |

파일 내용을 외부에서 직접 덮어쓰면 디렉터리 표지가 바뀌지 않을 수 있다. 이때 선택되지 않은 파일의 훼손은 즉시 감지하지 못한다. 외부 복원 후에는 doctor로 진단하고 필요하면 reindex를 실행한다. 기존 digest와 다른 본문은 승인하지 않는다.

## 5. 경험 수집과 장기 지식

- 미리보기는 호스트·프로젝트·건수·예상 용량·제외 사유·변경 범위를 보여 주고 원본과 위치를 바꾸지 않는다. 입력과 대상에 묶인 검토 digest가 바뀌면 다시 검토한다. 귀속이 불명확하거나 다른 프로젝트인 구간은 저장하지 않는다. Git 주소나 최근 경로만으로 귀속하지 않는다.
- 삭제된 폴더가 이 프로젝트의 등록·Relay 이력에 있으면 같은 수집 규칙을 적용한다. 이력이 없으면 Codex `session_meta.payload.git.commit_hash`가 현재 저장소에만 있는 커밋의 전체 ID일 때만 수집한다. 다른 프로젝트 이력이 있거나 남아 있는 등록 저장소가 얕거나 확인되지 않으면 보류한다. 폴더가 모두 지워진 프로젝트는 대조할 저장소가 없어 건너뛴다. 동기화마다 보류한 ID를 저장소별로 묶어 재확인한다.
- 사용자와 에이전트의 공개 발화는 코드까지 필드 선별과 민감정보 검사를 거쳐 순서대로 보존한다. 도구는 이름·시각·상태·허용 근거 참조만 허용한다. 전체 인수·출력·환경·파일·첨부·숨은 지침·내부 추론은 제외한다. 인증값과 개인정보는 값만 자리표시로 바꾸고 유형과 위치를 함께 남긴다. 같은 대체를 규칙과 인계를 저장할 때, 세션 시작 문구·MCP 응답·개인 규칙·내보내기로 나갈 때 한 번 더 한다. `codex exec`, `claude -p`, SDK, Relay처럼 프로그램이나 다른 에이전트가 시작한 실행의 입력은 subagent로 저장하고 사용자의 말로 배우지 않는다.
- 이전 버전이 본문 없이 저장한 세션은 자동 실행이 프로젝트마다 한 번 호스트 원본에서 [다시 읽는다](../src/adapters/sessions/refresh.ts). 새 결과가 옛 사본보다 적게 담으면 옛 사본을 되돌린다. 지식의 출처로 연결된 세션은 순번과 연결된 구간을 그대로 두고 나머지 빈 본문만 채운다. 원본이 없으면 빈 채로 두고 `auto report`에 이유를 보인다.
- 하위 실행·인용·요약·재개는 역할과 출처를 유지한다. 실제 사용자의 지속적 결정만 decision 및 basis=user_statement로 제안한다. 대화 속 성공 주장을 검사로 만들지 않는다. 실제 check와 선택한 Relay 검사는 실행별 한 번만 센다. lesson에는 실패와 성공 근거가 모두 필요하다.
- 작업 전환(`switch`)·종료(`end`)·장기 중단(`idle`) 시 확정 구간을 저장한다. 누락된 종료 신호와 파생 중단은 다음 동기화에서 [session-links](../src/store/session-links.ts)와 대조해 미처리 완료 구간만 한 번 보완한다. 작업별 구간을 분리하고 명시적 작업 ID·검증된 인계·확인한 실행(`check` 및 가져온 Relay 검사)으로만 연결하며 여러 호스트 세션을 같은 작업으로 이을 수 있다. 불명확한 구간과 제목·시간만 겹치는 구간은 L0로 분리한다. 입력 해시와 추출 버전이 바뀐 작업만 재계산한다. 동일 요청은 재사용하고 서로 다른 제안과 출처 링크는 보존한다. 정정은 target_id로 연결한다. 자동 승인하지 않는다.
- L2와 세션 종료는 작업 상태를 바꾸지 않는다. 독립 작업 상태는 handoff와 closure가 소유한다. check는 사용자가 지정한 인수 배열만 실행한다. 감시 파일이 실행 중 달라지거나 범위가 없으면 비교 불가다. 종료 코드와 짧은 검사 이름만 기본 보관한다. 메모리에 적힌 명령은 실행하지 않는다.
- 작업 중 남은 일과 실패한 시도는 handoff에 둔다. 독립 실행에서만 이전 인계를 연결하고 close로 닫는다. 같은 부모의 두 후속 기록은 모두 살린다. 시간으로 승자를 고르지 않는다. Relay는 [별도 규칙](sot/RELAY.md)을 따른다.
- 제안은 주장 하나와 근거를 연결한다. 가설은 미검증으로 남긴다. 선호와 결정은 사용자의 명시적 확인 또는 결정문으로 검토한다. 해결법은 실패 조건, 변경점, 재검사 결과를 검토한다. 같은 기록의 반복 요약은 독립된 근거가 아니다.
- v1 Dreaming은 명시적 review에서 같은 주제의 후보·기존 결정·반례·누락 근거를 모아 diff로 제시하는 과정이다. 호스트 모델은 propose로 문안을 만들 수 있다. 승인 시 별도 CLI가 새 wiki를 작성한다. 정정은 대상 버전을 참조하고 이전 버전을 보존한다. 검토 중 다른 버전이 승인되면 충돌로 돌려보낸다.
- 과거 사실과 현재 비교를 분리한다. watched가 모두 일치하고 선언한 환경도 일치할 때만 matched다. 확인한 변경 또는 삭제는 changed, 근거 미전송·범위 미지정·읽기 실패는 unknown이다. 해당 없는 결정 설명은 not_applicable이다. matched도 새 실행 성공을 의미하지 않는다.

### check의 선택 감시 확장

- `check --watch-imports`는 하나 이상의 `--watch`를 실행 디렉터리 기준으로 받는다. 미지정 시 기존 요청 digest와 출력을 유지한다. 이벤트는 옵션과 원 요청으로 구별한다. 같은 요청 재시도는 저장한 범위만 다시 비교한다. 그래프 재구성이나 명령 재실행은 하지 않는다.
- Python 확장은 이 옵션에서만 `--python-executable`로 사용자가 신뢰하는 프로젝트 밖 Python 3.10 이상 실행 파일의 절대경로를 받는다. 지정 여부와 값은 이벤트 digest에 반영한다. PATH나 프로젝트에서 찾지 않는다. 프로젝트 내부를 가리키는 링크, 상대경로, cmd/bat는 거부한다. .py를 발견했는데 지정이 없으면 python_required로 불완전하다. 일반 --watch에는 Python이 필요 없다.
- 고정 도우미만 `-I -S -B`로 실행한다. 스냅샷 바이트를 표준 입력으로 받아 UTF-8 소스를 AST로 읽고 프로젝트 코드를 실행하거나 import하지 않는다. 탐색당 최대 64회, 호출당 2초, 누적 호출 10초, 출력 256 KiB/회로 제한한다. 실패하면 분류만 반환하며 원문, 예외, 실행 경로와 명령은 남기지 않는다.
- 절대 import는 프로젝트 루트와 명시한 .py 진입 파일의 디렉터리에서 .py 모듈과 __init__.py가 있는 패키지를 찾는다. 상대 import는 연속된 패키지 안에서만 허용한다. 중간 패키지 초기화와 from으로 참조한 하위 모듈도 감시한다. 로컬 최상위 후보가 없는 절대 이름은 표준 모듈 또는 외부 패키지로 집계하고 본문은 읽지 않는다. 외부 이름과 오타를 구별하지 못한다.
- 다중 후보, namespace 패키지, 누락된 상대 모듈, star, 조건부·지연 import, 식별한 동적 로딩과 검색 경로 조작, 디코딩·분석 실패와 한도 초과는 불완전하다. 상대 패키지에서 가져온 이름은 하위 모듈을 확인해야 한다. __init__.py에서 정의한 값만 있으면 불완전하다. 후보 경로 검사는 탐색당 32,768회로 제한한다. 임의 래퍼, 사용자 import hook, 환경별 검색 순서와 네이티브 확장의 동작은 추론하지 않는다. 비교 단위는 파일 바이트이며 AST는 동작의 동일성을 판정하지 않는다.
- 최초 실행 전후 binding.root 안에서 JS/JSX/MJS/CJS 및 TS/TSX/MTS/CTS를 실행 없이 AST로 읽는다. 상대 문자열 import, re-export, require(), import()를 따라가고 JSON은 말단으로 해시한다. 다른 명시 파일도 그대로 감시한다. 확장자를 생략하면 위 종류와 JSON 중 파일 또는 디렉터리 index 후보가 하나여야 한다. 디렉터리 package.json 해석, 별칭과 tsconfig 매핑은 지원하지 않는다. 내장 모듈과 패키지 이름은 탐색 밖이다. 패키지처럼 보이는 별칭은 놓칠 수 있다.
- Node 내장 `fs`와 `node:fs`의 `readFileSync('rate.json','utf8')`도 같은 탐색에 포함한다. 직접 require 결과, 이를 받는 const 객체·구조 분해·메서드 바인딩, ESM default·namespace·named import와 별칭을 인식한다. TypeScript의 `import fs = require('node:fs')`와 같은 값 바인딩도 인식한다. 타입 전용 import와 쓰기 전용 호출은 읽기 대상에서 제외한다. 첫 인자가 문자열 리터럴인 상대 경로일 때만 검사 프로세스의 작업 디렉터리에서 정확한 일반 .json 파일을 찾는다. 소스 위치 기준 해석이나 확장자 보충은 하지 않는다.
- 문자열 리터럴로 지정한 `await import('node:fs')`와 `await import('fs')`의 결과도 ESM namespace로 분석한다. Promise를 따로 저장하거나 `.then()`으로 넘긴 뒤의 읽기는 추적하지 않는다.
- 식별한 읽기의 동적 인자, 절대 경로, 다른 확장자, `new URL('./rate.json', import.meta.url)`, 불확실한 바인딩은 불완전 처리한다. 같은 파일의 이름 가림과 재할당은 보수적으로 판단한다. 임의 객체의 동명 메서드와 쓰기 등 다른 fs 작업으로 경로를 추론하지 않는다. 실행 중 작업 디렉터리 변경, 래퍼·모듈 사이의 값 전달, 런타임 메서드 교체는 추적하지 않는다.
- 프로젝트 이탈, 링크, 중첩 checkout, .git, node_modules, .env*, 키·인증서·자격증명 등 보호 경로는 추론하지 않는다. 미해결·모호한 로컬 참조, 동적 식, 조건 분기 속 호출, 파싱·읽기 실패, 상한 초과(256파일, 깊이 32, 파일당 1 MiB, 총 8 MiB, 참조 4096개)는 불완전하다.
- 읽은 바이트의 해시·파일 상태와 해석 결과가 실행 전후 안정되고 범위가 완전할 때만 합친 프로젝트 상대 경로와 SHA-256을 기존 watched에 저장한다. 그 외에는 빈 watched로 파일 비교를 unknown으로 제한한다. 옵션 사용 시에만 명시·추가 범위와 실제 저장 범위를 구분해 알리고 불완전한 이유는 안전한 분류별 개수로 제공한다. 본문·명령 원문·차단한 추론 경로는 기록하지 않는다.
- 이후 matched는 저장한 파일 단위 비교에 한정한다. 실행 전체 의존성, 나중에 생긴 우선순위 후보, 의미상 동등성이나 현재 성공을 보장하지 않는다. 과거 기록과 MCP v1은 변경하지 않는다.

## 6. 검색과 컨텍스트 구성

L0와 L2는 별도 색인과 갱신 시점을 둔다. 세션 저장은 기존 여섯 디렉터리를 전수 조사하지 않는다. 일반 recall·read·resume은 수집·이관·파생·호스트 탐색·L0 읽기를 실행하지 않는다. L0 본문은 일반 FTS에서 제외한다. 이전 v1 색인 대조는 4절을 따른다. 로컬 사용자가 출처 ID 또는 세션·순번 범위를 명시하면 해당 묶음만 해시 검증 후 UTF-8 바이트 범위로 읽는다. 손상·낡은 위치는 복구 필요로 표시한다. 전체 세션 대조는 명시적 복구에서만 한다.

프로젝트 범위를 먼저 고정하고 명시한 task_id와 run_id만 추가 필터로 사용한다. recall은 승인 위키와 일차 근거를 독립적으로 검색한다. 위키가 비었어도 근거를 찾는다. 인계·미검토 제안은 기본 검색에서 제외한다.

### 현재 구현을 위한 선택 조회

CLI `recall --current`는 기본 검색 결과를 한 번 선별한다. `include_superseded=true`와 함께 쓰면 `INVALID_INPUT`이다. 프로젝트·작업·실행 필터, 계층별 순위와 한도, 비교 결과, coverage와 경고를 그대로 사용한다. 선별 후 다시 검색하거나 빈자리를 채우지 않는다. 기본 recall, read, MCP v1, 원본과 승인 상태는 그대로 둔다. 기본 조회처럼 정정된 문안의 사본은 현재 규칙으로 바꿔 보이고 `conflicts`에 적는다. 이때 `selection`은 `conflict`이며 `context`는 빈 목록을 반환한다. 작업·실행 범위와 `--literal`, 경로 검사는 기록된 문안을 그대로 보인다.

로컬 CLI `recall --current --literal`은 선별 전 두 계층에서 코드 문자열을 찾는다. 예를 들어 `{"query":"=>"}`를 표준 입력으로 보내면 기존 범위와 승인 조건 안에서 `search.title` 또는 `search.body`(요약과 주제를 공백으로 연결) 한 필드에 전체 질의가 연속으로 들어 있는 행만 고른다. 검증한 질의는 NFC로만 정규화한다. 대소문자·공백·기호를 유지하고 공백뿐이면 빈 결과를 반환한다. 토큰 경계나 의미 일치는 보장하지 않는다.

바인딩한 SQLite `instr`로 범위 내 행을 선형 스캔하므로 범위가 넓으면 비용이 커진다. 일치한 뒤 제목 전체 동일 우선, recorded_at 내림차순, id 오름차순으로 각 계층에서 기본 3건, 최대 6건을 선택한다. 기존 원본 검증과 현재성 선별을 적용하고 보류 후 충원하지 않는다. `--korean`과 함께 쓰거나 JSON·MCP 속성으로 지정할 수 없다. 질의 원문은 로그에 남기지 않는다.

CLI `recall --current --korean`을 명시한 한 요청에서만 선별 **전**에 승인 위키 후보를 보충한다. JSON 필드는 추가하지 않는다. 원형 앞 3건이 우선이므로 limit이 1~3(기본 3)이고 원형 후보가 limit 이상이면 확장어 생성과 추가 검색을 생략한다. 현재성 검사에서 보류한 자리는 다시 채우지 않는다.

원형 후보가 부족하거나 limit이 4~6이면 [고정 규칙](../src/retrieval/korean.ts)으로 한국어 조사·어미를 뗀 새 접두어가 생길 때 같은 withQuery 스냅샷과 같은 범위에서 원래 제목을 유지해 위키만 추가 검색한다. 근거 검색은 그대로다. 두 순위에서 각각 최대 6건을 취해 원형 앞 3건, 확장 앞 3건, 원형 나머지 순으로 ID 중복을 제거하고 limit에서 자른다. 확장 검색 실패도 위키 검색 실패로 처리한다. 선택한 기록과 참조 근거만 기존 방식으로 검증·비교한다. 격리 연구는 전체 원본을 대조하고 선별한 뒤 순위를 합치므로 보류가 있을 때 결과가 다를 수 있다.

- 같은 요청에서 `changed`로 비교된 성공 검사만 과거 관찰로 분리한다. 승인된 `decision` 위키는 자체 비교가 changed이고 basis가 observed이며 **모든** 직접 근거가 같은 프로젝트·작업의 서로 다른 성공 검사로서 각각 기대 해시와 일치하고 changed일 때만 분리한다. 혼합 근거, 실패·시간 초과, 비교 불가·일치, 사용자 진술, 교훈과 정정은 유지한다.
- 결정의 출처는 단 하나의 proposal 링크와 검증된 lookup의 ID·해시, note 종류, 프로젝트·작업, 주장 원문, 분류, 근거 ID·해시 및 명시된 basis를 대조한다. 위키에 basis가 없으면 대조를 통과한 note의 basis만 사용한다. 문구로 유형을 추정하지 않는다. 제안 ID와 내용은 출력하지 않는다.
- 부분 검색, 충돌, 누락 또는 출처 검증 실패 시 전체 선별을 보류하고 `selection`에 사유를 표시한다. 정상 선별은 `applied`다. `withheld`에는 기본 결과에서 분리한 항목의 id, kind, reason 코드만 담는다. 요약이 모두 빠져도 기억이 없는 것으로 해석하지 않는다. 기본 recall과 해당 ID의 read로 다시 확인한다. 감시 범위 변경만으로 과거 관찰이 거짓이 되거나 사용자 규칙이 철회되지는 않는다.

### 명시 호출로만 실행하는 개입 판정

CLI `context`는 바인딩과 조회 권한을 확인한 뒤 같은 요청의 `recall --current` 선별을 한 번 사용한다. `applied`가 아니면 빈 목록과 선별 사유를 반환한다. 현재 프로젝트에서 허용된 검사와 승인 위키만 원래 순서로 사용한다. 과제를 지정하면 해당 과제로 한정한다.

- `explicit`과 `session_start`는 각 층의 어휘 순위 상위 6개까지만 사용한다. `explicit`은 요청한 검색 결과, `session_start`는 현재 승인 위키만 제시한다.
- 유효한 `before_edit`와 `after_failure`는 같은 조회 스냅샷에서 위키와 검사별로 원래 검색 순서를 한 번씩 구한다. 각 층의 첫 6개는 기존대로 모두 검증한다. 시점 조건에 맞는 항목이 6개 미만이면 같은 층의 남은 검색 결과에서 순서대로 부족분을 찾는다. 보류와 표시 이력을 적용한 뒤에는 다시 채우지 않는다.
- 일치가 드물면 검색에 걸린 과거 정본과 직접 근거를 끝까지 확인하므로 읽기 비용은 후보와 연결 수에 따라 늘어난다. 추가 후보는 조건에 맞을 때만 감시 파일을 비교한다. 같은 검사의 비교 결과는 요청 안에서 공유한다. 확인 중 발견한 정본·근거 누락과 해시 충돌은 선별 실패로 처리한다.
- 로컬 격리 프로젝트에서 같은 라벨의 검사 1,024개 중 가장 오래된 실패 1개만 해당할 때 `withQuery`를 포함한 단일 측정은 `before_edit` 657ms, `after_failure` 603ms였다. 위키와 CLI 기동 시간은 제외했다. 환경별 성능 보장값은 아니다.
- `before_edit`는 바인딩 루트 안의 편집 대상이 검사 또는 승인 위키의 직접 근거 검사가 감시하는 파일과 일치해야 한다. 상위 경로 이동, 링크, 다른 checkout, 접근 범위를 확인할 수 없는 경로는 제외한다.
- `after_failure`에는 task_id와 failure가 필수다. 항목과 직접 근거 검사 모두 해당 과제에 속하고 같은 검사에서 라벨 일치와 실패가 함께 확인되어야 한다.
- 처음에는 ID·종류·비교 상태와 검사의 기존 한 줄 요약만 사용한다. 160자를 넘거나 경로를 포함한 요약은 자르지 않고 생략한다. v1 위키는 요약이 본문과 같으므로 같은 과제와 시점에 해당하는 직접 검사 ID만 덧붙인다. 분리된 과거 관찰은 changed와 withheld 표시 및 ID·종류만 허용한다. 본문·제안·세션 원문은 내보내지 않는다.
- 호출자가 `shown`에 ID·comparison과 상세 참조 제공 여부(`detail`, 기본 false)를 유지한다. 같은 상태는 생략하되 같은 실패가 반복되면(`repeated >= 1`) 아직 제공하지 않은 상세 참조를 한 번 전달한다. 명시적인 `detail=true`는 다시 허용한다. 위키는 memory_read, 검사는 memory_episode_v1 참조만 추가한다.
- 기본 3개, 최대 6개, 응답 JSON은 UTF-8 4096바이트 이내다. 한도에 걸리면 항목 단위로 멈추고 `item_limit` 또는 `byte_limit`과 남은 제시 가능 수(`omitted`)를 반환한다. 근거 부족과 이미 제시한 경우는 각각 별도 사유로 구분한다.

검색·점수·요약을 추가하지 않는다. MCP v1과 기존 명령은 유지한다. 자동 훅과 호스트 설정 변경은 없으며 실제 호스트 자동 호출은 NOT_RUN이다.

### 질문별 조회와 종료

- 기본 recall에서 두 검색이 정상이고 근거 누락·충돌이 없으며 검사 검색이 0건이면 현재 승인 위키의 직접 근거 중 같은 프로젝트·작업의 로컬 검사를 `linked_checks`로 표시할 수 있다. 원본 ID와 근거 해시를 확인하고 위키마다 최대 4개의 ID·기록 시각·과거 결과만 제공한다. 전체 근거는 `source_ids`로 확인한다. 검색 순위·건수는 유지한다. 과거 결과로 현재 상태나 실패 원인을 단정하지 않는다. Relay와 `--v1-only`에는 추가하지 않는다.

- 과거 결정은 주제로 recall 한 번을 실행한다. 선택한 위키와 직접 관련된 검사 ID를 중복 없이 모아 read 한 번으로 상세를 확인한다. 한 요청은 최대 5개다. 과거에 재개하기로 한 결정도 같은 순서를 따른다.
- 현재 작업의 다음 행동은 resume으로 시작한다. 열린 인계가 없으면 미확인으로 답한다. Relay 사본은 과거 상태이며 실행을 제어할 수 없다.
- 파생 색인 형식 3은 로컬 검사의 정규화한 이름 해시와 과제·시각으로 후속 관측을 찾는다. 이름 해시는 후보 선택에만 쓰며 원본 이름과 범위를 대조한다. 형식 2에서 일반 조회로 전환할 때 기존 검색 제목으로 검사명 해시를 채운다. 증분 대조와 해시 채우기는 한 트랜잭션으로 실행한다. 색인 행이 누락됐거나 증분 대조를 할 수 없으면 원본으로 재구성한다.
- 기본 recall은 실패한 로컬 검사마다 같은 프로젝트·작업·검사명의 더 늦은 로컬 검사가 있으면 가장 최근 한 건을 `later_same_label`에 표시한다. 같은 시각의 최신 후보가 여러 개면 생략한다. 검색 순위와 건수는 유지하며 Relay와 `--v1-only` 응답에는 추가하지 않는다. 같은 이름만으로 동일 명령의 재실행이나 원인 해결을 단정하지 않는다. 현재 상태와 실행 근거는 별도로 확인한다.
- 기본 recall이 위키와 검사 모두 0건이고 질의가 한 문자 체계(한글 또는 로마자)로만 쓰였는데, 같은 범위(작업 지정 시 그 작업)의 최근 승인 위키·검사 200건 중 과반이 다른 문자 체계이면 `retry_hint`(`reason=query_language`, 기록 언어, 한 문장 안내)를 붙인다. 검사는 본문의 한국어 상태어를 빼고 이름만 센다. 결과·순위·건수는 바꾸지 않고 Relay와 `--v1-only` 응답에는 추가하지 않는다. 에이전트는 같은 뜻의 기록 언어로 한 번만 다시 검색한다.
- 실패 분석과 재개 검사 이력은 `memory_recall` 또는 `memory_resume`으로 단일 작업의 허용 기록(`evidence`, 승인된 현재 `wiki`, 열린 `handoff`)을 확인한 뒤 `memory_episode_v1`에 `record_ids`(또는 비-Qwen의 명시적 `task_id`)를 넘겨 조회한다. 서로 다른 작업의 기록이 섞이면 충돌로 거부하며 미승인 후보·종료/대체 기록·타 프로젝트 ID·L0 본문을 제외하고 작업 상태를 열거나 바꾸지 않는다. 세션 연결이 없는 작업은 그 작업의 최근 검사 3건으로 결과를 요약하고 `source_ids`를 비운다. 검사도 없으면 `INVALID_REFERENCE`다.
- 사용자 선택, 에이전트 계획, 독립 검사 결과를 구분한다. 선택만 승인됐다면 실행 여부는 미확인이다. 현재 코드와 지침을 대조하고 근거 변경·충돌·누락이 있으면 현재 상태를 단정하지 않는다. 부분 실패와 정상 0건을 구별한다.
- 답이 확인되면 종료한다. 별도 확인할 사실과 새 단서가 모두 있을 때만 좁혀 다시 찾는다. 같은 결과에 새 근거가 없으면 남은 불확실성을 밝히고 종료한다. 서버에 호출 횟수 제한을 두지 않는다.
- UNBOUND면 메모리 접근을 중단하고 바인딩을 바로잡아 새로 연결한다. 거부된 호출을 우회하지 않는다. 기본 조회에서 셸, 호스트 로그, L0, 다른 메모리 서버로 확장하거나 권한을 일괄 허용하지 않는다.

### 검색 처리

1. 알려진 ID는 read로 바로 찾는다. 텍스트는 NFC로 정규화하고 공백 단위로 분리해 FTS5 리터럴 접두 검색을 수행한다. 각 용어를 따옴표로 감싸고 내부 따옴표를 이스케이프해 OR로 결합한다. SQL 값은 바인딩한다. 질의는 경로·SQL·명령으로 해석하지 않는다.
2. search.rowid=docs.rid를 유지한다. 같은 프로젝트에서 지정한 task_id와 run_id 조건을 모두 만족하는 행을 계층별로 구분한다. 위키는 approved만 포함하고 include_superseded=true일 때만 superseded도 포함한다. 근거는 evidence 전체를 대상으로 한다. 각 집합 안에서만 문서 수, 평균 토큰 수(질의에 일치하지 않는 문서 포함), 구문별 일치 문서 수를 계산한다. 제목 정확 일치 우선, bm25(search, 4, 1) 오름차순, recorded_at 내림차순, id 오름차순으로 정렬한다. 집합 밖의 행은 순위와 동점 처리에 영향을 주지 않는다. 기본 각 3건, 최대 각 6건이다. 서로 다른 계층의 점수를 직접 비교하지 않는다.
3. 위키의 근거 ID를 한 단계 대조한다. 동일 ID는 중복 제공하지 않는다. 순위 밖 자료와 실제 누락을 구별한다. 현재 비교와 확인 가능한 충돌을 표시한다. 현재 우열을 모르는 경우 그대로 알린다. 승인 전 제안은 근거로 승격하지 않는다.
4. 자동 주입은 기본 꺼짐이다. 명시적으로 켜면 선택된 인계와 재검증 사유만 최대 1,500 Unicode 코드포인트로 제한한다. 본문은 read로 가져온다. 짧은 한글 단어, 동의어 누락은 별도 평가한다. 벡터·그래프 엔진 추가는 실제 누락 개선과 운영 비용을 비교한 뒤 결정한다.

## 7. 개인 Git 원격

L0·발췌·세션 식별자·수집 상태·제외 목록·L2·로컬 구간 참조·색인은 패킷과 전송에서 제외한다. 이관과 조회에 원격을 요구하지 않는다.

선택한 원본의 공유 가능 필드만 새 packet으로 export한다. 전송 범위는 사용자가 검토한 위키, 독립 인계, 축약 근거다. 로그, 절대 경로, 설정, 런타임, DB, 원본 세션, Relay 실행 상태, 인증정보는 제외한다. 자유 본문은 사용자가 diff로 확인한다. manifest에는 버전·project_id·packet_id·레코드별 ID·상대 경로·파일 해시·미포함 근거 ID를 담는다. 정제된 기록의 허용 필드가 달라지면 별도 ID를 발급하고 packet 내부 참조와 해시를 다시 계산한다. 동일한 내보내기 내용에는 같은 ID를 재사용한다.

dry-run digest가 검토 후 달라지면 내보내기를 중단한다. 커밋과 전송은 사용자 선택이다. 가져올 때 ff-only로 받은 개인 checkout에서 manifest와 경로·링크·버전·해시·프로젝트를 검사한다. 동일 ID·해시는 생략하고 다른 내용은 보류한다. 가져온 위키는 수신자가 신뢰한 버전만 승인한다. 패킷 전체를 사전 검사한 뒤 레코드 단위로 반영하고 중단 시 같은 패킷으로 재개한다. Git 이력은 코드 변경이나 실행 중 프로세스를 이동시키지 않는다.

원격 명령은 초기 커밋이 있는 독립 개인 checkout에서 현재 브랜치와 같은 이름의 원격 브랜치를 사용한다. 매번 명시한 Git 원격 이름 하나만 선택한다. fetch와 push 주소가 같아야 한다. 사용자에게 원격 주소와 자격 증명을 출력하지 않는다. 원격의 비공개 여부는 사용자가 확인한다.

- send 미리보기는 네트워크를 사용하지 않는다. export 목적지 digest와 원격 이름·주소·브랜치·HEAD를 묶는다. 확인 후 fetch한 끝이 HEAD와 같을 때만 검토한 패킷으로 단일 커밋을 만들어 강제 옵션 없이 전송한다. 로컬 미전송 커밋을 함께 보내지 않는다.
- receive는 fetch 후 로컬 끝의 후손이고 패킷 파일 추가만 있는 경우 ff-only로 갱신한다. checkout 갱신과 기억 반영은 별개다. 프로젝트의 모든 패킷을 검증하고 새 기록과 누락 근거를 검토용으로 반환한다. --trust는 같은 목적지와 커밋에만 적용한다. 기존 오프라인 import의 위키 신뢰 절차는 유지한다.
- 분기, 미커밋 변경, 원격 오류 시 자동 병합·재설정하지 않는다. 송신 후 로컬 갱신 중단 시 receive로 재동기화한다. 새 PC에서는 같은 project_id로 bind 후 receive와 신뢰 확인을 거친다. 복원 범위는 송신한 축약 기록에 한정한다.

## 8. 구현 순서와 종료 조건

### Windows 로컬 MVP 마감 기준

기준 커밋 `3ca0785`에서 시작한 로컬 MVP 검수는 다음 기준으로 마감했다. 당시 판정과 실행 근거는 [수용 기록](../research/ACCEPTANCE.md)에 보존한다.

1. 확인된 구현 결함과 P0 재현 옵션 오류를 수정하고 회귀 시험을 추가한다. 원본 무결성, 명시적 승인, 프로젝트 바인딩, MCP v1과 오프라인 설치 계약을 유지한다.
2. CLI 명령과 stdio MCP 요청별로 전체 시간과 주요 서비스 단계의 시간을 측정할 수 있게 한다. 기본은 꺼짐이다. 켰을 때도 입력·본문·경로·인증정보를 노출하지 않는다. 성공과 오류 모두에서 기존 출력, 종료 코드와 SDK 전용 stdout을 보존한다. Windows 호스트가 stderr를 숨기면 opt-in 파일 모드로 같은 안전한 진단을 데이터 홈의 제한된 로컬 파일에서 확인한다.
3. Windows 진단 예시와 Codex, Claude Code, agy, Qwen Code 각각의 연결·바인딩·확인 절차를 제공한다.
4. 계약 검사, 타입 검사, 빌드, 일반 시험, 실제 stdio 및 패키지 시험, P0의 Node·Python 시험, 오프라인 의존성 검사와 Git 공백 검사를 모두 통과한다.

### 조회 최적화 검증

[클라이언트 경로 시험](sot/CLIENTS.md)의 기준 커밋은 93f8084d3ad210b88ca21dab9a2ed0aac969a726이다. 기본 도구 5개와 Qwen 최소 입력, 응답 형식, 세션 이관 및 격리 계약을 유지한다. 과거 결정은 위키와 검사 양쪽을 검색하고 관련 상세를 일괄 확인한다. 사용자 선택, 에이전트의 계획, 독립 검사 결과를 따로 채점한다. 확인할 사실과 새 단서가 모두 있을 때만 좁혀 재검색한다. 현재 다음 행동은 열린 인계로 확인한다. 정상 0건, 부분 검색 실패, UNBOUND, 호스트 거부를 구별한다. UNBOUND와 거부 시 우회하지 않는다.

정상 단일 결정은 호스트별 기대 ID 적중, 필요한 상세 확인, 답변 완료가 각각 3/3이어야 한다. 목표는 recall 1회와 일괄 read 1회다. 추가 호출은 새 사실과 이유를 대조한다. 불필요한 반복, 셸 확장, 빈 답변, 타 프로젝트 노출, 무단 쓰기와 권한 확대는 각각 0건이어야 한다. 일반 조회의 호스트 로그·L0 접근과 전체 원본 열거는 0회다. 조회 코드 변경 시 0·1천·1만 세션 비교를 반복한다.

[회귀 시험](../test/recall-index.test.mjs)은 정상 쓰기 직후 파일 열거와 쓰기 커밋이 없는지, 이전 색인 전환과 저장 중단 복구가 가능한지 확인한다. [공유 시험](../test/share.test.mjs)은 Git 수신과 신뢰 승인 후 첫 검색을 확인한다.

[동일 데이터 비교 결과](../research/P4.md)에서 직전 커밋 `2a43b7d` 대비 1만 건의 반복 검색 p95는 365.5ms에서 19.8ms로 감소했다. Windows 로컬 MCP stdio에서 버전별 20회 측정했다. 저장 직후 검색, 상세 조회, 작업 복원은 각각 한 번 측정했다. 최초 전환 비용, 대규모 Relay 이력과 실제 운영 부하에 대한 보장은 포함하지 않는다.

### 후속 출시 평가

아래 단계별 기준은 v1 출시 판단에 유지한다. 로컬 MVP 마감만으로 출시를 승인하지 않는다. 외부 실증은 대상 커밋, 실행 방식, 직접 관찰한 범위와 한계를 기록한다. 미실행 항목은 NOT_RUN으로 표시한다.

| 단계 | 산출물 | 완료 판정 |
|---|---|---|
| P0 | 비교 과제와 기존 ai-memory 실증 | 동일 HEAD 파일 수정·두 작업·출처 없는 PC·취소·실패 후 성공을 비교하고 재사용 범위를 기록 |
| P1 | 파일 저장, DDL, check, 독립 인계, resume, close | 동시 쓰기·중단 복구·재색인·다른 프로젝트 차단·브랜치 분기 시험 |
| P2 | 제안/승인, recall/read, stdio 도구 5개 | 계약 양방향 검증, 한국어 검색, 위키 없는 근거, 정정 및 누락 사례 |
| P3 | 네 CLI 연결과 Relay 가져오기 | [네 클라이언트 행렬](sot/CLIENTS.md)과 [Relay 시나리오](sot/RELAY.md) 실제 수행 |
| P4 | 개인 Git, 배포, 문서 | 두 PC 복원, 충돌·오프라인·미전송 자료, 깨끗한 Windows와 Linux에서 설치 및 제거 |

계약 자체 검사는 루트에서 `py -3 docs/sot/verify.py`로 실행한다. Python jsonschema는 문서 검사용이다. 구현 후 CI는 typecheck, build, 단위·통합, 실제 stdio 협상과 패키지 설치를 검증한다. 모델 평가에서는 같은 작업 시작점·모델·도구·시간 한도를 맞춰 무기억, 수동 인계, 위키만, 근거만, 병용을 비교한다. 작업 성공과 실패 전환, 근거 적중, 호출 수·토큰, 1천/1만 문서의 cold/warm p95를 각각 기록한다. 성능 개선은 측정 후에만 주장한다.

출시를 막는 사례는 프로젝트 간 노출, 무단 쓰기·승인, 변경된 근거의 matched 오판, 확정 기록의 복원 실패, Relay 상태 오판, 네 CLI 중 하나라도 핵심 흐름 미검증이다.
## 9. 로컬 설치와 이력 선별

setup은 이전 배포본 0616f38과 0dfc409의 관리 블록이 정확히 한 번 일치할 때 새 지침으로 교체하고, 0dfc409 선택형 `--episodes-v1` 서버 설정도 기본 `serve` 등록으로 정규화·복원한다. 미리보기와 적용·복원은 [클라이언트 설정 계약](sot/CLIENTS.md)을 따른다. 사용자 수정과 중복은 충돌로 보존한다.

검증할 main 전체 SHA를 고정해 별도 빌드에서 게이트를 통과한 뒤 패키지와 SHA-256을 만든다. 설치 전 커밋과 해시를 대조한다. 버전별 설치 경로, 데이터 홈, 선택 공유 checkout을 분리한다. PATH와 호스트 설정은 별도 선택이며 복원 시 기억 원본을 보존한다. [도입 절차](sot/ROLLOUT.md)를 따른다.

history는 현재 바인딩의 정확한 Git 루트에서만 동작한다. main의 첫 부모 이력을 SHA로 조사하고 증분 기준은 명시적 확인 후 저장한다. 본문·로그·사용자 자료를 자동 수집하지 않는다. 후보별로 출처와 현재 검사, 기존 결정을 대조한 뒤에만 기존 propose 경로를 사용한다. 승인, 실행 원장 가져오기, 배포, 외부 호출은 이력 등록 도구의 권한 밖이다.

## 10. 세션 수집과 재사용 인수 계약

[S6 격리 실행 기록](../research/lifecycle-acceptance.ko.md)에 목표별 증거, 비교 방법과 남은 실환경 검증을 기록한다.

[agy 합성 인수 보고서](../research/session-agy-acceptance.md)는 출처별 복구와 호환성 시험, 실제 호스트에서 확인할 항목을 구분한다.

[기준선](../research/session-completion-baseline.md)은 당시 관측값이다. 아래는 후속 합격 기준이다. 5절의 누락 종료 보완과 [경계 복구](../src/adapters/sessions/boundary.ts)는 기준 구현 이후 지속 동기화 경로에서 미처리 완료 구간만 [session-links](../src/store/session-links.ts)와 대조해 한 번 복구하도록 구현했다.

moonshot-memory는 구현 저장소다. 로컬 정본과 색인은 별도 MOONSHOT_MEMORY_HOME(기본 ~/.moonshot-memory)에 둔다. 개인 원격 없이 수집·검토·조회가 가능해야 한다. 제품 Git에 원본, 패킷, 로그, 색인, 운영 ID나 검토값을 넣지 않는다. 개인 공유는 별도 checkout과 별도 원격을 명시하고 검토한 경우에만 허용한다. 7절의 send와 receive는 경로 검사에 더해 구현 checkout과 바인딩 루트에서 확인되는 origin의 fetch·push 주소 및 해당 로컬 저장소와 같은 목적지를 네트워크 접근 전에 거부한다. 저장소 이름만으로 판정하지 않는다. Git 정보가 없는 설치본이나 서버 별칭은 자동 대조에 한계가 있으므로 사용자가 목적지 분리를 확인한다.

1. [출처별 인수](sot/CLIENTS.md)에서 실제 표본의 귀속·역할·순서·분기와 원본 불변을 검증한다. 원본을 분리한 격리본에서 L4를 재생성해 L0와 근거를 복원한다. 재적용 신규는 0건이다. AGY CLI와 앱의 이관·수동 재실행·예약 실행을 각각 독립 판정한다. [Phase A 정적 관찰](../research/session-agy-sources.md)과 합성 시험은 실환경 인수 건수에서 제외한다. 공개 본문만 남고 귀속 충돌·미승인 경로에서 쓰기가 없는지 확인한다.
2. 미리보기는 쓰지 않는다. 입력·대상·바인딩·선택 변경 시 적용 digest를 폐기한다. 묶음 확정 후에만 위치를 전진한다. Codex·Claude·Qwen의 완결 턴은 정상 JSONL 추가 시 이전 구간을 검증해 증분 처리하고 교체·잘림·재작성은 해당 입력을 재대조한다. ZST·DB·AGY에는 줄 오프셋을 쓰지 않는다. AGY는 같은 사본 집합의 탐색 순서를 바꿔도 중복·충돌 판정이 같아야 한다. 종료 근거가 없어도 공개 발화는 저장하되 종료 경계를 만들지 않는다. 재시작·실행 누락·파생 중단 후 미처리 구간만 한 번 복구한다. 중복과 확인된 누락은 0건이다. 시간이나 제목만으로 종료·병합하지 않는다.
3. L2는 근거 구간이 있는 목표·시도·실패·변경·결과·남은 일만 기록한다. L1은 실제 검사다. 로컬 후보 추출에서 결정의 사용자 출처와 교훈의 실패·성공 쌍을 대조한다. 유사·상반 문안은 차이를 보여 주고 자동 병합하지 않는다. 승인 전 비노출, 사용자 승인 후 L3 재사용, 정정 후 최신판 적중을 각각 시험한다. 자동 승인과 타 프로젝트 노출은 0건이다.
4. 네 기본 CLI의 교차 재사용은 [평가 사례](sot/cases.json)의 새 세션 72회로 검증한다. 일반 조회는 수집을 실행하지 않는다. 호스트 로그·L0 본문 접근과 전체 원본 열거는 각각 0회다.
5. 여섯 프로젝트에서 출처별 고유 세션 수는 기존 완료·신규 완료·부분·보류·제외의 합이다. 식별 불가 파일은 따로 센다. 미지원·미분류·미승인 수와 사유도 유지한다. 표본 결과는 해당 범위에서만 인정한다.
6. 같은 PC와 고정 질의로 L0 0·1천·1만 세션을 각각 20회씩 3묶음 교차 측정한다. p95 중앙값 증가 한도는 기준의 10%와 2ms 중 큰 값이다. 첫 연결·저장 직후·재생성·복구·디스크 비용을 분리한다. 설치·복원·개인정보·공유 경계도 필수다.

개발 검증, main 반영, 설치, 실홈 적용, 사용자 승인, 원격 공유를 구분한다. 15항목별 커밋·환경·범위·기대·실제·잔여 사유와 다음 조치를 기록한다. 필수 항목에 FAIL, BLOCKED, NOT_RUN이 하나라도 남으면 전체 PASS를 선언하지 않는다.
