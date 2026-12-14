# AGY 세션 수집 합성 인수

B1~B5 기준 3d6bbcbae790592af12a88be820f1b6e84b74a66에 B6 시험을 추가했다. [Phase A 11개 판정](session-agy-sources.md)은 CLI와 앱 각 5개 파일의 정적 관찰이다. CLI 1.5.30과 앱 2.40.0.0은 조사 당시 설치 버전이다. 표본 생성 버전과 기기는 미확인이다. 과거 BLOCKED 및 기준선 94건은 이번 수집 성공 건수에서 제외했다.

## 공개 발화 배치 v2 (2026-12-14)

초기 검증은 `f2055de`에서 진행했다. 당시 사용자 명세 파일과 부록 A~C 원문은 확보하지 못해 Relay 지시와 세 SOT를 기준으로 검증했다. [변경 전 6개 명령](../docs/sot/ROLLOUT.md)의 전체 시험 시간 초과는 별도 기록이다. 아래 B6의 133건과 합산하지 않는다.

| 출처 | 실제 화면 대조 | 수동 수집 | 자정 예약·절전 복귀 |
|---|---|---|---|
| agy_cli | NOT_RUN | NOT_RUN | NOT_RUN |
| agy_app | NOT_RUN | NOT_RUN | NOT_RUN |

초기 v2 격리 시험에서 `node --test test/agy-*.test.mjs test/session-agy.test.mjs` 38건이 통과했다. 임시 경로는 worktree 내부로 지정했다. 실제 홈과 호스트 설정은 변경하지 않았다.

### 패키지 시험 시간 초과 재검증 (2026-12-14, 기준 `aaef511a`)

Host의 `npm run test:package`가 60.111초에 시간 초과했다. 격리 환경의 [패키지 시험](../test/package.mjs)에서도 60초를 초과했다. 아래는 시험 내부에서 임시로 측정한 구간별 경과 시간이다. 제한 뒤 자식 프로세스가 남긴 측정값은 진단에만 사용했다. 변경 전 결과는 TIMEOUT이다.

| 구간 | 변경 전 | 변경 후 |
|---|---|---|
| npm pack과 영수증 생성 | 4.965초 | 4.934초 |
| 해시 거부·오프라인 설치·재설치 검증 | 23.660초 | 22.933초 |
| 설치 CLI 초기화·PATH 복원·Codex 설정 | 3.676초 | 3.496초 |
| Git 표본·순차 바인딩·doctor | 4.858초 | 4.209초 |
| 설치본 기본 stdio | 0.751초 | 0.646초 |
| 6개 프로젝트 이력 CLI와 Qwen 설정 전환 | 20.794초 | 11.761초 |
| Qwen stdio | 0.756초 | 0.790초 |
| 설정 복원·프로젝트 격리·제거·정리 | 3.625초 | 3.236초 |

설치가 가장 길었고, 별도로 첫 프로젝트 이력 시험 9.912초, 나머지 다섯 프로젝트 7.087초, Qwen 설정 3.795초가 직렬로 더해졌다. 공유 바인딩 쓰기를 끝낸 뒤 프로젝트별 이력과 Qwen 설정을 병렬로 실행했다. 각 프로젝트 내부의 명령 순서와 설정 전환 순서를 유지했다. 모든 작업이 끝난 뒤 오류를 확인하고 Qwen stdio에서 첫 프로젝트의 승인 결과를 대조한다. 설치·제거 경로와 검증 항목은 유지했다. 계측한 변경 후 명령 전체는 53.017초에 통과했다.

임시 계측을 제거한 뒤 작업 트리의 `.npm-cache/tmp`를 TEMP·TMP로 지정하고 npm 오프라인 모드로 검증했다. 명령마다 60초 제한을 유지했다.

| 명령 | 격리 검증 | 소요 시간 |
|---|---|---|
| `npm.cmd run typecheck` | PASS | 0.813초 |
| `npm.cmd run build` | PASS | 0.878초 |
| `npm.cmd test` | PASS 156/156 | 51.081초 |
| `npm.cmd run test:stdio` | PASS 2/2 | 31.759초 |
| `npm.cmd run test:package` | PASS 1/1 | 46.161초 |
| `py -3 -B docs/sot/verify.py` | PASS | 0.301초 |

위 결과는 worker 측정값이다. Host 최종 판정은 별도다. 실홈 수집, 실제 화면 대조·설치·예약·절전 복귀, main 반영과 push는 NOT_RUN이다.

### 부록 A 2-A 공개 응답의 메타데이터 차단 (2026-12-14, 기준 `af34ca90`)

수정 전에는 양 출처 모두 사용자 요청과 메타데이터가 섞인 공개 응답을 동기화하면 2건이 저장됐고 두 번째 L0 본문에 합성 표식이 남았다. C17의 기존 대화 갱신 시험도 두 출처 모두 보류 0건으로 실패했다.

수정 후에는 추출한 요청과 공개 응답에 같은 본문 검사를 적용한다. C8에서 scan·import·batch·sync가 모두 `INVALID_ROW`로 보류했다. C17은 기존 2사건 뒤에 정상 요청과 태그가 섞인 응답을 추가했다. 양쪽 태그가 모두 있는 경우, 여는 태그만 있는 경우, 닫는 태그만 있는 경우 모두 신규 0건이었다. 기존 L0 파일 내용과 조회 사건, 체크포인트는 그대로였다. 태그가 도구 호출 행에만 남고 공개 응답이 정상인 입력으로 재실행하자 2건만 추가됐다. L0에 태그와 표식은 없었고 재실행 신규는 0건이었다. 파서와 네 경로를 포함한 집중 시험 6건이 통과했다.

이 검증은 새 저장과 갱신에 대한 것이다. 과거에 저장한 실데이터의 조사·정정은 수행하지 않았다.

격리 작업 트리의 `.npm-cache/tmp`를 TEMP·TMP로 사용했다. npm은 오프라인으로 실행했다. 아래는 메타데이터 차단 후 명령별 60초 제한으로 다시 검증한 결과다.

| 명령 | 결과 | 소요 시간 |
|---|---|---|
| `npm.cmd run typecheck` | PASS | 0.746초 |
| `npm.cmd run build` | PASS | 0.784초 |
| `npm.cmd test` | PASS 156/156 | 55.927초 |
| `npm.cmd run test:stdio` | PASS 2/2 | 34.127초 |
| `npm.cmd run test:package` | PASS 1/1 | 53.092초 |
| `py -3 -B docs/sot/verify.py` | PASS · Phase A 11항목, AGY 17개와 공통 17개 참조 | 0.331초 |

실홈 열람·수집, 실제 화면 대조, 호스트 설정 변경, 실제 예약·절전 복귀, 실설치, main 반영과 push는 NOT_RUN이다.

### 최종 명세 대조 (2026-12-14, 기준 `a5933df` 및 아래 보완)

사용자가 Relay로 전달한 `four-host-session-batch-final.md` 본문 1~5절, 부록 A~C와 추가 답변을 원문으로 대조했다. 기준 main은 `14f9f3a`로 일치했다. C·R·V 번호는 이 보고서의 시험 번호다. 아래 원문 미확보 기록은 전달 전 각 시점에만 해당한다.

- 본문과 공통 인수표는 C1~C6, C11, C14 및 [프로젝트별 예약·업그레이드 절차](../docs/sot/ROLLOUT.md)에 대응한다. C1에서 미등록 루트는 UNBOUND로 거부했다. 재실행과 추가분 반영 뒤 검사·후보를 포함한 문서 ID·종류·해시 및 에피소드 ID 집합은 그대로였다.
- 부록 A의 1-A는 R1~R2, R6, R9, C9에 대응한다. 2-A는 C7~C8, C12~C13, R3~R5에 대응한다. C8에서 공개 행 순번 중복·역전, 시각 역전 및 사용자 없는 파일도 네 경로에서 보류하고 확정 위치를 유지했다. 3-A는 C10, V1, V4에 대응한다. C10에서 새 프로세스로 L4를 재색인한 뒤 종료 힌트 없이 유휴 전후를 비교했다.
- 부록 B의 구 승인·귀속·안전 경로·사본·복구는 C3~C4, C7, C9, C11, R2, R6~R10, V2~V3 및 C15로 확인했다. C11의 구 승인 상태를 격리 홈에 복제해 실제 CLI 쓰기를 실행했다. AGY 두 출처를 재승인 전까지 읽지 않고 나머지 3세션 6사건만 저장했다. 재실행 신규는 0건이었다.
- 부록 C의 추가 대조는 C7~C16에 포함했다. 특히 C16은 출처별로 세 저장 경로에 각각 다른 임시 홈을 사용했다. 동일 표본에 빈 잘림 배열과 비공개 혼합 행을 포함했다. scan 직후 바인딩만 남았고 각 저장 경로에서 같은 요청·진행 설명·성공 주장을 순서대로 저장했다. 재적용 신규 사건, 검사 근거, 경험, 후보는 모두 0건이었다.

빈 `conversations` 배열을 구 미지원 출처로 판정하던 문제는 양 출처에서 재현했다. 키 존재 여부로 구 범위를 구분하도록 수정한 뒤 두 시험이 통과했다. 빈 배열에서는 본문 읽기 0바이트, 저장 0건, PROJECT_UNKNOWN 보류 1건이었다.

#### 부록 C 최종 검증

Windows, Node 24.18.0에서 TEMP·TMP를 작업 트리의 `.npm-cache/tmp`로 지정했다. npm은 오프라인으로 실행했다. [변경 전 격리 재검사](../docs/sot/ROLLOUT.md)와 이번 검증 모두 명령마다 60초를 적용했다.

| 명령 | 변경 전 `14f9f3a` | 최종 | 최종 소요 시간 |
|---|---|---|---|
| `npm.cmd run typecheck` | PASS | PASS | 0.728초 |
| `npm.cmd run build` | PASS | PASS | 0.743초 |
| `npm.cmd test` | TIMEOUT | PASS 154/154 | 51.628초 |
| `npm.cmd run test:stdio` | PASS 2/2 | PASS 2/2 | 32.926초 |
| `npm.cmd run test:package` | PASS 1/1 | PASS 1/1 | 54.258초 |
| `py -3 -B docs/sot/verify.py` | PASS | PASS · Phase A 11항목, AGY 17개와 공통 16개 참조 | 0.303초 |

실홈 열람·이관과 실제 화면 대조, 호스트 설정 변경, Windows 예약 등록·자정 기동·절전 복귀, 실제 설치·배포, 위키 승인, main 반영과 push는 NOT_RUN이다. 패키지 설치 시험은 임시 홈에서만 실행했다.

### 재개 후 검증 (2026-12-14, 기준 `a3e4400` 및 인수 시험 보강)

이때는 Relay 작업 계약과 추가 지시, 세 SOT로 C1~C14를 대조했다. 당시에는 사용자 답변과 명세 전문이 전달되기 전이었다.

두 출처의 [동기화 시험](../test/agy-acceptance.test.mjs) 10건이 통과했다. C13에서는 도구 호출·SYSTEM_MESSAGE·CHECKPOINT·GENERIC에 각각 DONE·RUNNING·ERROR와 잘림·오류 필드를 넣었다. 각 출처에서 비공개 12행을 제외하고 사용자 요청 1건과 공개 응답 3건만 순서대로 저장했다. 두 번 모두 전체 바이트를 읽었고 보류는 0건, 재실행 신규는 0건이었다.

C8에서는 사용자와 응답 양쪽의 ERROR·RUNNING, DONE의 error·잘림, 잘못된 요청 태그를 각각 확인했다. 미완성 JSON과 개행 없는 마지막 행은 모두 `AGY_INCOMPLETE_TURN`으로 보류했다. scan·import·batch·sync의 보류 사유가 일치했다. 정상 추가분도 함께 보류했고 기존 사건과 체크포인트는 바뀌지 않았다.

[변경 전 검증](../docs/sot/ROLLOUT.md)과 같은 Windows·Node 24.18.0에서 TEMP·TMP는 작업 트리의 `.npm-cache/tmp`로 지정했다. npm은 오프라인으로 실행했다. 명령별 제한은 60초다. 집중 시험 10건은 전체 시험에 포함된다.

| 명령 | 결과 | 소요 시간 |
|---|---|---|
| `npm.cmd run typecheck` | PASS | 1.211초 |
| `npm.cmd run build` | PASS | 0.858초 |
| `npm.cmd test` | PASS 146/146 | 56.577초 |
| `npm.cmd run test:stdio` | PASS 2/2 | 35.611초 |
| `npm.cmd run test:package` | PASS 1/1 | 56.333초 |
| `py -3 -B docs/sot/verify.py` | PASS · Phase A 11항목, AGY 17개와 공통 14개 참조 | 0.329초 |

실홈 수집, 실제 화면 대조, Windows 예약 등록·실행 및 절전 복귀는 NOT_RUN이다.

### 명세 대조 결과 (2026-12-14, 기준 `dcead76`)

당시 Relay 지시와 [수집 계약](../docs/SOT.md), [출처별 계약](../docs/sot/CLIENTS.md), [운영 절차](../docs/sot/ROLLOUT.md)를 아래 시험과 대조했다. 이 시점에는 명세 전문을 받기 전이라 전달된 요구사항만 대조했다. C·R·V 번호는 이 보고서의 근거 번호다.

| 대조 범위 | 확인 결과 | 근거 |
|---|---|---|
| 수동 기본과 선택 예약 | 수집 승인만으로 예약을 만들지 않는다. 같은 등록 루트에서 같은 명령을 한 번 호출한다. 예약에 동의하면 누락분은 다음 실행 가능 시 한 번 보충하고 강제 절전 해제는 끈다. | C1, C14 및 운영 절차. Windows 실예약은 NOT_RUN |
| 승인과 접근 | 대화별 v2 재승인, 구 승인 격리, 미매핑 본문 미열람, 사본·경로 검사와 기존 Hook 명령 거부 | C9, C11, C14, R2, R6, R9, V2~V6 |
| 공개 발화와 비공개 행 | 공개 행은 DONE만 저장한다. 비공개 4종은 DONE·ERROR·RUNNING을 허용하고 순서 검사 후 제외한다. 공개 행 오류와 미완성 끝줄은 전체 보류한다. | C7~C8, C12~C13, R3~R5, V7 |
| 복구·경계와 재실행 | AGY 전체 재대조, 동일 입력 신규 0건, 중단·경합·재색인, 독립 근거가 있는 전환과 유휴 경계, 자정 전후 발화 보존 | C2~C7, C10, C13~C14, R8, R10 |

### 네 호스트 공통 인수표 (2026-12-14)

초기 C1~C6의 기준은 `0242e83`이다. 임시 프로젝트와 데이터 홈에서 설치 진입점과 같은 빌드 CLI를 별도 프로세스로 호출했다. Windows 작업 등록 없이 예약에 사용할 명령을 한 번 더 실행했다. [운영 절차](../docs/sot/ROLLOUT.md)의 실제 예약 등록·실행, 누락 실행과 절전 복귀, 실홈 수집 및 화면 대조는 모두 NOT_RUN이다. 당시 부록 C 전체 대조는 보류했다.

| 구분 | 합성 자료로 확인한 결과 | 대표 시험 |
|---|---|---|
| C1 | 네 호스트의 승인과 실행 분리, 서로 다른 프로젝트 격리, 같은 명령 재실행과 파생 기록 불변 | [four hosts share a one-shot CLI run](../test/four-host-session.test.mjs) |
| C2 | 범위 변경·재승인, 미완료 입력, 일시정지와 해제 뒤 쓰기 차단 | [opt-in continuous sync](../test/session-adapters.test.mjs) |
| C3 | 동시 실행과 읽기 도중 중지 시 이전 상태 덮어쓰기 차단 | [concurrent runs fail closed](../test/agy-sync.test.mjs) |
| C4 | AGY 저장 직후 중단해도 재실행에서 신규 0건 | [restart reconciles committed L0](../test/agy-sync.test.mjs) |
| C5 | 누락된 경계와 L0·L2 중단 복구, 추가분만 한 번 반영 | [fault-injection recovery](../test/session-adapters.test.mjs) |
| C6 | 전환·종료·유휴 경계와 명시적인 근거 연결 | [host-aware task boundaries](../test/session-adapters.test.mjs) |

Codex·Claude·Qwen 일반 JSONL 각 1개와 AGY CLI·앱의 동일 대화 사본 2개를 사용했다. 최초 실행은 1회에 4세션 8사건을 저장했고 Codex의 실제 합성 검사 1건에 연결한 경험 1개를 만들었다. 재실행은 일반 파일 3개를 건너뛰고 AGY 사본 2개를 전체 재대조했다. 신규 사건과 신규 파생은 각각 0건이었다. 앱 범위를 제외하고 재승인한 뒤 CLI 대화에 추가한 2사건은 일시정지 동안 저장되지 않았고 재개 후 한 번만 저장됐다. 입력 파일과 기존 경험이 보존됐다.

### 공개·비공개 행과 대화별 승인 재검증 (2026-12-14)

`0a011d3` 기준으로 전달된 추가 지시를 반영했다. 아래 C7~C11은 이 보고서의 시험 번호다. 당시에는 전달된 지시만 대조했다. 변경 전 새 기대값으로 파서·동기화 시험 16개 중 4개가 실패했다. 두 출처 모두 비공개 행을 거부하고 미완성 끝줄을 부분 처리했다. 변경 후 같은 16개와 확장한 격리 시험 묶음 47개가 각각 통과했다. 두 집계는 중복되므로 합산하지 않는다.

| 구분 | 합성 자료로 확인한 결과 | 대표 시험 |
|---|---|---|
| C7 | CLI·앱 각각 최초 승인 후 10턴 추가, 요청당 응답 2개, 프로세스 재시작과 원본 없는 L4 복구 | [ten appended turns after one approval](../test/agy-acceptance.test.mjs) |
| C8 | scan·import·batch·sync의 공개 발화와 보류 판정 일치, 오류·끝줄 보류 시 기존 L0와 체크포인트 불변 | [scan import batch and sync agree](../test/agy-acceptance.test.mjs) |
| C9 | 새 대화 본문 미열람과 PROJECT_UNKNOWN, 매핑 추가와 재승인 후 신규분 한 번 저장 | [unmapped conversation stays unread](../test/agy-acceptance.test.mjs) |
| C10 | 독립 검사 없는 구간은 L0에만 보존, 검사 있는 구간은 switch·idle로 한 번 파생, 자동 end 없음 | [switch and idle need independent evidence](../test/agy-acceptance.test.mjs) |
| C11 | 구 AGY 해시가 섞인 CLI 미리보기에서 두 AGY 출처 읽기 0바이트, 다른 세 호스트 6사건 유지 | [four hosts share a one-shot CLI run](../test/four-host-session.test.mjs) |

각 AGY 출처는 별도 임시 홈에서 첫 요청과 중간·후속 응답 3사건을 저장했다. 이어 10회 동기화마다 같은 승인으로 3사건씩 추가했다. 비공개 행은 순서 검사 후 제외했다. 원본과 색인을 분리하고 새 CLI 프로세스로 재색인한 결과 1세션·33사건의 역할·순서·본문·사건 키가 일치했다. 원본 복원 후 신규는 0건이었다. 실홈·실제 호스트 화면·예약·절전 복귀는 NOT_RUN이다.

### 비공개 상태와 자정 보충 실행 (C12~C14 기준 `dcead76`, C15~C16 기준 `a5933df`에 보완)

| 구분 | 합성 자료로 확인한 결과 | 대표 시험 |
|---|---|---|
| C12 | CLI·앱의 도구 호출, SYSTEM_MESSAGE, CHECKPOINT, GENERIC 각 3상태와 순서 검사. 공개 행의 ERROR·RUNNING은 거부 | [accepts private DONE ERROR RUNNING](../test/agy-parser.test.mjs) |
| C13 | 두 출처 각각 사용자 1행과 공개 응답 3행을 한 번에 4사건으로 저장하고 재실행 신규 0건 | [one request and three public replies](../test/agy-acceptance.test.mjs) |
| C14 | 독립 홈 간 수동·예약용 명령의 사건·보류 일치, 자정 전후와 이틀 누락분 보충, 기존 세 호스트와 미매핑 AGY 혼합 수집 및 재승인 | [manual and midnight CLI runs](../test/midnight-session.test.mjs) |
| C15 | 구 범위의 매핑 키 누락과 빈 배열을 구분하고 양쪽 모두 본문 접근 차단 | [distinguishes missing and empty conversation lists](../test/agy-acceptance.test.mjs) |
| C16 | 독립 홈의 scan 무쓰기와 import·batch·sync 공개 발화 일치, 성공 주장에 따른 자동 검사 생성 0건 | [isolated public sequence via](../test/agy-acceptance.test.mjs) |
| C17 | 공개 응답의 메타데이터 보류, 기존 L0·체크포인트 유지, 정상 입력 복구와 재실행 | [holds embedded metadata before L0 writes](../test/agy-acceptance.test.mjs) |

수정 전에는 GENERIC 외 비공개 행에 DONE을 강제해 C12가 CLI와 앱에서 모두 INVALID_ROW로 실패했다. 수정 후 양쪽 모두 통과했다. 실제 관찰된 제품 상태 조합은 Phase A 기록에 그대로 둔다.

C14는 같은 프로젝트 바인딩만 복사하고 승인·저장소·색인·체크포인트는 홈별로 따로 만들었다. 두 홈에서 같은 빌드와 인수, 작업 디렉터리로 `session sync run`을 실행했다. 세 호스트 6사건과 승인한 AGY 사용자 1사건을 저장했다. AGY 미매핑 대화는 양쪽 모두 PROJECT_UNKNOWN으로 보류했고 읽은 바이트는 승인 파일 합계와 같았다. 한국 시각 자정 2초 전부터 이틀 뒤까지의 합성 입력을 사용했다. 중간 실행 없이 한 번 보충해 공개 응답 3건을 추가했다. 재실행 신규는 0건이다. 미매핑 대화를 추가 승인한 뒤 2건만 저장했고 다시 실행하면 신규 0건이었다.

홈별 수집 시각과 그 시각을 포함하는 구간 해시는 독립적으로 검증했다. 두 홈의 사건 키·원본 시각·역할·본문·순서 등 나머지 필드와 보류 출처·세션·사유는 일치했다. 실제 시간을 변경하거나 스케줄러를 호출하지 않았다. 실홈·화면 대조·실예약·절전 복귀는 NOT_RUN이다.

### 추가 지시 반영 후 로컬 검증 (자정 보완 이전)

Windows, Node 24.18.0에서 TEMP와 TMP를 worktree 내부 `.npm-cache/tmp`로 지정했다. 각 명령의 제한은 60초다. 기존 133개와 추가 인수 8개가 모두 통과했다. 실패·취소·건너뜀은 0건이다.

| 명령 | 결과 | 소요 시간 |
|---|---|---|
| `npm.cmd run typecheck` | PASS | 0.805초 |
| `npm.cmd run build` | PASS | 0.825초 |
| `npm.cmd test` | PASS 141/141 | 55.047초 |
| `npm.cmd run test:stdio` | PASS 2/2 | 34.860초 |
| `npm.cmd run test:package` | PASS 1/1 | 56.009초 |
| `py -3 -B docs/sot/verify.py` | PASS · Phase A 11항목, AGY 17개와 공통 11개 참조 | 0.341초 |

### 실행 시간 재검증 (2026-12-14, 추가 지시 이전)

`4f024ba`의 Relay 실행은 60.110초에 중단됐다. 같은 worktree에서 TEMP와 TMP를 `.npm-cache/tmp`로 지정하고 기존 `pretest` 빌드, CLI 자식 프로세스, 133개 시험과 명령별 60초 제한을 유지했다. 시간 초과 후의 측정값은 병목 진단용이다.

1. 프로젝트 시험 11개와 설정 시험 4개를 파일별로 분산했다. 133개 모두 통과했지만 70.355초가 걸렸다. 한 파일에서 순서대로 실행한 Git 공유 시험 두 개만 27.312초와 32.065초였다. 세션 파일의 격리 리허설과 교차 호스트 시험도 각각 21.159초와 18.574초였다.
2. [개인 원격](../test/git-remote.test.mjs), [격리 리허설](../test/session-rollout.test.mjs), [교차 호스트](../test/session-cross-host.test.mjs), [단건 이관](../test/session-import.test.mjs)을 별도 파일로 분리했다. 첫 실행은 55.992초에 131개가 통과했다. 이관 파일의 `syncSource` 가져오기가 누락된 AGY 시험 두 개는 가져오기를 복원한 뒤 개별 재검사에서 통과했다.
3. [프로젝트](../test/fixtures/project.mjs), [호스트 설정](../test/fixtures/setup.mjs), [세션 어댑터](../test/fixtures/session-adapters.mjs)의 공통 준비 코드를 재사용한다. `4f024ba`와 시험 본문, 호스트별 구성과 입력을 대조했다. 동시 쓰기, 잠금, 복구와 재실행의 시험 내부 순서는 변경하지 않았다.

최종 로컬 재검사에서는 아래 여섯 명령이 각각 60초 안에 통과했다. 전체 시험의 실패·취소·건너뜀은 모두 0건이다. 별도 Relay 판정과 원문 대조, 실환경 인수는 이 결과에 포함하지 않는다.

| 명령 | 결과 | 소요 시간 |
|---|---|---|
| `npm.cmd run typecheck` | PASS | 0.785초 |
| `npm.cmd run build` | PASS | 0.827초 |
| `npm.cmd test` | PASS 133/133 | 56.161초 |
| `npm.cmd run test:stdio` | PASS 2/2 | 35.067초 |
| `npm.cmd run test:package` | PASS 1/1 | 56.559초 |
| `py -3 -B docs/sot/verify.py` | PASS · Phase A 11항목, AGY 17개와 공통 6개 참조 | 0.324초 |

### 분산 전 구현 검증 (2026-12-14)

Windows와 Node 24.18.0에서 명령별 제한은 60초다. 아래는 TEMP·TMP를 worktree 내부로 지정한 결과다. [초기 기본 환경](../docs/sot/ROLLOUT.md)의 임시 폴더 생성 실패와 패키지 시간 초과는 그대로 보존한다.

| 명령 | 변경 전 `14f9f3a` | 변경 후 |
|---|---|---|
| `npm.cmd run typecheck` | PASS | PASS 0.792초 |
| `npm.cmd run build` | PASS | PASS 0.829초 |
| `npm.cmd test` | TIMEOUT | TIMEOUT · 62.783초에 133/133 통과 |
| `npm.cmd run test:stdio` | PASS 2/2 | PASS 2/2 · 35.008초 |
| `npm.cmd run test:package` | PASS 1/1 | PASS 1/1 · 56.303초 |
| `py -3 -B docs/sot/verify.py` | PASS | PASS · Phase A 11항목, AGY 17개와 공통 6개 참조 |

전체 시험은 60초 시점에 시간 초과를 기록하고 진단을 위해 종료까지 관찰했다. 실패·취소·건너뜀은 모두 0건이다. 별도 프로세스에서 로컬 `NODE_COMPILE_CACHE`를 지정한 재시험도 60초에 중단됐다. 원인은 확정하지 않았다. 제한 내 통과한 명령은 6개 중 5개다. 당시에는 전체 게이트와 부록 대조를 완료하지 못했다.

## B6 당시 실제 호스트

| 출처 | 과거 이관 | 지속 수집 | Stop 호출 |
|---|---|---|---|
| agy_cli | NOT_RUN | NOT_RUN | NOT_RUN |
| agy_app | NOT_RUN | NOT_RUN | NOT_RUN |

실홈·원본 로그·실제 설정·서비스를 사용하지 않았다. 실제 재개와 재작성, 분기 관계, 종료·취소·배경 상태, 훅 호출 시점과 화면 일치는 미확인이다. 실제 인수에는 제품별 종료 대화와 대응 화면, 바인딩, 원본 전후 해시, 재시작과 훅 누락 후 대조가 필요하다.

## v2 합성 회귀

번호는 이 보고서의 시험 분류다. R1은 공통 어댑터 시험이고 나머지는 AGY 시험이다.

| 구분 | 확인한 동작 | 대표 시험 |
|---|---|---|
| R1 | 경로 없는 cli·app의 기존 보류 및 임의 JSONL 거부 | [stays held across scan](../test/session-import.test.mjs) |
| R2 | 제품별 경로만 탐색하고 하드링크와 부모 미확인 분기를 보류 | [AGY discovery](../test/agy-import.test.mjs) |
| R3 | 유일한 사용자 요청만 추출하고 미관찰 조합·중복 태그 거부 | [rejects unobserved rows](../test/agy-parser.test.mjs) |
| R4 | 중간 공개 응답 보존, 도구·시스템·사고 내용 제외 | [keeps intermediate text](../test/agy-parser.test.mjs) |
| R5 | 비공개 행의 잘림·오류·도구 혼합 본문 제외, 순서 중복·시간 역전 보류 | [checks order before excluding](../test/agy-parser.test.mjs) |
| R6 | 귀속 누락·매핑 충돌·범위·승인 변경 시 미저장 | [rejects unmapped](../test/agy-import.test.mjs) |
| R7 | 양쪽 출처 미리보기 무쓰기, 원본 불변과 재처리 신규 0건 | [scoped CLI scan](../test/agy-import.test.mjs) |
| R8 | 전체 재읽기, 미완성 줄·짧아진 사본의 체크포인트 유지 | [full reads, preview](../test/agy-sync.test.mjs) |
| R9 | 제거한 명령 거부, 호스트 설정 보존 | [retired hook commands](../test/agy-batch.test.mjs) |
| R10 | 원본 분리 복구, 반복 본문 보존, 타 프로젝트 격리, 일반·Qwen 조회 | [restores public events](../test/agy-recovery.test.mjs) |
| V1 | 파일 끝·다음 사용자 직전 위치와 DONE만으로 최종 판정 금지 | [saves unpaired public utterances](../test/agy-parser.test.mjs) |
| V2 | 과거 승인으로 본문 읽기 금지, 다른 출처 유지와 새 digest 필요 | [older approvals block](../test/agy-sync.test.mjs) |
| V3 | 관찰한 사본의 순서와 무관하게 배치와 전체 동기화에서 충돌 차단 | [AGY batch vetoes](../test/agy-import.test.mjs), [full sync vetoes](../test/agy-sync.test.mjs) |
| V4 | 단건·배치·동기화 저장과 종료 분리, 힌트 없는 복구 | [open public sequence](../test/agy-batch.test.mjs) |
| V5 | 구 스키마·지원 해시 호환 판독과 본문 0바이트, 재승인 | [v1 mapping never grants](../test/agy-batch.test.mjs) |
| V6 | 링크 및 데이터 홈 내부 파일 거부 | [AGY rejects linked](../test/agy-import.test.mjs) |
| V7 | 뒤늦은 잘못된 행이 있으면 전체 파일 보류 | [AGY holds the entire file](../test/agy-import.test.mjs) |

## B6 당시 출처별 복원 결과와 게이트

당시 선택 설치·복원과 단건 Stop의 필수 7필드, 취소·오류·후속 실행, 일시정지와 비활성화를 시험했다. 이후 v2에서 해당 경로를 제거했다. [저장 후 중단](../test/agy-sync.test.mjs)과 경합 복구는 전체 동기화에서 계속 시험한다.

| 합성 출처 | 세션 | L4 재생성 후 L0 | 연결 검사 | 재적용 신규 |
|---|---:|---:|---:|---:|
| agy_cli | 1 | 4 | 1 | 0 |
| agy_app | 1 | 4 | 1 | 0 |

각각 같은 질문과 답을 두 번 반복했다. 승인한 원본 디렉터리와 기존 SQLite 색인을 옮기고 재색인했다. 사건 키·순서·역할·본문과 검사 근거가 연결된 episode 전체가 이전과 일치했다. 검사 명령은 합성 성공을 반환하는 별도 Node 프로세스였다. 작업 범위와 검사 ID를 명시해 연결했다. 자동 귀속이나 자동 검사 생성을 검증한 결과로 해석하지 않는다.

원본이 없는 상태에서 로컬 stdio 서버의 일반 모드와 Qwen 모드로 같은 검사 ID를 조회했다. 두 요약이 일치했고 L0 본문·대화 ID·세션 키가 없었다. 다른 프로젝트에서 세션 키·작업·검사 ID 조회를 거부했다. 원본을 재연결하고 다시 적용한 뒤 파일과 사건이 동일했다.

B6 당시 합성 매핑이 외부 검증값을 제공했다. 해시만으로 공개 최종성을 입증할 수 없다. 표본에는 transcript 자체의 귀속 필드가 없었다. 실제 최종성 확인과 매핑 승인이 없으면 자동 수집을 기대할 수 없다. 두 출처 모두 추가 전용 여부는 미검증이며 매번 전체 파일을 읽는다.

### B6 당시 게이트

| 명령 | 결과 |
|---|---|
| npm run typecheck | PASS |
| npm run build | PASS |
| npm test | PASS 133/133 |
| npm run test:stdio | PASS 2/2 |
| npm run test:package | PASS 1/1 |
| python docs/sot/verify.py | FAIL · AGY 설계 검사 11개 항목과 회귀 참조 14개는 PASS. 이후 격리 Python에 jsonschema가 없어 중단 |

작업 트리 내 임시 홈과 TEMP·TMP를 사용했다. 첫 전체 시험은 Git 소유권 검사로 공유 시험 1건이 실패했다. 격리 홈의 Git 설정에 현재 작업 트리만 safe.directory로 지정한 뒤 공유 시험 2건과 전체 시험이 통과했다. Python 의존성 설치는 네트워크 차단(WinError 10013)으로 실패했다. 기존 스키마·DDL 검사 완료 여부는 NOT_RUN이다.
