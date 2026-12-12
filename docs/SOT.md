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

- 개인 PC 하나에서 네 CLI가 같은 로컬 파일을 사용한다. 계정, 상주 서버, 모델 키, Git 원격 없이 시작한다. 원격은 두 번째 PC를 위한 선택 기능이다. 사용자별 읽기 권한이 다른 팀 공유, 원격 MCP, 자동 푸시, 원문 대화 전수 수집, 모델 상시 실행은 v1 범위 밖이다.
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
moonmem serve [--qwen] [binding-id]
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
    index.sqlite
<별도 공유 Git checkout>/
  projects/<project_id>/packets/<packet_id>/
    manifest.json
    records/...
```

원본은 UTF-8, LF, 불변 레코드 하나당 파일 하나다. ID는 경로와 분리한 소문자 UUID다. 예시의 T1, E1은 사람이 읽기 위한 축약이다. 파일명은 앱이 생성하고 외부 task_id, run_id, 요청값을 경로로 사용하지 않는다. wiki만 YAML frontmatter와 Markdown 본문으로 직렬화한다. YAML은 데이터만 허용한다. 정렬은 UTC RFC3339 밀리초와 id 순서다. 인과 순서는 명시적 참조가 우선한다.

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
4. 쓰기와 가져오기 전에 전체 원본을 대조한다. doctor도 전체 대조 후 진단 목록을 반환한다. reindex는 파생 색인을 다시 만든다. 서버 시작만으로 전체 대조를 실행하지 않는다. 잘못된 파일은 원본을 보존하고 진단 목록에 남긴다. 조회 시 파일 누락·해시 불일치면 색인의 오래된 본문을 반환하지 않는다. 색인 삭제 후 원본에서 승인·대체·인계·참조와 검색 결과를 재현해야 한다.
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

- 세션은 허용된 사건 묶음이다. 원문 대화를 기본 저장하지 않는다. check는 사용자가 지정한 인수 배열만 실행한다. 감시 파일이 실행 중 달라지거나 범위가 없으면 비교 불가다. 종료 코드와 짧은 검사 이름만 기본 보관한다. 메모리에 적힌 명령은 실행하지 않는다.
- 작업 중 남은 일과 실패한 시도는 handoff에 둔다. 독립 실행에서만 이전 인계를 연결하고 close로 닫는다. 같은 부모의 두 후속 기록은 모두 살린다. 시간으로 승자를 고르지 않는다. Relay는 [별도 규칙](sot/RELAY.md)을 따른다.
- 제안은 주장 하나와 근거를 연결한다. 가설은 미검증으로 남긴다. 선호와 결정은 사용자의 명시적 확인 또는 결정문으로 검토한다. 해결법은 실패 조건, 변경점, 재검사 결과를 검토한다. 같은 기록의 반복 요약은 독립된 근거가 아니다.
- v1 Dreaming은 명시적 review에서 같은 주제의 후보·기존 결정·반례·누락 근거를 모아 diff로 제시하는 과정이다. 호스트 모델은 propose로 문안을 만들 수 있다. 승인 시 별도 CLI가 새 wiki를 작성한다. 정정은 대상 버전을 참조하고 이전 버전을 보존한다. 검토 중 다른 버전이 승인되면 충돌로 돌려보낸다.
- 과거 사실과 현재 비교를 분리한다. watched가 모두 일치하고 선언한 환경도 일치할 때만 matched다. 확인한 변경 또는 삭제는 changed, 근거 미전송·범위 미지정·읽기 실패는 unknown이다. 해당 없는 결정 설명은 not_applicable이다. matched도 새 실행 성공을 의미하지 않는다.

## 6. 검색과 컨텍스트 구성

프로젝트 범위를 먼저 고정하고 명시한 task_id와 run_id만 추가 필터로 사용한다. recall은 승인 위키와 일차 근거를 독립적으로 검색한다. 위키가 비었어도 근거를 찾는다. 인계·미검토 제안은 기본 검색에서 제외한다.

1. 알려진 ID는 read로 바로 찾는다. 텍스트는 NFC로 정규화하고 공백 단위로 분리해 FTS5 리터럴 접두 검색을 수행한다. 각 용어를 따옴표로 감싸고 내부 따옴표를 이스케이프해 OR로 결합한다. SQL 값은 바인딩한다. 질의는 경로·SQL·명령으로 해석하지 않는다.
2. search.rowid=docs.rid를 유지한다. 종류·상태 필터 적용 후 계층별로 제목 정확 일치, bm25(search, 4, 1) 오름차순, recorded_at 내림차순, id 오름차순을 적용한다. 기본 각 3건, 최대 각 6건이다. 서로 다른 계층의 점수를 직접 비교하지 않는다.
3. 위키의 근거 ID를 한 단계 대조한다. 동일 ID는 중복 제공하지 않는다. 순위 밖 자료와 실제 누락을 구별한다. 현재 비교와 확인 가능한 충돌을 표시한다. 현재 우열을 모르는 경우 그대로 알린다. 승인 전 제안은 근거로 승격하지 않는다.
4. 자동 주입은 기본 꺼짐이다. 명시적으로 켜면 선택된 인계와 재검증 사유만 최대 1,500 Unicode 코드포인트로 제한한다. 본문은 read로 가져온다. 짧은 한글 단어, 동의어 누락은 별도 평가한다. 벡터·그래프 엔진 추가는 실제 누락 개선과 운영 비용을 비교한 뒤 결정한다.

## 7. 개인 Git 원격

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

검증할 main 전체 SHA를 고정해 별도 빌드에서 게이트를 통과한 뒤 패키지와 SHA-256을 만든다. 설치 전 커밋과 해시를 대조한다. 버전별 설치 경로, 데이터 홈, 선택 공유 checkout을 분리한다. PATH와 호스트 설정은 별도 선택이며 복원 시 기억 원본을 보존한다. [도입 절차](sot/ROLLOUT.md)를 따른다.

history는 현재 바인딩의 정확한 Git 루트에서만 동작한다. main의 첫 부모 이력을 SHA로 조사하고 증분 기준은 명시적 확인 후 저장한다. 본문·로그·사용자 자료를 자동 수집하지 않는다. 후보별로 출처와 현재 검사, 기존 결정을 대조한 뒤에만 기존 propose 경로를 사용한다. 승인, 실행 원장 가져오기, 배포, 외부 호출은 이력 등록 도구의 권한 밖이다.
