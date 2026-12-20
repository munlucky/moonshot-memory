# 실제 저장소 11개에서 기억을 전달하는 방법 비교

[첫 실험](REPORT.ko.md) 3개와 [추가 환경](ENVIRONMENTS.ko.md) 8개를 새로 실행한다. 이전 회차와 합치지 않는다. 총 11개 과제 × 3회 × 3조건이다. 반복별로 과제와 모델이 같은 결과를 짝지어 비교한다.

| 조건 | 모델이 받는 자료 |
|---|---|
| A | 기준 트리와 이슈 |
| C | A에 과거 경험 PR 기록 1개를 승인한 격리 홈과 Moonshot 조회 도구를 추가한다. 수정 전 조회를 요청한다. |
| E | A에 C의 승인 기록으로 사용한 문자열 전체를 직접 넣는다. 기억 서버는 연결하지 않는다. |

E는 이 실험에서 같은 자료의 직접 전달을 뜻한다. 독립 평가자가 고른 최적 근거와는 다르다. C에는 조회 지시와 도구 사용 비용도 포함된다. 응답에 과거 PR 주소가 포함됐다는 사실만으로 전문을 읽었거나 판단에 사용했다고 볼 수 없다.

## 실행

Windows에서 [환경 문서](ENVIRONMENTS.ko.md)의 마지막 검증까지 끝낸 뒤 실행한다. 새로 만든 짧은 작업 경로를 쓴다. 설치본 9132057의 dist/cli/main.js를 $cli로 지정한다. 원본 응답과 작업 폴더는 저장소 밖에 둔다.

~~~powershell
& $python -I prep.py $fe "$work/tasks"
& $python -I prep.py $fe "$work/tasks" --remaining
$all = @('sympy__sympy-16342','django__django-29129','pylint-dev__pylint-6964') + @($ids)
$options = @('--fe',$fe,'--tasks',"$work/tasks",'--out',"$work/runs",'--only',($all -join ','),'--cli',$cli,'--model','sonnet','--repeat','3','--minutes','20','--with-direct')
node run.mjs @options --preflight
node run.mjs @options
node compare.mjs "$work/runs/results.jsonl" 3 ($all -join ',')
~~~

두 번째 node 명령이 모델 사용량을 소비한다. CLI는 restricted 모드로 실행한다. 파일 도구는 Read·Grep·Glob·Edit·Write, C의 기억 도구는 recall·read다. 각 회차에 새 작업 폴더를 사용한다. 동일 과제에서 세 조건이 각 순번에 한 번씩 오도록 순환한다. 같은 설정과 입력으로 중단된 실험만 같은 출력 폴더에서 재개한다. 기존 2조건 실험의 출력 폴더는 재사용하지 않는다.

## 해석

- results의 각 문자열은 A·C·E 순으로 해결 1, 미해결 0, 채점 오류 ?, 누락 -를 표시한다. 미수정은 0이다. 세 결과가 모두 있고 같은 단일 모델 버전으로 채점 가능한 회차만 집계한다. 중복은 거부한다.
- AC는 기억 사용, AE는 직접 전달, EC는 직접 전달 대비 조회의 차이다. 각 쌍에서 순개선은 (오른쪽만 성공 − 왼쪽만 성공) / 유효 회차다. 실패 전환율은 왼쪽만 성공 / 왼쪽 성공이다. 분모가 없으면 미정이다.
- 순개선 구간은 저장소 단위로 10,000회 복원 추출한 2.5%, 97.5% 분위수다. 저장소가 2개 미만일 때 구간을 계산하지 않는다. 표본이 작고 과제당 경험이 하나뿐이므로 결과는 탐색용이다. 다른 모델·장기 이력·경쟁 제품에 대한 우위로 해석하지 않는다.

## 과거 수정 위치를 뺀 후속 비교

첫 실험 중 Caddy와 Matplotlib에서 과거에 수정했던 파일을 선택한 패치가 실패했다. 이 두 과제를 골라 별도 출력 폴더에서 4회씩 새로 비교한다. 사례를 보고 선택했으므로 전체 효과를 추정하는 표본에 더하지 않는다.

- C는 기존 경험 기록을 그대로 승인한다. D는 같은 기록에서 prep.py가 덧붙인 수정 파일과 정의 이름 문단만 제외한다. PR 주소와 이슈 본문은 유지한다. 두 과제의 이전 이슈 본문에는 해당 파일명이 없다. 프롬프트와 도구는 동일하다.
- 각 과제에서 CD와 DC를 두 번씩 실행한다. 주 지표는 C 대비 D의 순개선과 실패 전환이다. 과거 파일 선택과 검사 결과, 실제 위치 문단의 반환 여부도 대조한다. 기록 길이 변화와 모델 변동도 영향을 줄 수 있다.

~~~powershell
$cases = 'caddyserver__caddy-5930,matplotlib__matplotlib-22482'
$study = @('--fe',$fe,'--tasks',"$work/tasks",'--out',"$work/locations",'--only',$cases,'--cli',$cli,'--model','sonnet','--repeat','4','--minutes','20','--location-study')
node run.mjs @study --preflight
node run.mjs @study
node compare.mjs "$work/locations/results.jsonl" 4 $cases
~~~
