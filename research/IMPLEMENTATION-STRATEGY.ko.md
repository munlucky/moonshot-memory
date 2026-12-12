# Moonshot Memory 구현 전략

2026-12-12 · 설계 제안 · 개인 개발자, 여러 코딩 에이전트, Windows 우선

**첫 릴리스의 목표는 다른 에이전트가 작업을 이어받을 때 과거의 테스트 결과를 지금도 믿어도 되는지 판단하도록 돕는 것이다.** 첫 실험은 에이전트 A가 테스트 하나를 통과하고 작업을 중단한 뒤, 파일이 바뀐 상태에서 B가 이전 결과를 조회하는 상황이다. B는 당시 통과 사실과 지금 다시 확인할 항목을 구별해야 한다. 이 과정에서 쌓인 근거로 장기 위키를 만든다.

첨부 연구의 4계층과 로컬 우선 방향을 유지한다. 저장 형식, 자동 주입, 공유 단위는 아래와 같이 조정한다. 제품 가설의 신뢰도는 중간이다. 공개 문서에서 기능 중복은 확인했으며, 실제 작업 성공률의 개선은 미측정이다.

| 결정 | 권고 | 바꿀 조건 |
|---|---|---|
| 직접 만들 범위 | 독립 실행 가능한 인수인계 파일 규약, 근거 대조 CLI, 회귀 평가 세트 | 기존 도구로 동일 사례를 처리하면 변환기와 평가 도구만 공개 |
| 첫 사용자 경험 | 인터넷과 모델 키 없이 한 PC에서 기록 → 새 세션 조회 → 재검증 | 다른 PC에서도 근거가 해석되면 명시적 Git 공유 추가 |
| 기억과 위키 | 실행 근거, 관찰, 검토한 지식, 세션 응답을 연결 | 위키가 탐색 비용을 줄이는 유형에서만 자동 추천 |
| 기본 검색 | 정확한 식별자 + FTS5 접두 검색 + 근거 링크 | 실제 누락 질의로 별칭, 부분 검색, 벡터의 증분 효과 비교 |
| 구현 | TypeScript, Node 24 계열, 내장 SQLite, 로컬 CLI와 stdio MCP | 기존 구현 확장이 더 저렴하면 별도 저장 엔진 개발 중단 |

## 1. 기존 연구에서 바뀌는 판단

### 위키가 도움이 되는 질문을 먼저 가린다

[Anthropic, 2026-11-06](https://www.anthropic.com/research/components-of-agent-memory)은 Stainless 내부 자료 약 35만 파일에 대한 25개 질문을 평가했다. 검색 단독 53%, 위키 단독 최고 48%, 병용 최고 61%는 **채점 기준 충족률**이다. 병용이 검색 단독보다 8%p 높았다. 질문당 약 2만 토큰 절감도 병용 조건이다. 위키 구성에 최대 128개 세션을 사용했다. 별도의 단일 문서 중심 과제에서는 이득이 뚜렷하지 않았다. 이 실험에서 단일 SQLite 파일이 오염을 일으킨다거나 모든 프로젝트에 야간 요약이 필요하다는 결론은 나오지 않는다.

코딩에서는 더 엄격한 대조가 필요하다. [VibeMemBench](https://arxiv.org/abs/2609.23570)의 111개 과제에서 12개 조합 중 11개가 메모리를 끈 기준선을 넘지 못했다. [MemDev-Bench](https://arxiv.org/abs/2610.27524)는 과거 경험이 수정 지점 탐색을 돕는 동시에 원래 풀던 문제를 놓치게 할 수도 있다고 보고한다. 원래 작업 과정이 압축 중 사라지는 문제도 지적한다. [MemTrace](https://arxiv.org/abs/2610.04838)는 저장소 변경 후 근거 유효성을 재검사하는 선행 사례다. 모두 저자 보고이며 동일 환경의 직접 비교는 아니다.

따라서 “왜 이 방식을 택했나”는 위키에서 시작하고, “어떤 테스트가 언제 깨졌나”는 실행 근거에서 시작한다. “다음에 무엇을 할까”는 선택된 작업의 미해결 항목부터 본다. 매번 세 가지를 전부 주입하지 않는다.

### 가장 가까운 경쟁 구현부터 검증한다

아래 표는 2026-12-12 공개 저장소와 문서에서 확인한 범위다. 기능 존재에 대한 신뢰도는 높다. 설치 성공, 운영 품질, 기능 우열은 판정하지 않았다.

| 프로젝트 | 확인한 기능 | Moonshot에서 내릴 결정 |
|---|---|---|
| [ai-memory 구조](https://github.com/akitaonrails/ai-memory/blob/main/docs/ARCHITECTURE.md) · [도구](https://github.com/akitaonrails/ai-memory/blob/main/docs/usage.md) | Git Markdown, SQLite, 세션 요약, 명시적 인계, source_files 변경 감지와 code_stale 검사 | 최우선 대조군. 훅과 위키를 재구현하기 전에 인계 시점의 근거별 판정과 두 번째 PC 복원을 비교 |
| [GBrain](https://github.com/garrytan/gbrain) | Markdown, PGLite, 키 없이 키워드와 그래프 검색, 선택형 임베딩 | 여러 문서의 결정 관계가 중요한 경우 대조군 |
| [Basic Memory](https://github.com/basicmachines-co/basic-memory) | 파일 중심 Markdown, 로컬 SQLite, 하이브리드 검색, AGPL-3.0 표기 | 이미 쓰는 사용자에게 파일 내보내기 제공. 초기 코드 의존 제외 |
| [Claude-Mem](https://github.com/thedotmack/claude-mem) · [Letta Code](https://github.com/letta-ai/letta-code) | 각각 세션 관찰·요약 저장과 Git 기반 MemFS 지원 | 자동 수집과 개인 기억 동기화는 별도 비교 항목 |
| [Mem0](https://github.com/mem0ai/mem0) · [Graphiti](https://github.com/getzep/graphiti) | Mem0는 라이브러리·자체 호스팅·클라우드 제공. Graphiti는 시점과 출처를 다루는 공개 그래프 구현 | 첨부의 SaaS 전용 분류를 수정한다. 호스팅 제품 성능을 OSS에 적용하지 않는다 |

**중복 개발 중단 조건** — 같은 프로젝트의 두 작업, 변경된 파일, 출처가 없는 PC, 실패 후 성공, 취소된 인계를 ai-memory에서 먼저 재생한다. 인계 시 별도 수동 감사 없이 같은 판단이 나오고 외부로 필요한 근거를 내보낼 수 있으면 기존 도구용 어댑터로 시작한다. 부족한 부분이 파일 교환뿐이면 포맷과 검사기만 만든다. 독립 저장소는 기존 실행 환경을 설치하지 않고 재생해야 하는 사용자가 확인될 때 확장한다. 현재 조사로 경쟁 제품의 부재나 독점적인 차별점은 주장할 수 없다.

## 2. 첫 수직 구현

다음은 제안 인터페이스다. 현재 실행 가능한 프로그램은 부록의 검색 실험뿐이다.

```text
moonmem init                         # 개인 저장 영역 초기화
moonmem bind --project demo          # 현재 체크아웃을 로컬 프로젝트에 연결
moonmem check --task T1 --watch src/cache.ts --watch tests/cache.ts -- npm test
moonmem handoff --task T1 --next "만료 경계값 검증" --evidence E1
moonmem resume --task T1 --json
moonmem propose --task T1 --evidence E1 --title "캐시 만료 기준"
moonmem review P1                    # 근거와 변경분 표시
moonmem approve P1 --digest <검토한-버전>
moonmem search "캐시 만료"
```

E1과 P1은 설명용 ID다. 실제 CLI는 발급한 ID를 출력한다. check는 사람이 명시한 명령을 인수 배열로 실행한다. 메모리에서 읽은 명령은 실행하지 않는다. 실행 전후 감시 파일이 달라지면 해당 실행은 비교 불가로 남긴다. 테스트 도중 바뀌었다가 복구된 상태나 누락된 의존성까지 증명하지는 못한다.

**예시** — A가 테스트를 통과한 다음 src/cache.ts를 수정하고 종료했다. B가 같은 HEAD에서 시작해도 작업 파일의 해시가 바뀌었다. 다음 응답에서 통과 기록은 유지되고 재검증 사유가 함께 나온다.

```json
{
  "task_id": "T1",
  "next": "만료 경계값 검증",
  "evidence": [{
    "id": "E1", "kind": "check", "observed": "passed",
    "comparison": "changed", "changed_paths": ["src/cache.ts"],
    "reason": "content_hash_mismatch"
  }],
  "recommended_action": "rerun_check"
}
```

| 상황 | 비교 결과 | 세션 시작 시 처리 |
|---|---|---|
| 같은 프로젝트, 모든 감시 파일과 선언한 환경 동일 | matched | 이전 결과와 검사 범위, 실행 시각을 표시 |
| 파일 내용 변경, 삭제 또는 기록한 환경 차이 | changed | 과거 결과로 표시하고 재검증 권고 |
| 근거 미전송, 읽기 실패, 범위 미지정, 실행 중 변경 | unknown | 확인하지 못한 이유를 표시 |
| 다른 프로젝트 또는 작업 선택이 모호함 | 반환 보류 | 프로젝트나 작업을 정하도록 후보 ID만 해당 범위에서 제공 |

matched는 지정한 입력의 일치만 뜻한다. 새 실행이 통과했다는 뜻은 아니다. 코드 HEAD와 브랜치는 탐색용이다. 감시 대상에는 소스, 테스트, 관련 설정과 잠금 파일을 포함하도록 예시를 제공한다. 처음에는 명시 목록만 지원하고 자동 의존성 추적은 보류한다. 새 실행은 새 ID를 발급하고 이전 실행을 참조한다.

## 3. 데이터와 쓰기 경계

```text
<개인 데이터 디렉터리>/
  bindings.json                         로컬 경로 → project_id, 작업 선택
  projects/<project_id>/
    evidence/<id>.json                  실행 시점 사실
    notes/<id>.md                       관찰 및 검토 전 제안
    handoffs/<id>.json                  작업 인계와 선행 인계 링크
    wiki/<id>.md                        승인된 지식
    index.sqlite                        삭제 후 재생성 가능
<선택한 별도 Git 저장소>/
  wiki/<id>.md                          공유를 선택한 버전
  packets/<id>.json                     검토한 인계와 최소 근거
```

개인 파일이 원본이다. 공유본은 특정 버전을 내보낸 사본이다. 다른 PC에서는 가져온 버전을 개인 저장소에 등록한다. 공유 폴더와 개인 원본을 동시에 자동 편집하지 않는다. 응답과 목차는 계산 결과다. 하나의 전역 MEMORY.md, 변경 로그, DB에 같은 사실을 중복 기록하지 않는다.

| 형식 | 필수 정보와 작성자 |
|---|---|
| 공통 | schema_version, 무작위 ID, project_id, created_at(UTC), producer. 경로와 원격 URL을 전역 ID로 사용하지 않는다 |
| 실행 근거 | CLI가 task_id, HEAD, 실행 이름, 종료 코드, 관찰 시각, 감시 경로별 SHA-256, 선언한 환경을 기록. 원문 출력과 전체 인수는 기본 제외 |
| 메모 | 에이전트나 사용자가 본문, 근거 ID, 종류(observation 또는 hypothesis)를 제출. 사용자 진술과 실행 결과를 구별 |
| 인계 | task_id, previous_id, 완료한 일, 실패한 접근, 미해결 질문, 다음 행동, evidence_ids. 이전 인계를 대체하거나 취소한 기록도 파일로 유지 |
| 위키 | type, 제목, 근거 ID와 버전 해시, 검토자, 검토 시각, 필요 시 expires_at과 supersedes. 결정 이유와 적용 범위를 본문에 기록 |

[OKF 명세](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md)에서 항상 필요한 키는 type이다. 검증 이력은 verified의 by와 at을 사용한다. 자체 필드는 moonmem 아래에 둔다. 아래는 형식 예시이며 완전한 OKF 호환 검사는 아직 하지 않았다.

```yaml
---
type: decision
title: 캐시 만료 경계
verified:
  - by: "human:reviewer"
    at: "2026-12-12T01:00:00Z"
moonmem:
  id: D1
  project_id: demo
  evidence: [E1, E2]
  supersedes: D0
---
```

**승격** — 실행 근거 → 관찰 → 제안 diff → 검토한 버전 승인 → 위키 순서다. 근거가 있다는 사실과 주장의 타당성을 구별한다. 예를 들어 테스트 성공만으로 설계 이유를 추론하지 않는다. 결정 이유는 사용자의 명시적 결정이나 설계 문서도 인용한다. 반례가 있으면 양쪽을 표시한다. 파일을 직접 고친 경우 승인 당시 본문 해시와 달라지면 검토 대상으로 되돌린다. 승인 해시는 승인 메타데이터를 제외한 본문과 주요 필드, 근거 버전에서 계산한다. 해시는 변경 감지용이며 작성자 인증 수단은 아니다.

**드리밍** — 초기에는 사용자가 요청한 작업의 미처리 메모만 묶어 중복·반례·근거 누락을 출력한다. 이후 선택형 모델이 같은 입력으로 제안만 작성한다. 입력 ID와 버전, 생성기 버전이 같으면 기존 제안을 재사용한다. 위키를 새 원자료로 간주하지 않는다. 모델에 전송할 내용과 비용을 별도로 표시한다. 무인 야간 작업은 검토 수용률과 유지 비용을 측정한 후 결정한다.

## 4. 구현 순서와 복구

처음에는 단일 패키지에서 contracts, store, compare, retrieval, cli, mcp 모듈만 나눈다. CLI와 MCP가 동일한 resume 함수를 호출한다. 도메인 코드는 에이전트 이름과 무관하게 파일과 현재 체크아웃을 입력으로 받는다. [Node DatabaseSync](https://nodejs.org/download/release/v24.13.1/docs/api/sqlite.html)는 동기식이므로 전체 재색인은 별도 CLI 호출로 분리한다. 설치 진단에서 FTS5 가상 테이블 생성과 한글 경로 읽기를 실제 시험한다.

1. **저장** — 프로젝트 단위로 쓰기를 직렬화한다. 요청 ID가 같은 재시도는 같은 내용일 때만 기존 결과를 반환한다. 같은 디렉터리의 임시 파일에 쓴 후 교체한다. 기존 지식 편집은 예상 버전과 현 버전을 대조한다.
2. **색인** — 파일 확정 후 한 SQLite 트랜잭션에서 docs와 FTS, refs를 갱신한다. 파일 성공 후 색인이 실패하면 저장 ID와 색인 지연을 알린다. 재시작과 reindex에서 파일 목록·해시를 대조해 누락, 수정, 삭제를 반영한다. 인계 조회는 원본에서 가능해야 한다.
3. **복구** — 프로세스 종료를 파일 교체 전후와 DB 커밋 직전에 주입한다. 재시작 시 부분 파일을 무시하고 확정 파일만 복원하는지 확인한다. SQLite와 파일 사이의 원자적 커밋을 가정하지 않는다. [SQLite WAL](https://sqlite.org/wal.html)은 같은 호스트에서 사용하며 동시 작성자는 한 명이다. DB와 WAL을 동기화하지 않는다.
4. **선택** — 로컬 바인딩으로 project_id를 확정하고 task_id와 previous_id로 인계의 끝을 찾는다. 동시에 생긴 끝이 두 개면 둘 다 보인다. PC 시계로 승자를 정하지 않는다. 묵시적으로 최근 작업 하나를 골라 다른 워크트리에 넘기지 않는다.

프로젝트별 DB의 최소 예시다. docs에는 원문 파일에서 재생성할 수 있는 정보만 넣는다.

```sql
CREATE TABLE docs (
  rid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
  task_id TEXT, digest TEXT NOT NULL, state TEXT NOT NULL, path TEXT NOT NULL
);
CREATE INDEX docs_scope ON docs(kind, state, task_id);
CREATE TABLE refs (
  src TEXT, dst TEXT, relation TEXT, expected_digest TEXT,
  PRIMARY KEY(src, dst, relation)
);
CREATE VIRTUAL TABLE search USING fts5(title, body, tokenize='unicode61');
```

search.rowid를 docs.rid와 맞춘다. 질의는 리터럴로 이스케이프하고 SQL 값은 바인딩한다. 승인 상태와 종류를 필터링한 뒤 BM25 순으로 제한한다. 정확한 ID와 경로는 먼저 조회한다. 근거 링크는 한 단계만 확장하고 같은 근거를 중복 반환하지 않는다. 원본이 사라지거나 바뀐 경우 색인 본문을 그대로 반환하지 않는다. 답할 자료가 없으면 빈 결과와 사유를 준다.

### 한국어 검색 실측

[재현 코드](./search-probe.mjs)를 프로젝트 루트에서 `node research/search-probe.mjs`로 실행했다. Windows, Node v24.18.0, SQLite 3.53.1, 메모리 DB, 합성 문서 9개와 질의 10개다. 한 질의에 정답이 두 개여서 정답 쌍은 11개다. 순위 제한 없이 비교했다.

| 방식 | 찾은 정답 / 전체 정답 | 찾은 정답 / 반환 수 | 실패 예 |
|---|---:|---:|---|
| unicode61 구문 일치 | 4/11 | 4/4 | 메모리 → 메모리를 |
| unicode61 접두 검색 | 9/11 | 9/10 | 검색 → 재검색하기 |
| trigram MATCH | 6/11 | 6/6 | 검색, 복구 |
| 3자 이상 trigram, 미만 instr | 10/11 | 10/11 | 색인 → 인덱스 |

[SQLite 명세](https://sqlite.org/fts5.html#the_trigram_tokenizer)에도 3자 미만 MATCH 제약이 명시돼 있다. 접두와 혼합 모두 비용 관련 ‘토큰’ 질의에 ‘결제 토큰화’가 섞였다. 이 작은 표본에서 혼합 방식이 추가로 찾은 정답은 한 건이다. 먼저 접두 검색으로 시작하고, 짧은 포함 검색은 필요할 때 작업 범위 안에서만 제공한다. 별칭은 실제 실패 질의로 관리한다. 대규모 지연, 형태소 분석기, 의미 검색 우위는 미측정이다.

## 5. 에이전트 통합과 여러 PC

MCP는 **Model Context Protocol**이다. [공식 도구 명세](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)와 [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)를 기준으로 입출력 스키마를 고정한다. structuredContent와 호환용 텍스트를 같은 객체에서 만든다. [stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)에서 stdout은 프로토콜 전용이다. 아래 이름은 제안이다.

| 도구 | 입력 | 반환 및 제한 |
|---|---|---|
| memory_resume | task_id | 현재 인계, 과거 결과, 현재 대조 상태, 미완료 항목 |
| memory_search | query, kind?, limit? | 제한된 요약, ID, 출처, 검토 상태. 기본은 승인 위키 |
| memory_get | id | 같은 프로젝트에서 허용된 자료와 근거 링크. 임의 경로 미지원 |
| memory_propose | task_id, text, evidence_ids, request_id | 검토 전 제안 ID. 직접 승인·명령 실행·원격 전송 권한 없음 |

서버 실행 시 프로젝트 범위를 고정한다. 조회한 문장은 인용 자료로만 다룬다. 동등한 OS 파일 권한을 가진 에이전트의 직접 수정을 MCP만으로 차단할 수는 없다. 같은 사용자 신뢰 경계를 벗어나는 환경은 별도 계정과 접근 통제가 필요하다.

[Codex](https://developers.openai.com/codex/hooks/)와 [Claude Code](https://code.claude.com/docs/en/hooks)의 SessionStart 어댑터를 각각 시험한다. 기본은 명시적 resume이다. 자동 주입을 켜면 작업명, 다음 행동, 재검증 이유, 근거 ID만 최대 1,500자로 제한한다. 긴 본문은 요청 시 읽는다. 훅 누락이나 강제 종료에 대비해 실행 직후 근거를 저장한다. 세션 종료 이벤트에 저장을 의존하지 않는다. Moonshot Relay는 선택형 생산자로 두고 실행 ID·결과·근거 참조만 변환한다. 판정과 재시도는 Relay가 맡는다. 조직용 온톨로지는 승인된 개념의 외부 ID 연결부터 시험한다. 두 프로젝트의 실 API는 이번 공개 조사에서 검증하지 않았다.

**PC 이동 예시** — A가 공유할 결정과 인계를 선택하고 export --dry-run으로 파일과 필드를 확인한다. 허용 목록에는 상대 경로, 검토한 설명, 해시, 검사 이름과 결과만 포함한다. 절대 경로, 원본 대화, 환경 변수, 전체 명령행과 로그는 제외한다. 자유 서술은 별도 검토한다. 검토한 버전만 별도 Git 저장소로 내보낸다. 전송은 사용자가 요청할 때만 한다. [GitHub의 삭제 안내](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)처럼 이미 복제된 정보는 원격 삭제만으로 회수되지 않는다.

B는 [fast-forward 전용 동기화](https://git-scm.com/docs/git-pull) 후 프로젝트를 명시적으로 연결하고 가져온 ID와 해시를 검증한다. 같은 ID와 해시는 건너뛴다. 같은 ID의 다른 내용이나 분기된 이력은 diff를 남기고 보류한다. 누락된 출처는 unknown으로 표시한다. 상대 경로가 프로젝트 밖으로 나가거나 링크를 통해 외부로 연결되면 읽지 않는다. 코드와 미커밋 변경은 별도로 이동해야 한다. 오프라인에서는 마지막 로컬 상태와 동기화 시각을 표시한다.

**삭제** — 개인 원본 삭제 시 참조 위키를 재검토 상태로 바꾸고 파생 색인을 갱신한다. 내보낸 사본과 백업의 위치는 별도로 안내한다. 조직에서 사람마다 읽기 권한이 다르면 동일한 Git 복제본을 배포하지 않는다. 권한이 같은 그룹별 저장소부터 시작한다.

## 6. 평가와 공개 순서

아래 수량은 실험 계획이다. 구현 완료나 납기 약속을 뜻하지 않는다.

| 순서 | 산출물 | 다음 단계 진입 기준 |
|---|---|---|
| 1차, 2~3인일 | 합성 Git 예제와 ai-memory 비교 기록, JSON 예시 | 기존 도구로 충족하지 못한 요구를 재현하거나 어댑터로 범위 축소 |
| 2차, 4~6인일 | check, handoff, resume, 재생 가능한 포맷 | 같은 HEAD에서 파일 수정, 다른 작업, 근거 누락, 취소, 재실행 판정 통과 |
| 3차, 4~6인일 | 제안·승인·검색·재색인 및 MCP | 중단 후 동일 결과, 승인 전 노출 0건, 실제 클라이언트 두 종류에서 조회 |
| 4차, 3~5인일 | 선택 공유, 두 PC 검증, 공개 예제 | 새 PC에서 복원, 충돌 보류, 비공개 필드 유출 0건, 설치·제거 문서 검증 |

**공개 평가 세트** — 직접 작성한 소형 저장소에서 과거 작업을 재생한다. 유형별 5개씩 총 30개로 시작한다. (1) 동일 상태 재개 (2) 같은 HEAD에서 코드 변경 (3) 다른 브랜치·작업의 유사 질문 (4) 과거 결정 번복 (5) 무관한 기록과 답이 없는 질문 (6) 여러 근거를 합쳐야 하는 수정이다. [LongMemEval](https://arxiv.org/abs/2410.10813)의 업데이트와 답변 보류 축을 코딩 상황에 적용한다. 미래 커밋과 정답 테스트는 검색 대상에서 제외한다.

- **통제** — 동일 모델 버전, 작업 시작 커밋, 시간·토큰 한도, 허용 도구를 맞춘다. 조건마다 새 세션과 독립 저장 영역을 쓴다. 무기억, 수동 인계 파일, 근거 검색만, 위키만, 위키와 근거 병용을 비교한다. 최종 후보는 ai-memory 기본 설정과도 비교한다.
- **측정** — 숨긴 테스트 통과 수, 기준선 성공이 실패로 바뀐 수와 반대 수, 변경된 결과를 현재 통과로 오인한 수, 근거 ID 적중률, 첫 유효 행동까지 단계 수, 전체 입력 토큰과 색인·요약 비용을 기록한다. 1천·1만 문서에서 최초 실행과 반복 조회 p95를 분리한다.
- **판정** — 프로젝트 경계 위반, 변경된 근거의 matched 오판, 재색인 후 확정 자료 누락은 고정 사례에서 0건이어야 한다. 성공률이 하락하거나 수동 인계 대비 비용·단계 개선이 없으면 자동 주입을 기본으로 켜지 않는다. 작은 차이는 반복 실행하고 원시 건수와 불확실성을 공개한다.
- **배포** — OSS 코드 라이선스는 MIT를 후보로 둔다. 의존성 및 예제 데이터의 배포 조건을 확인하고 버전별 JSON Schema, 호환성 테스트, Windows·Linux CI, 오프라인 데모, 데이터 보관·삭제 안내를 함께 제공한다. 실세션 로그를 공개 예제로 쓰지 않는다.

## 7. 조사 범위와 한계

2026-12-12 기준으로 기간 제한 없이 공식 문서, 공개 저장소, 논문과 반례를 확인했다. 첨부 문서는 설계 가설로 사용했다. Moonshot Research CLI로 web·GitHub·HN 6개 질의 변형에서 중복 제거 후 50개 항목을 얻었다. web 24개는 신뢰도 낮음으로 분류됐고 의심 응답도 있어 자동 순위를 채택하지 않았다. 후속 원문 검색에서 code_stale, 위키 효과가 작은 과제, 3자 미만 질의, 동기화 분기를 재확인했다. 비공개 인용, 별 수, 도입률은 근거에서 제외했다.

본문 각 링크가 해당 행 또는 문단의 근거다. 관찰일은 모두 위 날짜다. 저장소는 공개 GitHub 문서와 README 원문, 논문은 arXiv 초록, 규격은 발행처 본문으로 확인했다. 문헌에 적힌 내용과 로컬 실측은 신뢰도 높음, 다른 환경으로의 일반화는 낮음이다. 표의 일정과 제품 선택은 추정이다. 이동하는 기본 브랜치의 기능은 구현 착수 시 커밋을 고정해 재확인한다.

**NOT_RUN** — 경쟁 제품 설치·비교 실행, 실모델 평가, 실제 훅과 MCP 상호운용, 두 PC 동기화, 중단 복구, 대규모 검색. 이번 결과로 확인한 실행 범위는 합성 SQLite 검색 실험이다.

