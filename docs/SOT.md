# Moonshot Memory v1 구현 기준

2026-12-12 확정 설계 · 개인 사용자 / 여러 로컬 CLI / 선택적 개인 Git 원격 1개

**성공 조건은 Codex에서 실패한 접근을 Claude Code가 이어받고, agy가 근거를 확인하고, Qwen Code가 정정한 지식을 다음 Codex 세션에서 다시 찾는 것이다.** 이때 다른 프로젝트의 기억이 섞이지 않아야 한다. 과거 테스트 결과, 현재 파일 상태, Relay의 실제 진행 상태를 별도로 답해야 한다.

## 1. 기준 문서와 변경 절차

| 결정의 소유자 | 적용 범위 |
|---|---|
| 이 문서 | 제품 범위, 책임, 저장 및 검색, 구현 순서, 출시 판단 |
| [MCP 계약](sot/mcp-tools.v1.json) | 일반 tools/list의 result, JSON Schema 2020-12 기반 입출력 필드와 제한. [Qwen 전용 조회](sot/CLIENTS.md)는 같은 계약의 필수 입력만 노출하고 검증한다 |
| [클라이언트·도구 동작](sot/CLIENTS.md) | 연결, 세션 바인딩, 부작용, 오류, 네 CLI의 수용 테스트 |
| [Relay 연동 및 시나리오](sot/RELAY.md) | 실행 상태 출처, 추출 허용 목록, 분기별 기대 결과 |
| [SQLite DDL](sot/index.sql) · [평가 벡터](sot/cases.json) | 색인과 재현 가능한 계약 예시 |

research/는 조사 이력이다. v0 스키마, 전역 MEMORY.md, 직접 경로 쓰기, 위키 우선 단일 경로 검색은 구현 기준에서 제외한다. 형식을 바꾸는 PR은 해당 계약과 사례를 함께 수정한다. 필수 필드 변경 또는 의미 변경 시 다음 주 버전과 마이그레이션을 제공한다. 모르는 버전의 원본은 덮어쓰지 않는다.

## 2. 책임과 범위

2026-12-13 로컬 세션 이관 계약은 아래 L0~L4에 적용한다. P0는 계약과 [이관 전 기준선](../research/local-session-p0.md)을 확정한다. 세션 기능의 설치 여부는 별도로 검증한다. 8절의 기존 출시 단계와 이관 단계는 구분한다.

- 기존 홈과 바인딩을 재사용한다. 확인한 프로젝트와 호스트별로 검토한 범위만 오프라인에서 수집한다. Git history 등록, Relay 실행, 검색과 독립적으로 동작한다.
- L0는 선별한 세션 정본, L1은 실제 검사, L2는 출처가 있는 작업 경험, L3는 사용자 승인 위키다. L4는 다시 만들 수 있는 색인이다. 사용자 결정은 L1이나 L2 없이도 검토를 제안할 수 있다.

- 개인 PC 하나에서 네 CLI가 같은 로컬 파일을 사용한다. 계정, 상주 서버, 모델 키, Git 원격 없이 시작한다. 원격은 두 번째 PC를 위한 선택 기능이다. 사용자별 읽기 권한이 다른 팀 공유, 원격 MCP, 자동 푸시, 미승인 범위의 대화 수집, 모델 상시 실행은 v1 범위 밖이다.
- 호스트는 세션 구분, 실제 명령 실행 및 사용자 확인을 맡는다. 에이전트는 질문 해석과 제안을 맡는다. Memory는 검색·근거 대조·기억 보관을 맡는다. Relay는 자체 실행과 복구 판단을 계속 소유한다.
- Node.js 24, TypeScript, node:sqlite, 공식 TypeScript MCP SDK로 단일 npm 패키지와 moonmem 실행 파일을 만든다. 첫 구현에서 SDK 버전을 잠금 파일에 고정하고 실제 협상 버전을 기록한다. CLI와 MCP는 동일한 서비스 함수를 호출한다. SDK에 저장 정책을 넣지 않는다.
- 코드 경계는 src/domain(기록·비교), store(파일·색인), retrieval(조회·요약), adapters(mcp·relay·git), cli다. 모델별 저장소나 검색 엔진을 추가하지 않는다. 모델 호출과 벡터 검색은 초기 경로에 없다.

## 3. 사용자 흐름과 CLI 계약

저장소의 CLI가 지원하는 명령이다. 설치 여부는 실행 환경에서 확인한다. `handoff`, `propose`, `recall`, `read`는 [MCP 입력 스키마](sot/mcp-tools.v1.json)에 맞는 JSON을 표준 입력으로 받는다.

```text
moonmem init
moonmem bind --project <id> --root <checkout>
moonmem doctor
moonmem setup <codex|claude|agy|qwen> [--dry-run | --apply <digest> | --restore <digest> | --diagnose]
moonmem launch <codex|claude|agy|qwen>
moonmem serve [--qwen] [--episodes-v1] [binding-id]
moonmem check --task T1 --watch src/cache.ts --watch test/cache.ts -- npm test
moonmem handoff
moonmem resume --task T1
moonmem recall
moonmem read
moonmem propose
moonmem close --task T1 --head <handoff-id>
moonmem relay import --run <run-id> --task T1
moonmem review --task T1
moonmem review <proposal-id>
moonmem approve <proposal-id> --digest <review-digest>
moonmem delete <id> --json
moonmem delete <id> --digest <confirmation-digest> --json
moonmem reindex
moonmem session scan --host <codex|claude|qwen> --source <선택한 파일> --dry-run
moonmem session scan --host agy --source <cli|app> --dry-run
moonmem session import --host <codex|claude|qwen> --source <종료 파일> --dry-run
moonmem session import --host <같은 호스트> --source <같은 파일> --apply <검토한 digest>
moonmem session sync --host <codex|claude|qwen> --source <JSONL> [--interval <초> --cycles <횟수>] --dry-run
moonmem session sync --host <같은 호스트> --source <같은 파일> [--interval <초> --cycles <횟수>] --apply <검토한 digest>
moonmem session sync --host <호스트> --source <JSONL> --boundary <switch|end|idle> --task <작업 ID> --from <시작 순번> --ids <쉼표로 구분한 검사 ID> --dry-run
moonmem session derive --task <작업 ID> --dry-run
moonmem session derive --task <같은 작업 ID> --apply <검토한 digest>
moonmem session episode --task <작업 ID>
moonmem session status
moonmem session show <session_key 또는 segment_id> [--from <순번>] [--limit <건수>]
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
bind는 해당 PC의 실제 checkout과 영속 project_id를 연결하고 binding-id를 발급한다. 같은 프로젝트의 다른 worktree도 각각 등록한다. init, bind, setup, serve를 제외한 명령은 현재 경로에서 가장 가까운 등록 루트를 찾아 사용한다. 일치하지 않으면 중단한다. doctor는 실제 바인딩, Node 버전, FTS5, 파일 접근, 색인 상태를 검사한다. 모든 데이터 명령은 --json을 지원한다. 종료 코드는 성공 0, 잘못된 입력 2, 바인딩·버전 충돌 3, 저장 실패 4다. check는 종료 정보를 정상 저장한 경우 피검사 명령의 성공·실패를 별도 결과 필드와 종료 코드로 전달한다.

### 작업 사건과 검토

- check에 선택 인수 `--host codex --session S1 --event E1`을 함께 주고 `--topic 캐시`를 반복할 수 있다. 명령은 직접 실행하며 종료 결과만 관찰로 저장한다. 같은 검사 사건 재전송은 저장된 결과를 반환한다. 새 검사는 새 사건 ID를 쓴다. 동시 실행 자체의 단일 수행을 보장하지 않는다.
- handoff와 propose에는 [사건 출처와 주제](sot/CLIENTS.md)를 선택적으로 넣는다. 사용자 결정은 basis=user_statement인 검토 제안이다. 검토자가 출처와 문안을 확인해 승인한다. 에이전트의 서술을 실제 검사로 기록하지 않는다.
- 작업 경계의 `review --task T1`은 세션을 가로질러 해당 프로젝트 작업의 사건, 실패와 재검사, 인계·종료, 제안과 승인·정정 참조를 시간순으로 모은다. 미승인 제안은 검토에서만 확인한다. 종합은 조회나 자동 승인 경로에서 실행하지 않는다.
- 선택 필드가 없으면 기존 v1 해시를 유지한다. 검색 주제는 원본에 저장해 FTS 본문에 색인한다. 공유본에서는 사건·주제와 로컬 검사 요청 해시를 제외한다.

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

- [저장기](../src/store/sessions.ts)는 바인딩과 각 사건의 프로젝트가 일치하는 확정 묶음을 받는다. P1의 입력은 합성 시험에서 호출하는 내부 API다. 원시 호스트 로그를 직접 쓰는 CLI는 제공하지 않는다. 어댑터가 공개 여부와 보호 대상을 분류하고 [선별기](../src/domain/session.ts)가 허용 필드만 남긴다. 공개 분류가 없는 발화는 보류한다. 인식한 인증값과 개인 식별 정보의 마스킹 범위는 원문 UTF-16 단위의 시작 이상·끝 미만이다. 보호 대상과 분리하기 어려운 본문은 통째로 보류한다. 패턴 검사만으로 개인정보가 전부 식별된다고 가정하지 않는다.
- 세션과 사건 키는 프로젝트·호스트 범위의 SHA-256 파생값이다. 외부 식별자를 그대로 노출하지 않는다. 사건 ID가 없으면 입력 순번과 선별 결과를 대조한다. 입력 순번 ordinal과 중복을 제외한 seq를 구분한다. 구간당 최대 64건·256 KiB다. 96 KiB를 넘는 단일 본문은 oversize로 보류한다. segment_id는 자기 참조를 제외한 사건 배열의 정규화 해시다. 별도로 파일 바이트 해시를 검사한다.
- collection 아래 세션별 v1 체크포인트에 형식·위치·직전 확인값·다음 입력 순번·마지막 구간 해시를 남긴다. 일반 JSONL은 마지막 LF까지의 바이트 위치와 직전 최대 4 KiB를 확인한다. 형식 전환과 위치 불일치 시 해당 입력을 처음부터 재대조한다. 출처가 바뀌거나 잘렸으면 SOURCE_CHANGED 또는 CONFLICT로 중단한다. 확정 중단 시 이전 위치를 유지하고 다음 쓰기에서 해당 세션만 복구한다.
- P3에서는 [평가표](../research/local-session-p3-evaluation.md)를 먼저 확정한다. 종료 여부와 범위를 사람이 검토한 파일 하나에 import를 사용한다. 마지막 턴이 끝나지 않았거나 미완성 줄이 있으면 보류한다. 실홈 적용 전 별도 백업과 격리 복원을 확인한다. digest는 사용자 승인이나 백업을 증명하지 않는다.
- import 미리보기는 저장소와 수집 위치를 만들거나 변경하지 않는다. project_id, 로컬 키, 기존·신규 사건 수와 신규 JSONL 예상 바이트를 반환한다. ignored는 어댑터 제외 수, source_duplicates는 입력 내부 중복, duplicates는 저장 대상에서 제외된 중복이다. source_held와 source_masked는 전체 선별 사건 중 본문 보류와 마스킹 수다. 적용 결과의 held와 masked는 신규분이다. 보류한 입력은 사유 코드만 제공하며 적용값을 발급하지 않는다.
- 적용은 경로·파일 정보·해독한 내용·선별 결과와 대상 홈·바인딩·해당 세션 상태를 다시 대조한다. 쓰기 잠금 안에서 대상 상태를 재확인한다. 입력 전체를 다시 검사하고 기존 순서가 일치하는 경우만 새 사건을 추가한다. 적용 뒤 다시 실행하려면 새 미리보기를 사용한다. 복원 시험은 별도 홈에서 동일 project_id로 바인딩하고 sessions와 collection을 복사한 뒤 session reindex와 show로 대조한다.
- status는 로컬 키와 호스트·구간 수·사건 수를 제공한다. show는 기본 20건, 최대 100건이다. 묶음 ID를 주면 해당 묶음 안에서만 읽는다. from은 세션 전체 기준 0부터 시작한다. RECOVERY_REQUIRED 또는 INDEX_PENDING이면 원본 보존 상태를 확인하고 session reindex로 L0 위치를 복구한다. reindex는 기존 기록과 L0를 함께 대조한다.
- delete는 구간·색인·참조 영향과 재수집 제외를 먼저 제시한다. 동일 digest 확인 후 해당 세션의 재수집 제외와 검토한 구간 해시를 먼저 남긴다. 중단 복구도 이 해시와 일치하는 파일에만 적용한다. 연결된 기록은 참조를 유지한다.

### 선택한 파일의 동기화

종료 신호와 프로젝트 귀속을 확인한 단일 JSONL에서만 sync를 시작한다. 검토한 옵션을 유지하고 --dry-run을 --apply와 digest로 교체한다. 기본은 한 번이다. interval(1~3600초)과 cycles(첫 회 포함 2~86400회)를 함께 지정하면 해당 프로세스에서만 주기 수집한다. 변경 시 파일을 다시 읽어 기존 바이트와 사건을 대조하고 확정된 추가분만 저장한다. 미완성 턴은 보류한다. 파일 교체나 바인딩 변경 시 중단한다. agy와 압축 파일은 주기 수집 대상에서 제외한다.

boundary는 주기 실행과 별도로 호출한다. L0 저장 후 지정한 순번부터 마지막 사건까지 같은 작업의 검사와 연결한다. 파생 실패 시 저장한 L0는 보존한다. 작업 종료와 인계, 제안과 승인은 각각 별도 절차다.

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
- candidate는 선택 사항이다. 문안은 검토자가 제공하며 민감정보 검사에 통과해야 한다. decision은 주 세션에서 선별한 공개 사용자 발화 한 건을 지정한다. 이 경우 근거 없이도 user_statement 제안을 만들 수 있다. 발화가 실제 결정을 뜻하는지와 요약의 정확성은 review에서 sources로 원문을 대조한다. lesson은 실패와 더 늦은 성공을 요구한다. correction은 같은 작업의 현재 위키 target_id와 검사 근거가 필요하다. 기존 위키와 제안은 유니코드 NFKC와 공백 정규화 후 문안이 같으면 생략한다. 의미상 중복은 사람이 검토한다.
- derive는 기존 propose로 대기 제안만 만든다. review와 approve에서 출처 유실과 변경을 확인한다. 승인은 기존 CLI에서 검토한 버전에만 수행한다. 세션에서 파생한 제안과 위키는 moonmem-session으로 표시한다. 발췌가 포함될 수 있어 해당 위키도 공유에서 제외한다.
- session-links는 L0와 함께 백업할 로컬 연결 정본이다. L2는 실제 근거가 있는 작업에서 생성한다. sources에 묶음별 순번과 SHA-256, 첫 공개 사용자 발화의 목표 문맥, 변경·Change와 남은 일·Next로 명시한 행을 각각 320자까지 기록한다. 마스킹·보류 본문은 사용하지 않는다. attempts와 failures는 검사 결과이며 result는 마지막 검사 상태다. 인계나 종료를 생성하지 않는다.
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

- 미리보기는 호스트·프로젝트·건수·예상 용량·제외 사유·변경 범위를 보여 주고 원본과 위치를 바꾸지 않는다. 입력과 대상에 묶인 검토 digest가 바뀌면 다시 검토한다. 미등록·불명확·타 프로젝트 구간은 본문 없이 보류한다. Git 주소나 최근 경로만으로 귀속하지 않는다.
- 사용자와 에이전트의 공개 발화는 코드까지 필드 선별과 민감정보 검사를 거쳐 순서대로 보존한다. 도구는 이름·시각·상태·허용 근거 참조만 허용한다. 전체 인수·출력·환경·파일·첨부·숨은 지침·내부 추론은 제외한다. 인증값·개인정보·비공개 원고·문항·상담 원문은 제거하고 유형과 위치만 표시한다. 분리가 불확실하면 본문 없이 사유만 남긴다. 진단·후보에도 노출하지 않는다.
- 하위 실행·인용·요약·재개는 역할과 출처를 유지한다. 실제 사용자의 지속적 결정만 decision 및 basis=user_statement로 제안한다. 대화 속 성공 주장을 검사로 만들지 않는다. 실제 check와 선택한 Relay 검사는 실행별 한 번만 센다. lesson에는 실패와 성공 근거가 모두 필요하다.
- 작업 전환·종료·장기 중단 시 확정 구간을 저장한다. 누락된 종료는 다음 동기화에서 보완한다. 작업별 구간을 분리하고 명시적 작업 ID·인계·확인한 실행으로만 연결한다. 불명확한 구간은 분리한다. 입력 해시와 추출 버전이 바뀐 작업만 재계산한다. 기존 위키·대기 제안과 중복은 생략하고 새 해석은 검토 후보로 남긴다. 정정은 target_id로 연결한다. 자동 승인하지 않는다.
- L2와 세션 종료는 작업 상태를 바꾸지 않는다. 독립 작업 상태는 handoff와 closure가 소유한다. check는 사용자가 지정한 인수 배열만 실행한다. 감시 파일이 실행 중 달라지거나 범위가 없으면 비교 불가다. 종료 코드와 짧은 검사 이름만 기본 보관한다. 메모리에 적힌 명령은 실행하지 않는다.
- 작업 중 남은 일과 실패한 시도는 handoff에 둔다. 독립 실행에서만 이전 인계를 연결하고 close로 닫는다. 같은 부모의 두 후속 기록은 모두 살린다. 시간으로 승자를 고르지 않는다. Relay는 [별도 규칙](sot/RELAY.md)을 따른다.
- 제안은 주장 하나와 근거를 연결한다. 가설은 미검증으로 남긴다. 선호와 결정은 사용자의 명시적 확인 또는 결정문으로 검토한다. 해결법은 실패 조건, 변경점, 재검사 결과를 검토한다. 같은 기록의 반복 요약은 독립된 근거가 아니다.
- v1 Dreaming은 명시적 review에서 같은 주제의 후보·기존 결정·반례·누락 근거를 모아 diff로 제시하는 과정이다. 호스트 모델은 propose로 문안을 만들 수 있다. 승인 시 별도 CLI가 새 wiki를 작성한다. 정정은 대상 버전을 참조하고 이전 버전을 보존한다. 검토 중 다른 버전이 승인되면 충돌로 돌려보낸다.
- 과거 사실과 현재 비교를 분리한다. watched가 모두 일치하고 선언한 환경도 일치할 때만 matched다. 확인한 변경 또는 삭제는 changed, 근거 미전송·범위 미지정·읽기 실패는 unknown이다. 해당 없는 결정 설명은 not_applicable이다. matched도 새 실행 성공을 의미하지 않는다.

## 6. 검색과 컨텍스트 구성

L0와 L2는 별도 색인과 갱신 시점을 둔다. 세션 저장은 기존 여섯 디렉터리를 전수 조사하지 않는다. 일반 recall·read·resume은 수집·이관·파생·호스트 탐색·L0 읽기를 실행하지 않는다. L0 본문은 일반 FTS에서 제외한다. 이전 v1 색인 대조는 4절을 따른다. 로컬 사용자가 출처 ID 또는 세션·순번 범위를 명시하면 해당 묶음만 해시 검증 후 UTF-8 바이트 범위로 읽는다. 손상·낡은 위치는 복구 필요로 표시한다. 전체 세션 대조는 명시적 복구에서만 한다.

프로젝트 범위를 먼저 고정하고 명시한 task_id와 run_id만 추가 필터로 사용한다. recall은 승인 위키와 일차 근거를 독립적으로 검색한다. 위키가 비었어도 근거를 찾는다. 인계·미검토 제안은 기본 검색에서 제외한다.

### 질문별 조회와 종료

- 과거 결정은 주제로 recall 한 번을 실행한다. 선택한 위키와 직접 관련된 검사 ID를 중복 없이 모아 read 한 번으로 상세를 확인한다. 한 요청은 최대 5개다. 과거에 재개하기로 한 결정도 같은 순서를 따른다.
- 현재 작업의 다음 행동은 resume으로 시작한다. 열린 인계가 없으면 미확인으로 답한다. Relay 사본은 과거 상태이며 실행을 제어할 수 없다.
- 사용자 선택, 에이전트 계획, 독립 검사 결과를 구분한다. 선택만 승인됐다면 실행 여부는 미확인이다. 현재 코드와 지침을 대조하고 근거 변경·충돌·누락이 있으면 현재 상태를 단정하지 않는다. 부분 실패와 정상 0건을 구별한다.
- 답이 확인되면 종료한다. 별도 확인할 사실과 새 단서가 모두 있을 때만 좁혀 다시 찾는다. 같은 결과에 새 근거가 없으면 남은 불확실성을 밝히고 종료한다. 서버에 호출 횟수 제한을 두지 않는다.
- UNBOUND면 메모리 접근을 중단하고 바인딩을 바로잡아 새로 연결한다. 거부된 호출을 우회하지 않는다. 기본 조회에서 셸, 호스트 로그, L0, 다른 메모리 서버로 확장하거나 권한을 일괄 허용하지 않는다.

### 검색 처리

1. 알려진 ID는 read로 바로 찾는다. 텍스트는 NFC로 정규화하고 공백 단위로 분리해 FTS5 리터럴 접두 검색을 수행한다. 각 용어를 따옴표로 감싸고 내부 따옴표를 이스케이프해 OR로 결합한다. SQL 값은 바인딩한다. 질의는 경로·SQL·명령으로 해석하지 않는다.
2. search.rowid=docs.rid를 유지한다. 종류·상태 필터 적용 후 계층별로 제목 정확 일치, bm25(search, 4, 1) 오름차순, recorded_at 내림차순, id 오름차순을 적용한다. 기본 각 3건, 최대 각 6건이다. 서로 다른 계층의 점수를 직접 비교하지 않는다.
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

setup은 이전 배포본 0616f38의 관리 블록이 정확히 한 번 일치할 때만 새 지침으로 교체한다. 미리보기와 적용·복원은 [클라이언트 설정 계약](sot/CLIENTS.md)을 따른다. 사용자 수정과 중복은 충돌로 보존한다.

검증할 main 전체 SHA를 고정해 별도 빌드에서 게이트를 통과한 뒤 패키지와 SHA-256을 만든다. 설치 전 커밋과 해시를 대조한다. 버전별 설치 경로, 데이터 홈, 선택 공유 checkout을 분리한다. PATH와 호스트 설정은 별도 선택이며 복원 시 기억 원본을 보존한다. [도입 절차](sot/ROLLOUT.md)를 따른다.

history는 현재 바인딩의 정확한 Git 루트에서만 동작한다. main의 첫 부모 이력을 SHA로 조사하고 증분 기준은 명시적 확인 후 저장한다. 본문·로그·사용자 자료를 자동 수집하지 않는다. 후보별로 출처와 현재 검사, 기존 결정을 대조한 뒤에만 기존 propose 경로를 사용한다. 승인, 실행 원장 가져오기, 배포, 외부 호출은 이력 등록 도구의 권한 밖이다.
