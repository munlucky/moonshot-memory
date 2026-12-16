# Stage 1B · 로컬 의존 파일 감시 실측

2026-12-16 · Windows · Node.js v24.18.0 · [비교 계약](../docs/SOT.md) · [재현 시험](../test/watch-acceptance.test.mjs)

직접 읽는 JSON을 추가로 감시한 뒤 종료 코드가 달라진 7건에서 확장 감시의 `matched` 누락이 1건에서 0건으로 줄었다. 6건은 `changed`, 동적 경로 1건은 `unknown`이었다. `matched`는 저장한 범위의 일치만 뜻한다. 현재 성공 여부는 명령을 다시 실행해 확인해야 한다.

## 측정 방법

각 사례는 독립된 임시 프로젝트와 메모리 홈을 쓴다. 기본 경로는 `main.cjs → fee.cjs → multiply.cjs → rate.json`이다. 진입점은 수량 5에 요율을 적용한 결과가 10이면 0, 다르면 7로 종료한다. JSON을 삭제하면 Node가 모듈을 찾지 못해 1로 종료한다.

동일한 명령과 `--watch main.cjs`로 검사 두 건을 저장한다. 한쪽에만 `--watch-imports`를 준다. 두 ID를 열린 인계에 연결한다. 변경 전후에 Node로 같은 진입점을 독립 실행해 종료 코드를 얻는다. 각 CLI 호출은 새 프로세스다. 변경 후 `read`, `recall`, `resume`에서 두 ID의 원래 관측값과 현재 비교값을 각각 검증했다.

## 기존 측정 · Stage 1B.1 (`dfa262b2`)

| 변경 | 실제 종료 코드 | 명시 감시 | 당시 확장 감시 |
|---|---|---|---|
| JSON 요율 2 → 3 | 0 → 7 | matched | changed |
| 두 단계 아래 함수 결과에 1 추가 | 0 → 7 | matched | changed |
| 하위 함수에 주석 추가 | 0 → 0 | matched | changed |
| 참조하지 않는 JSON 변경 | 0 → 0 | matched | matched |
| 요율 JSON 삭제 | 0 → 1 | matched | changed |
| 요율 변경 후 원본 복원 | 0 → 7 → 0 | matched | matched |
| 변수로 require 경로 전달 후 요율 변경 | 0 → 7 | matched | unknown |
| 하위 함수에서 fee로 순환 참조 후 요율 변경 | 0 → 7 | matched | changed |
| 처음 실패한 요율 3을 2로 수정 | 7 → 0 | matched | changed |
| fs.readFileSync로 읽는 요율 변경 | 0 → 7 | matched | matched |

복원 중간에 `read`로 명시 감시의 matched와 확장 감시의 changed를 확인했다. 집계에는 최종 상태만 넣었다. 처음 실패한 검사는 복구 후에도 세 조회 모두에서 observed가 failed로 유지됐다.

| 지표와 분모 | 명시 감시 | 확장 감시 |
|---|---:|---:|
| 누락 · 종료 코드가 달라졌지만 matched | 7/7 | 1/7 |
| 과잉 신호 · 종료 코드가 같은데 changed | 0/3 | 1/3 |
| 판정 보류 · 전체 중 unknown | 0/10 | 1/10 |

확장 감시가 종료 코드 변화 7건 중 5건을 changed로 판정했다. 나머지 중 동적 경로는 최초 검사부터 `dynamic` 1건으로 저장 범위가 비었다. 직접 파일 읽기는 정적 import에 나타나지 않아 누락됐다. 당시에는 이런 설정 파일을 별도로 `--watch`에 넣어야 했다.

정적 JSON 단독 변경과 하위 함수 변경의 누락은 각각 0/1이다. 무관 파일의 추가 경고는 0/1이며 명시 감시의 예상 비교값 이탈은 0/10이다. 과잉 신호는 주석 변경 1건이다. 파일 바이트가 바뀌었으므로 계약상 changed가 맞다. 한 입력의 종료 코드만으로 주석의 무해성이나 프로그램의 의미상 동등성을 판단할 수 없다.

### 기존 비용과 지원 범위

프로젝트마다 먼저 실행할 모드를 번갈아 정했다. 각 모드 10회의 최초 check에 대해 프로세스 시작부터 명령 실행, 저장, CLI 응답 파싱까지 측정했다. 명시 감시 중앙값은 437 ms(411–479 ms), 확장 감시는 476 ms(434–532 ms)였다. 중앙값 차이는 약 39 ms다. 작은 예제의 단일 실행 결과이며 파서 단독 비용이나 대규모 프로젝트의 지연을 추정하지 않는다.

기본 예제에서 저장한 해시는 1개에서 4개로 늘었다. 확장 감시는 실행 전후에 JS/TS 계열 소스의 상대 문자열 import, re-export, require, import()를 따라가며 JSON에서 멈춘다. 파일 256개, 깊이 32, 파일당 1 MiB, 총 8 MiB, 참조 4,096개가 상한이다. 모호한 로컬 해석이나 불안정한 스냅샷은 unknown으로 남긴다. 내장 모듈과 외부 패키지는 탐색하지 않는다. 패키지처럼 보이는 별칭이나 tsconfig 매핑도 놓칠 수 있다. 기존 기록은 저장된 범위만 비교한다.

### 기존 슬라이스 검증

- `npm.cmd run build` PASS
- `node --test test/watch-acceptance.test.mjs` PASS 1/1, 10쌍, 33.5초
- `npm.cmd run test:package` PASS 1/1, 81.3초. [오프라인 설치 시험](../test/package.mjs)에서 별도 캐시와 설치 경로를 사용했다. 설치 패키지 내부의 `@babel/parser` 7.28.5를 확인했다. 설치본으로 fee.cjs와 rate.json을 저장한 후 JSON만 변경하자 같은 이벤트 ID의 재조회에서 동일한 증거가 matched에서 changed로 바뀌었다.

## 후속 측정 · 직접 JSON 읽기 (`d6f12001` 기반)

같은 10쌍에서 비교값이 바뀐 사례는 filesystem 하나다. `multiply.cjs`가 `require('node:fs').readFileSync('rate.json','utf8')`로 읽는 요율을 2에서 3으로 바꾸자 독립 실행이 0에서 7로 바뀌었다. 확장 감시는 기존 세 소스에 `rate.json`까지 저장했다. 새 프로세스의 `read`, `recall`, `resume` 모두 명시 감시는 matched, 확장 감시는 changed였다.

| 지표 | 명시 감시 | 기존 확장 | 후속 확장 |
|---|---:|---:|---:|
| 종료 코드 변화 중 matched | 7/7 | 1/7 | 0/7 |
| 종료 코드 변화 중 changed | 0/7 | 5/7 | 6/7 |
| 종료 코드 변화 중 unknown | 0/7 | 1/7 | 1/7 |
| 종료 코드 유지 중 changed · 주석 추가 | 0/3 | 1/3 | 1/3 |
| 무관 파일 경고 | 0/1 | 0/1 | 0/1 |

후속 최초 check 10회씩의 중앙값은 명시 감시 405.6 ms(395.3–423.2 ms), 확장 감시 430.7 ms(423.0–457.8 ms)였다. 같은 실행 내 중앙값 차이는 25.1 ms다. 두 시점의 차이로 기능 자체의 비용 변화를 추정할 수 없다.

[실제 CLI 시험](../test/watch-files-cli.test.mjs)에서 소스 옆의 동명 파일만 변경하면 matched가 유지됐다. 작업 디렉터리의 한글·공백 경로를 변경하면 changed, 복원하면 matched였다. 실패한 검사도 원래 종료 코드 7과 failed를 유지했다. 성공·실패 이벤트를 각각 재시도한 뒤 실행 횟수는 총 2회였다. 실행 중 JSON을 바꿨다가 원상 복구한 경우와 보호 경로를 참조한 경우에는 저장 범위가 비고 조회 결과가 unknown이었다.

### 재현과 한계

- `npm.cmd run build` PASS
- `node --test test/watch-acceptance.test.mjs test/watch-files-cli.test.mjs` PASS 4/4, 31.0초
- `npm.cmd run test:package` PASS 1/1, 79.9초. [별도 캐시로 오프라인 설치](../test/package.mjs)한 패키지에서 기존 JSON require 사례와 직접 읽기 사례를 모두 확인했다. 후자는 작업 디렉터리의 요율을 변경하고 복원하자 동일 이벤트가 matched → changed → matched로 바뀌었다. 명령은 한 번만 실행됐다.

첫 시험에서 읽기를 if 또는 삼항식의 조건에 넣자 unknown이 나왔다. 분석기가 조건식 전체를 보수적으로 처리하기 때문이다. 후속 시험은 filesystem 사례처럼 요율을 먼저 읽고 결과를 분기했다. 문자열은 검사 작업 디렉터리가 기준이다. 동적 인자와 `new URL(..., import.meta.url)`은 불완전 처리한다. 실행 중 작업 디렉터리 변경, 래퍼, 런타임 메서드 교체는 놓칠 수 있다. 과거 이벤트 재시도로 저장 범위가 넓어지지 않는다.

### 2026-12-17 · TypeScript import 등호 구문 회귀 검증

`87c130e0`에서는 `import files = require('fs')` 뒤의 `files.readFileSync('rate.json')`을 탐색해도 추가 목록이 비었다. 모듈 참조를 발견한 뒤 선언의 식별자를 기존 읽기 분석에 연결했다. [정적 탐색 시험](../test/watch-files.test.mjs)에서 `fs`와 `node:fs` 모두 작업 디렉터리의 JSON을 추가했다. 동적 인자와 이름 가림은 dynamic, 보호 경로는 blocked로 처리했다. 쓰기 전용 호출은 파일을 추가하지 않았다.

- `npm.cmd run build`, `npm.cmd run typecheck`, `py -3 -B docs/sot/verify.py` PASS
- `node --test test/watch-files.test.mjs` PASS 9/9
- `node --test --test-concurrency=2 test/watch-imports.test.mjs test/check-imports.test.mjs` PASS 15/15. 시스템 임시 폴더에서 EPERM이 발생해 시험 프로세스의 TEMP와 TMP를 작업 트리로 지정했다.
- `node --test test/watch-acceptance.test.mjs test/watch-files-cli.test.mjs` PASS 4/4, 39.5초. 종료 코드 변화 7건에서 확장 감시는 changed 6건, unknown 1건이었다.
- `npm.cmd run test:package` PASS 1/1, 90.2초. CLI와 오프라인 설치 시험은 기존 CommonJS 예제를 실행했다. TypeScript 구문은 정적 탐색에서 검증했다.

### 2026-12-17 · await import로 읽는 JSON

`cf720a5`에서 `const fs = await import('node:fs'); fs.readFileSync('rate.json')`의 추가 목록이 정적 탐색과 실제 CLI 모두 비었다. 수정 후에는 JSON만 바꿔 다시 조회하면 changed가 된다. `const {readFileSync: load} = await import('fs'); load(name)`은 dynamic으로 분류해 저장 범위를 비우고 unknown을 반환한다. 쓰기 전용 호출은 감시 파일을 추가하지 않았다. Promise를 저장하거나 `.then()`으로 전달하는 경우는 추적하지 않는다.

- `node --test --test-concurrency=2 test/watch-files.test.mjs test/watch-files-cli.test.mjs` PASS 14/14
- `node --test --test-concurrency=2 test/watch-imports.test.mjs test/check-imports.test.mjs test/watch-acceptance.test.mjs` PASS 16/16
- `node --test test/watch-acceptance.test.mjs test/watch-files-cli.test.mjs` PASS 5/5. 기존 10개 사례에서 누락 0/7, changed 6/7, unknown 1/7, 주석 경고 1/3, 무관 파일 경고 0/1을 유지했다. 병렬 시험 중 최초 check 중앙값은 명시 감시 707.5 ms, 확장 감시 741.6 ms였다.
- `npm.cmd run test:package` PASS 1/1. 오프라인 설치본은 기존 CommonJS 사례로 확인했다. 동적 import 두 사례는 작업 트리의 빌드 결과로 실행했다.
