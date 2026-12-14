# 설치 이후 사용자 흐름 조사와 기준판 감사

확인일은 모든 항목에 대해 2026-12-14다. 기준 커밋은 f205dc7be33d1b3e3309e90a91f11d2d88760ed7이다. 조사 보고서 run-a50c81cb-inv-502ecf2f의 원문은 이 checkout에서 확인하지 못했다. 전달된 작업 계약의 조사 요점을 공개 원문과 기준판 소스에서 다시 대조했다. 아래 번호는 [라이프사이클 인수 계약](../docs/sot/LIFECYCLE.md)의 목표다.

## 공개 근거와 적용 판단

공식 문서와 프로젝트 README는 해당 프로젝트가 설명하는 설계 근거다. 로컬 실행이나 효과 측정 결과는 없다.

| 출처 · 근거 수준 | 확인한 동작 | 채택과 제외 이유 |
|---|---|---|
| [Hindsight 관찰 이력 API](https://docs.hindsight.vectorize.io/api-reference/get-observation-history/) · 공식 명세 | bank와 기억을 지정해 변경별 원천 사실을 찾는다 | 7·9에서 프로젝트 안에서만 근거와 변경을 추적한다. 기존 refs와 구간 링크가 있어 별도 서비스나 원문 전송은 제외한다 |
| [Engram](https://github.com/Gentleman-Programming/engram) · 프로젝트 문서 | Codex 쓰기 전 세션 해석 기능을 확인하고 기존 경로와 Git 귀속 충돌을 구분한다 | 2·3에서 호스트 기능과 실제 귀속을 별도로 확인한다. 기존 바인딩을 보호하기 위해 원격 이름만으로 등록하지 않는다 |
| [Graphiti](https://github.com/getzep/graphiti) · 프로젝트 문서 | 사실의 유효 기간과 과거 이력을 함께 유지한다 | 9·10에서 대체된 위키를 보존하고 현재판을 구분한다. 사용자 정정 권한을 유지하기 위해 모델의 자동 무효화와 그래프 서버는 제외한다 |
| [Claude-Mem](https://github.com/thedotmack/claude-mem) · 프로젝트 문서 | 호스트 사건을 요약하고 다음 세션에 관련 관찰 색인을 제공한다 | 4~8·10에서 확정 구간과 제한된 재조회를 연결한다. 선별 동의와 승인 전 비노출을 위해 전 도구 입력 수집과 일괄 주입은 제외한다 |
| [Episodic Memory](https://github.com/obra/episodic-memory) · 프로젝트 문서 | 자동 동기화와 요약 기능을 별도로 끌 수 있다 | 5·6에서 중지와 조회를 분리한다. 설치만으로 수집 동의를 얻을 수 없어 기본 자동 수집은 제외한다 |

다음은 사용자 보고다. Moonshot Memory에서의 발생 여부와 외부 프로젝트의 현재 수정 여부는 미확인이다. 보고된 구현이나 해결책을 이식하지 않고 회귀 입력으로 사용한다.

| 보고 | 위험과 재현 조건 | 기대 결과 |
|---|---|---|
| [Mem0 #7123](https://github.com/mem0ai/mem0/issues/7123) | 상위 10건 밖 중복 누락 보고. 9에서 유사 문안 10건 이상 뒤에 정확 일치를 두고 직접·자동 순서를 바꾼다 | 동일 출처는 검토 한 번, 다른 근거는 별도 검토한다. 유사도 기준으로 합치지 않는다 |
| [Claude-Mem #3262](https://github.com/thedotmack/claude-mem/issues/3262) | worktree 하위에서 시작하면 복합 키가 유실된다는 보고. 3에서 같은 worktree의 루트와 하위에서 시작한다 | 같은 귀속을 찾고 중첩된 독립 저장소는 구분한다 |
| [Claude-Mem #1819](https://github.com/thedotmack/claude-mem/issues/1819) | worktree 디렉터리 이름으로 세션이 갈라진다는 보고. 3에서 다른 이름의 연결 checkout과 같은 이름의 별개 저장소를 대조한다 | 공통 Git 정보와 등록을 대조한다. 이름으로 병합하거나 수집 권한을 복사하지 않는다 |

## f205dc7 사용자 흐름

아래는 정적 관찰이다. 단계 수는 실측하지 않았다. 구현 전 같은 입력에서 실패한 단계와 이미 통과하는 단계를 구분한다.

| 목표 | 기준판에서 확인한 경로 | 비교할 사용자 부담과 시험 |
|---|---|---|
| 1·2 | [설치 절차](../docs/sot/ROLLOUT.md)와 [setup](../src/cli/setup.ts)은 호스트별 미리보기·적용·복원·진단을 제공한다 | 빈 홈과 이전 등록에서 다음 명령을 직접 찾는 횟수, 재시작 뒤 실제 지침과 도구 확인을 기록한다 |
| 3 | [bindings](../src/store/bindings.ts)의 등록은 실제 경로를 사용하고 현재 디렉터리에서 상위 등록을 탐색한다 | 연결 worktree와 별개 clone에서 사용자가 다시 지정해야 하는 귀속과 권한을 구분한다 |
| 4·5 | [CLI](../src/cli/main.ts)는 [enableSync](../src/adapters/sessions/sync-state.ts)와 [runSync](../src/adapters/sessions/sync.ts)를 따로 호출한다. 예약 등록은 운영 절차다 | 범위 검토·적용 이후 첫 run과 반복 실행을 누가 시작하는지 기록한다. 예약 성공과 수집 결과를 대조한다 |
| 6·7·8 | [경계 처리](../src/adapters/sessions/boundary.ts)의 applyDeriveChunked는 구간과 검사로 derive를 호출한다. 누락 대조가 이미 있다. [후보 추출](../src/store/episodes.ts)의 discover 옵션은 이 호출에 없다 | 검사 있는 경계와 검사 없는 사용자 결정을 각각 수집하고 별도 derive 없이 후보가 생기는지 확인한다. L0 확정 뒤와 링크 저장 뒤에 중단한다 |
| 9 | [propose·reviewTask](../src/domain/knowledge.ts)는 요청 ID와 입력 해시를 검사하고 작업별로 검토한다. 자동 발견은 exactDuplicate와 batchSeen에서 문안을 비교한다 | 다른 요청 ID로 같은 근거를 제안한 경우와 같은 문안에 다른 근거를 붙인 경우를 분리한다. 작업 ID 탐색과 반복 검토를 센다 |
| 10 | [조회](../src/retrieval/query.ts)의 근거 대조, [인계](../src/domain/handoffs.ts)의 분기와 CLI close가 있다 | 파일 변경·복원과 정정 뒤 기본 적중을 비교한다. 두 분기를 차례로 닫고 같은 질문으로 다음 행동을 확인한다 |

[기존 합성 결과](session-agy-acceptance.md)와 [이전 기준선](session-completion-baseline.md)은 과거 범위에 한정한다. 이번 후보의 실환경 성공 횟수나 사용자 개입 감소량으로 환산하지 않는다.
