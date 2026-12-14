# AGY 세션 수집 합성 인수

B1~B5 기준 3d6bbcbae790592af12a88be820f1b6e84b74a66에 B6 시험을 추가했다. [Phase A 11개 판정](session-agy-sources.md)은 CLI와 앱 각 5개 파일의 정적 관찰이다. CLI 1.5.30과 앱 2.40.0.0은 조사 당시 설치 버전이다. 표본 생성 버전과 기기는 미확인이다. 과거 BLOCKED 및 기준선 94건은 이번 수집 성공 건수에서 제외했다.

## 실제 호스트

| 출처 | 과거 이관 | 지속 수집 | Stop 호출 |
|---|---|---|---|
| agy_cli | NOT_RUN | NOT_RUN | NOT_RUN |
| agy_app | NOT_RUN | NOT_RUN | NOT_RUN |

실홈·원본 로그·실제 설정·서비스를 사용하지 않았다. 실제 재개와 재작성, 분기 관계, 종료·취소·배경 상태, 훅 호출 시점과 화면 일치는 미확인이다. 실제 인수에는 제품별 종료 대화와 대응 화면, 바인딩, 원본 전후 해시, 재시작과 훅 누락 후 대조가 필요하다.

## 합성 회귀

아래 번호는 인계 계약과 현재 시험을 대조하기 위한 보고서 내 번호다. 별도 요청서의 원문 번호와 일치하는지는 확인하지 못했다. 각 링크는 시험명 일부다. 모든 행은 격리 시험에서 PASS했다.

| 구분 | 확인한 동작 | 대표 시험 |
|---|---|---|
| R1 | 경로 없는 cli·app의 기존 보류 및 임의 JSONL 거부 | [stays held across scan](../test/session-adapters.test.mjs) |
| R2 | 제품별 경로만 탐색하고 하드링크와 부모 미확인 분기를 보류 | [AGY discovery](../test/agy-import.test.mjs) |
| R3 | 유일한 사용자 요청만 추출하고 미관찰 조합·중복 태그 거부 | [rejects unobserved rows](../test/agy-parser.test.mjs) |
| R4 | 중간 응답·도구·시스템·사고 내용 제외 | [ignores intermediate text](../test/agy-parser.test.mjs) |
| R5 | 잘림·순서 중복·시간 역전·오류 보류 | [checks order and truncation](../test/agy-parser.test.mjs) |
| R6 | 귀속 누락·매핑 충돌·복수 루트·승인 변경 시 미저장 | [rejects unmapped](../test/agy-import.test.mjs) |
| R7 | 양쪽 출처 미리보기 무쓰기, 원본 불변과 재처리 신규 0건 | [scoped CLI scan](../test/agy-import.test.mjs) |
| R8 | 전체 재읽기, 불명확한 후속 턴·짧아진 사본의 체크포인트 유지 | [full reads, preview](../test/agy-sync.test.mjs) |
| R9 | 선택 설치·비활성화·역순 복원, 다른 훅과 MCP 보존 | [opt-in Stop](../test/agy-stop.test.mjs) |
| R10 | 원본 분리 복구, 반복 본문 보존, 타 프로젝트 격리, 일반·Qwen 조회 | [restores public events](../test/agy-recovery.test.mjs) |
| V1 | 파일 끝·다음 사용자 직전 위치와 DONE만으로 최종 판정 금지 | [no result for unverified finals](../test/agy-parser.test.mjs) |
| V2 | 과거 승인으로 본문 읽기 금지, 다른 출처 유지와 새 digest 필요 | [older approvals block](../test/agy-sync.test.mjs) |
| V3 | 관찰한 사본의 순서와 무관하게 배치와 전체 동기화에서 충돌 차단 | [AGY batch vetoes](../test/agy-import.test.mjs), [full sync vetoes](../test/agy-sync.test.mjs) |
| V4 | Stop은 대상 하나와 저장 사건만 대조, 이후 전체 동기화가 다른 사본 검사 | [Stop reads only](../test/agy-stop.test.mjs) |

[Stop 입력 검사](../test/agy-stop.test.mjs)는 필수 7필드, 취소·오류·후속 실행, 일시정지와 비활성화를 다룬다. 경합과 [저장 후 중단](../test/agy-sync.test.mjs) 뒤 전체 대조에서 중복 저장하지 않았다. Stop 응답은 세션 폐쇄나 검사 통과 근거가 아니다. 미발견 사본까지의 순서 독립성은 보장하지 않는다.

## 출처별 복원 결과

| 합성 출처 | 세션 | L4 재생성 후 L0 | 연결 검사 | 재적용 신규 |
|---|---:|---:|---:|---:|
| agy_cli | 1 | 4 | 1 | 0 |
| agy_app | 1 | 4 | 1 | 0 |

각각 같은 질문과 답을 두 번 반복했다. 승인한 원본 디렉터리와 기존 SQLite 색인을 옮기고 재색인했다. 사건 키·순서·역할·본문과 검사 근거가 연결된 episode 전체가 이전과 일치했다. 검사 명령은 합성 성공을 반환하는 별도 Node 프로세스였다. 작업 범위와 검사 ID를 명시해 연결했다. 자동 귀속이나 자동 검사 생성을 검증한 결과로 해석하지 않는다.

원본이 없는 상태에서 로컬 stdio 서버의 일반 모드와 Qwen 모드로 같은 검사 ID를 조회했다. 두 요약이 일치했고 L0 본문·대화 ID·세션 키가 없었다. 다른 프로젝트에서 세션 키·작업·검사 ID 조회를 거부했다. 원본을 재연결하고 다시 적용한 뒤 파일과 사건이 동일했다.

[합성 매핑](../test/fixtures/agy-scope.mjs)이 외부 검증값을 제공했다. 해시만으로 공개 최종성을 입증할 수 없다. 표본에는 transcript 자체의 귀속 필드가 없었다. 실제 최종성 확인과 매핑 승인이 없으면 자동 수집을 기대할 수 없다. 두 출처 모두 추가 전용 여부는 미검증이며 매번 전체 파일을 읽는다.

## 게이트

| 명령 | 결과 |
|---|---|
| npm run typecheck | PASS |
| npm run build | PASS |
| npm test | PASS 133/133 |
| npm run test:stdio | PASS 2/2 |
| npm run test:package | PASS 1/1 |
| python docs/sot/verify.py | FAIL · AGY 설계 검사 11개 항목과 회귀 참조 14개는 PASS. 이후 격리 Python에 jsonschema가 없어 중단 |

작업 트리 내 임시 홈과 TEMP·TMP를 사용했다. 첫 전체 시험은 Git 소유권 검사로 공유 시험 1건이 실패했다. 격리 홈의 Git 설정에 현재 작업 트리만 safe.directory로 지정한 뒤 공유 시험 2건과 전체 시험이 통과했다. Python 의존성 설치는 네트워크 차단(WinError 10013)으로 실패했다. 기존 스키마·DDL 검사 완료 여부는 NOT_RUN이다.
