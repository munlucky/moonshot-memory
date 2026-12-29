# 명령 안내

[English](COMMANDS.md) | **한국어**

처음이라면 [소개와 설치](README.ko.md)부터 본다. 이 문서는 `moonmem`의 전체 명령과 세부 동작을 설명한다. 평소에는 대부분 필요 없다.

## 지원 운영체제

| 운영체제 | 지원 상태 | 비고 |
|---|---|---|
| Windows | 지원 | PowerShell 7, Node.js 24 환경에서 검증. Windows 작업 스케줄러 기반 매일 자정(00:00) 자동 동기화 예약 및 `scripts/moonmem-path.ps1` PATH 활성화·복원 지원 |
| macOS | 시험 통과 | GitHub Actions에서 단위, 설치 패키지, MCP 연결 시험을 통과했다. 실제 에이전트와 연결한 사용은 아직 확인하지 않았다. 자정 예약은 없고 세션을 시작할 때 수집한다 |
| Linux | 시험 통과 | GitHub Actions에서 단위, 설치 패키지, MCP 연결 시험을 통과했다. 실제 에이전트와 연결한 사용은 아직 확인하지 않았다. 자정 예약은 없고 세션을 시작할 때 수집한다 |

## 설치와 시작

```text
moonmem install
```

감지한 에이전트와 바뀔 파일, 읽을 세션 폴더를 확인하고 한 번 동의한다. Codex는 `/hooks`에서 SessionStart 훅을 한 번 승인한다. 충돌한 에이전트는 건너뛴다. 문제를 해결한 뒤 같은 명령을 다시 실행해도 된다.

현재 Git 프로젝트를 등록한다. 다른 Git 프로젝트도 Codex, Claude Code, Qwen Code, Antigravity에서 세션을 시작하면 자동으로 등록한다. 세션이 조용해지면 뒤에서 그 대화를 읽어 배우고, 약 하루 한 번 빠진 대화를 모은다. Claude 대화는 Claude로만, Codex 대화는 Codex로만 보내며 내 사용량에서 차감된다. Qwen은 로컬에만 저장한다. AGY는 대화별 승인이 필요하다.

- `moonmem auto status`로 동의와 제외 목록을 본다. `moonmem auto off`로 자동 등록과 백그라운드 실행을 끈다.
- `moonmem auto exclude <폴더>`로 하위 폴더까지 제외한다. `moonmem auto include <폴더>`는 제외로 멈춘 수집만 재개한다.
- `moonmem uninstall`로 설정을 제거한다. 기억과 세션은 `~/.moonshot-memory` 또는 지정한 `MOONSHOT_MEMORY_HOME`에 남는다.

설치와 제거 모두 `--dry-run`으로 미리 보고 `--json`으로 결과를 받을 수 있다. 터미널 없이 적용하려면 `--yes`를 붙인다.

### 실행 파일 준비와 개발 예시

[버전별 패키지 설치](sot/ROLLOUT.md) 후 `moonmem`을 PATH에 넣는다. Windows에서는 `moonmem.cmd`를 쓴다. 개발용 패키지는 소스 루트에서 `npm ci`, `npm run build`, `npm pack` 순서로 만든다. 별도 폴더에서 `npm install --offline --no-audit <tgz의 절대 경로>`로 설치한다. 실행 파일은 `node_modules/.bin/moonmem`이다.

[라이프사이클 검증 결과](../research/lifecycle-acceptance.ko.md)에서 실환경 미검증 항목을 확인할 수 있다.

```text
moonmem doctor
moonmem check --task T1 --watch cache.cjs -- node test.cjs
moonmem resume --task T1
```

검사 예시는 cache.cjs와 test.cjs가 있는 프로젝트용이다. check는 명령 종료 코드를 반환한다. 인계는 별도로 memory_handoff로 작성한다. 과거 실행 결과는 observed, 현재 감시 파일과의 비교는 comparison이다. matched는 재실행 결과를 뜻하지 않는다.

### 로컬 의존 파일도 감시하기

```text
moonmem check --task T1 --watch fee.cjs --watch-imports -- node test.cjs
```

`fee.cjs`에서 `require('./rate.json')`을 사용하면 요율 파일까지 함께 기록한다. 이후 요율만 바뀌어도 비교 결과가 `changed`가 된다. 기본 모드에서는 명시한 파일만 비교한다. `--watch-imports`는 check 전용이며 현재 디렉터리 기준 `--watch`가 하나 이상 필요하다. 예시의 `test.cjs`도 감시하려면 `--watch test.cjs`를 추가한다.

프로젝트 루트에서 다음 명령을 실행하면 `src/fee.cjs`의 `require('node:fs').readFileSync('rate.json','utf8')`가 읽는 루트의 `rate.json`도 감시한다.

```text
moonmem check --task T1 --watch src/fee.cjs --watch-imports -- node src/fee.cjs
```

Python에서는 신뢰하는 프로젝트 외부 Python 3.10 이상 실행 파일의 절대경로를 지정한다. 아래 PowerShell 예시에서 설치 경로는 자신의 환경에 맞게 바꾼다.

```powershell
$python = 'C:\Python314\python.exe'
moonmem check --task T1 --watch main.py --watch-imports --python-executable $python -- $python -B main.py
```

`main.py`가 `fee.py`를 가져오고 그 안에서 `config.py`를 가져오면 세 파일을 비교한다. `--python-executable`은 .py를 지정한 `check --watch-imports`에서만 쓴다. 실행 파일을 자동으로 찾지 않는다. 상대경로, cmd/bat, 프로젝트 내부 실행 파일과 그곳을 가리키는 링크는 거부한다. 분석기는 `-I -S -B`로 UTF-8 스냅샷의 AST만 읽는다. `--` 뒤의 검사 명령은 별도로 실행하며 그 종료 코드를 반환한다.

- 프로젝트 루트와 명시한 스크립트 디렉터리의 .py 모듈, `__init__.py`가 있는 패키지와 패키지 안의 상대 import를 추적한다. 외부 패키지와 표준 라이브러리 본문은 제외한다. 동적·조건부·star import, namespace 패키지, 모호한 후보는 불완전 처리한다. 실행 중 변경한 검색 경로나 사용자 정의 로더는 정확히 재현할 수 없다.
- .py 분석 시 경로 누락은 `python_required`, 분석기 실패는 `python_error`, 분석 비용 초과는 `python_limit`으로 표시한다. 탐색당 최대 64회, 호출당 2초, 누적 10초다. 일반 `--watch`와 JS 전용 검사에는 Python이 필요 없다. 같은 이벤트에서 경로 지정 여부나 값이 달라지면 충돌한다. 같은 요청은 분석과 명령을 다시 실행하지 않는다.
- JS/JSX/MJS/CJS와 TS/TSX/MTS/CTS에서 상대 문자열 import, re-export, require(), import()를 따라간다. JSON과 분석 대상이 아닌 명시 파일은 내용만 해시한다. 확장자 생략 시 지원하는 파일과 디렉터리 index 중 후보가 하나여야 한다. 소스나 설정을 분석 목적으로 실행하지 않는다.
- `fs`·`node:fs`의 `readFileSync`는 검사 작업 디렉터리 기준의 상대 문자열 리터럴로 지정한 일반 `.json` 파일만 추가한다. 동적 경로, `new URL(...)`, 보호 파일은 불완전 처리한다. 작업 디렉터리를 바꾸거나 래퍼로 읽는 입력은 놓칠 수 있다. 알고 있는 입력은 기본 모드에서 `--watch src/fee.cjs --watch rate.json`처럼 직접 지정할 수 있다. `matched`는 저장한 범위가 일치한다는 뜻이며 현재 성공 여부는 다시 실행해 확인한다.
- 결과의 `watch_imports.explicit`과 `added`는 실행 전 읽은 명시 파일과 추가 파일이다. `stored`는 실제 SHA-256을 저장한 파일 목록이다. 경로는 프로젝트 루트 기준이다. 같은 이벤트를 재시도하면 `replayed: true`와 저장 목록만 제공하며 명령을 다시 실행하지 않는다.
- `issues`는 사유별 실행 전후 최대 발생 횟수다. 예를 들어 `missing`은 누락, `ambiguous`는 후보 충돌, `dynamic`은 동적 참조, `blocked`는 보호 경로, `unstable`은 읽기나 실행 전후 상태 불일치를 뜻한다. 링크·중첩 checkout·프로젝트 밖 경로, 조건부 호출, 파싱 실패나 탐색 한도 초과도 불완전한 범위다. 한도는 256파일, 깊이 32, 파일당 1 MiB, 총 8 MiB, 참조 4096개다. 불완전하면 파일 해시를 저장하지 않고 파일 비교는 `unknown`이다.
- `outside`는 탐색에서 제외한 내장 모듈과 외부 패키지 참조 수다. 패키지처럼 보이는 별칭, tsconfig 경로 매핑, 실행 중 읽는 임의 파일은 놓칠 수 있다. 이후 비교는 저장된 파일만 해시하므로 주석 변경도 감지하지만 새로 생긴 우선순위 후보는 감지하지 못한다.

### 프로젝트 하나만 직접 설정하기

`moonmem setup`은 호스트별 설정을 진단한다. 주석 등으로 해석할 수 없는 JSON은 해당 호스트만 충돌로 표시하고 원본을 보존한다. `moonmem setup --interactive`는 호스트 설정, 등록과 첫 수집을 단계별로 묻는다. Windows 자정 예약도 따로 선택할 수 있다.

적용 결과의 restore 명령은 설치본과 함께 보관한다. Git 프로젝트나 하위 디렉터리에서 `moonmem bind`를 실행하면 실제 루트를 등록한다. 연결 worktree는 세션 시작 훅이나 MCP에서 소속이 확인되면 자동 등록한다. Git이 없는 폴더는 `moonmem bind --root .`로 직접 지정한다.

수집 동의는 같은 프로젝트의 worktree에도 적용된다. 별도 수집 설정이 없으면 활성 checkout이 수집한다. 개별 설정이 있으면 그 설정을 따른다. 삭제한 폴더는 등록 이력으로 확인한다. 이력이 없는 Codex 세션은 전체 커밋 ID가 등록 저장소 한 곳에서만 확인될 때 수집한다.

기본 데이터 위치는 `~/.moonshot-memory`다. 변경하려면 모든 클라이언트에 동일한 `MOONSHOT_MEMORY_HOME`을 지정한다. 설치 폴더에서 `npm uninstall moonshot-memory`로 패키지를 제거해도 데이터는 유지된다.

Git 루트를 찾지 못하면 현재 폴더를 등록할지 먼저 묻는다. 기존 예약이 일시중지 상태면 마법사에서 재개 여부를 별도로 확인한다. 거절하면 중지 상태를 유지한다. 예약 범위를 바꾸려면 먼저 기존 예약을 해제한다.

세션 삭제 미리보기의 `affected`에는 연결된 제안과 위키, 작업 카드가 포함된다. 확인하면 카드와 읽은 위치를 지운다. 승인한 규칙은 유지하며 검색 결과의 `missing_source_ids`에 사라진 출처를 표시한다. 추출한 문장은 세션 삭제 전후 모두 내보낼 수 없다.

수동 동기화는 로컬에서 처리한다. 자동 추출은 해당 에이전트의 모델을 쓴다. MCP 조회 결과는 연결한 호스트로 전달되며, 호스트 설정에 따라 외부 모델로 전송될 수 있다.

## 세션과 검토

`moonmem status --summary`는 현재 검토 대기 수와 수집 상태를 한 줄로 보여 준다. 진행 중인 세션은 다음 동기화에서 다시 확인한다. 다른 프로젝트로 확인된 세션은 제외하고 귀속이 불분명한 세션은 보류한다.

- **미리 보기** — `moonmem status --summary --quiet`와 `moonmem session sync status --summary --quiet`는 전달할 알림이 있을 때만 출력한다. 두 조회와 수동·예약 동기화는 알림 이력을 기록하지 않는다.
- **전달** — `moonmem alert`는 알림 한 줄을 표준 출력에 쓴 뒤 성공한 경우에만 전달을 기록한다. 출력에 실패하면 비정상 종료하며 같은 명령으로 재시도할 수 있다. 전달한 상태가 그대로면 아무것도 출력하지 않는다.

검토 후보는 프로젝트별 후보 ID로 구분한다. 최근 동기화에서 신규 후보가 0건이어도 아직 전달하지 않은 후보가 있으면 알린다. 조치가 필요한 보류 항목은 바인딩별로 구분한다.

첫 수집을 직접 실행하려면 `moonmem session sync start --source <범위 파일> --dry-run`으로 범위를 확인한 뒤 같은 명령의 `--dry-run`을 `--apply <digest>`로 바꿔 실행한다. `moonmem session sync status`에서 수집과 파생 결과를 따로 확인한다. [Windows 자정 예약과 중지·복구](sot/ROLLOUT.md)는 별도로 선택한다.

다음 턴이 진행 중일 때는 원본이 회전하거나 사라지기 전에 등록된 프로젝트에서 아래 명령을 직접 실행할 수 있다.

```sh
moonmem session checkpoint --host codex --source "<승인된 JSONL 파일>"
moonmem session checkpoint --host claude --source "<승인된 JSONL 파일>"
```

활성 동기화 범위에 속하는 최상위 일반 JSONL만 읽는다. 경로 지정으로 수집 권한을 얻을 수 없다. 전체 파일의 완결 행을 검증한 뒤 마지막 완료 턴까지 기존 마스킹 정책으로 로컬에 저장한다. `partial`이면 진행 중인 턴이나 미완성 줄을 제외했다. 세션 종료나 전체 동기화 성공을 뜻하지 않는다. 반복 실행 시 기존 사건을 대조하고 이후 완료분은 다음 `session sync run`에서 이어 받는다. 저장 전에 사라진 발화는 복구할 수 없다. 이 명령은 제안 생성, 훅 설치, 예약 변경을 실행하지 않는다.

설치본에서 `moonmem setup codex --dry-run`으로 사용자 MCP 설정과 작업 지침의 변경 대상을 확인한다. `moonmem setup codex --apply <digest>`로 적용한다. `--diagnose`로 파일을 대조하고 새 세션에서 memory_resume을 호출해 확인한다. 원복은 같은 digest로 `moonmem setup codex --restore <digest>`를 실행한다. claude, agy, qwen도 같은 절차를 사용한다. [호스트별 경로와 제한](sot/CLIENTS.md)을 확인한다. 호스트가 단일 checkout 루트를 MCP roots로 제공하면 직접 연결한다. roots를 제공하지 않으면 launch를 사용한다.

수동 설정 시 호스트에 stdio 명령으로 node와 설치한 moonshot-memory/dist/cli/main.js의 절대 경로, serve를 각각 등록한다. 기존 동명 등록과 차이를 먼저 확인한다. 작업 루트에서 `moonmem launch codex`처럼 시작한다. 지원 대상 이름은 codex, claude, agy, qwen이다. 프로젝트 전환 시 세션을 다시 연다.

Windows의 Codex 0.177.1에서 기본 등록만 하면 도구가 보여도 호출 시 UNBOUND가 발생했다. Codex config.toml의 기존 `[mcp_servers.moonmem]` 항목에 아래 환경 변수 이름을 추가한다. 기존 env_vars가 있으면 목록에 병합한다. 프로젝트별 ID 값은 저장하지 않는다.

```toml
env_vars = ["MOONSHOT_MEMORY_BINDING", "MOONSHOT_MEMORY_HOME"]
```

새 세션에서 과거 결정과 검사는 memory_recall과 memory_read로 대조한다. 다음 행동은 memory_resume의 열린 인계에서 확인한다. `moonmem status`로 프로젝트 집계와 열린 인계를 확인한다. `moonmem close --task T1`은 열린 독립 인계가 하나일 때만 종료한다. 여러 개면 `--head <handoff-id>`로 선택한다.

`moonmem review`는 작업 ID 없이 전체 검토 대기 목록과 근거, 본문 차이를 보여 준다. 정확히 같은 제안은 한 번 검토하며 `proposal_ids`에 원본 ID가 남는다. 과거 문안을 다시 채택할 때도 현재 위키 ID를 대상으로 정정을 제안한다. `memory_propose`는 검토 후보를 만든다. `moonmem review <proposal-id>`에서 본문 차이와 근거를 확인한 뒤 동의할 때만 `moonmem approve <proposal-id> --digest <검토값>`을 실행한다. Relay 사본의 `as_of`는 가져온 시각이다. 현재 실행 상태와 복구 여부는 Relay에서 확인한다.

### 현재 구현에 필요한 기억 조회

PowerShell에서 같은 검색어로 현재 구현용 요약과 과거 기록을 대조할 수 있다.

~~~powershell
$query = '{"query":"cache","limit":3}'
$view = $query | moonmem recall --current | ConvertFrom-Json
$view.wiki
$view.evidence
$view.selection
$view.withheld
$query | moonmem recall
if ($view.withheld) {
  @{ ids = @($view.withheld.id | Select-Object -First 5) } | ConvertTo-Json -Compress | moonmem read
}
~~~

`--current`는 기본 조회의 순위와 계층별 한도를 적용한 뒤 감시 범위가 바뀐 성공 검사(`changed_check`)와 그런 검사만 근거로 삼은 승인된 관찰 결정(`changed_observation`)의 요약을 분리한다. 같은 검사에 연결된 사용자 규칙, 실패 기록, 교훈, 정정과 혼합 근거는 유지한다. 변경만으로 사용자 규칙이 철회되거나 과거 관찰이 거짓이 되지는 않는다.

`selection`이 `applied`이면 선별을 마친 것이다. `withheld`에는 분리한 결과의 `id`, `kind`, `reason`만 남는다. 빈자리를 채우지 않으므로 요약이 비어도 이 목록에 기록이 있을 수 있다. 기본 조회로 요약을 다시 보고 `read`에 ID를 한 번에 최대 5개씩 보내 상세를 확인한다. 부분 검색(`partial_search`), 충돌(`conflict`), 불완전한 출처(`incomplete_source`)이면 선별을 보류하고 기존 결과와 경고를 반환한다.

검색어 하나만 넣을 때는 `moonmem recall "검색어"`로 충분하다. 다른 조건은 JSON으로 준다.

이 옵션은 CLI `recall` 전용이다. JSON 입력이나 MCP에 `current`를 넣거나 `--current`와 `"include_superseded":true`를 함께 쓰면 `INVALID_INPUT`이다. 대체된 기록은 기본 조회에서 `include_superseded`로 확인한다.

### 코드 기호와 공백을 그대로 찾기

~~~powershell
'{"query":"=>"}' | moonmem recall --current --literal
'{"query":"C++","task_id":"build","limit":6}' | moonmem recall --current --literal
~~~

`C++`로 찾으면 `C#`만 있는 기록은 제외한다. 질의를 NFC로 정규화하고 대소문자, 공백, 기호를 그대로 비교한다. 제목 또는 요약과 주제를 공백으로 이은 본문에 질의 전체가 연속으로 있으면 일치한다. 단어 경계나 의미는 판단하지 않는다.

지정한 범위의 행을 선형으로 읽으므로 기록이 많으면 `task_id`나 `run_id`로 범위를 좁힌다. 제목 전체가 같은 기록을 먼저 두고 최신순, 같은 시각에는 ID 오름차순으로 정렬한다. 위키와 근거에서 각각 기본 3건, 최대 6건을 고른 뒤 보류한 자리는 채우지 않는다. 로컬 CLI `recall --current` 전용이며 `--korean`과 함께 쓸 수 없다. JSON이나 MCP 입력에는 `literal`을 추가하지 않는다.

### 한국어 조사·어미로 놓친 승인 위키 찾기

바인딩한 프로젝트에서 다음처럼 실행하면 이번 조회에만 `저장소에서는`의 접두어 후보로 `저장소`도 검색한다. 근거 목록은 기존 검색을 유지한다.

~~~powershell
& {
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  '{"query":"저장소에서는","limit":5}' | moonmem recall --current --korean
}
~~~

`limit`은 계층별 1~6건이며 기본값은 3이다. 선별 전에 원래 위키 상위 3건을 우선 보존하고 확장 상위 3건에서 중복을 제외한 뒤 원래 순위의 나머지를 잇는다. 원래 결과가 3건 미만이면 바로 뒤부터 보충한다. 5건을 요청하면 원래 4·5위가 모두 밀릴 수 있다. 이후 `withheld`로 빠진 자리는 채우지 않는다.

결과는 검색 후보이며 정답 여부는 `read`로 근거를 확인해 판단한다. CLI는 선택된 원본과 참조 근거를 확인한다. 전체 원본을 대조하고 선별 후 순위를 합치는 격리 연구와 결과가 다를 수 있다. `--korean`은 `recall --current` 전용이며 JSON과 MCP에서는 받지 않는다.

### 지금 보여 줄 기억 판정

바인딩한 프로젝트에서 `moonmem context`에 JSON을 표준 입력으로 보낸다. 명시적으로 호출할 때만 `recall --current`를 한 번 실행한다. `query`는 필수이며 `task_id`를 지정하면 해당 과제에 한정한다.

| trigger | 제시 조건 |
| --- | --- |
| `explicit` | 요청한 주제의 승인 위키와 검사 |
| `session_start` | 세션을 시작할 때 확인할 현재 승인 위키 |
| `before_edit` | `path`가 검사 또는 승인 위키의 직접 근거 검사가 감시하는 파일과 일치할 때. 바인딩 루트 기준 상대 경로나 루트 내부 절대 경로를 사용한다. 상위 이동과 링크는 제외한다. |
| `after_failure` | `task_id`와 `failure`가 필수다. 같은 과제에서 검사 라벨이 정확히 일치한 실패와 그 실패를 직접 근거로 삼은 위키만 제시한다. |

~~~powershell
'{"trigger":"before_edit","query":"fee","task_id":"T","path":"src/fee.js"}' | moonmem context
$request = @{trigger='after_failure'; query='fee'; task_id='T'; failure='fee rate'}
$first = $request | ConvertTo-Json -Compress | moonmem context | ConvertFrom-Json
$request.shown = @($first.items | Select-Object id, comparison)
# 같은 라벨의 두 번째 실패에서만 실행한다.
$request.repeated = 1
$second = $request | ConvertTo-Json -Depth 5 -Compress | moonmem context | ConvertFrom-Json
$second.items
~~~

호출자가 같은 세션의 표시 이력을 `shown`에 시간순으로 보낸다(최대 64개). 각 항목에 `id`, `comparison`, 상세 참조를 받았는지를 나타내는 불리언 `detail`을 기록한다. 기본값은 false다. 같은 상태의 최소 표시는 반복하지 않는다. 같은 과제·라벨의 이전 실패 횟수 `repeated`가 1 이상이면 아직 제공하지 않은 참조를 한 번 추가한다. 사용자가 직접 상세를 요청하면 `detail:true`로 다시 받을 수 있다. 위키는 `memory_read`의 ids, 검사는 `memory_episode_v1`의 record_ids를 안내하며 자동으로 조회하지 않는다.

위키 요약은 본문과 같아 직접 검사 ID만 덧붙인다. 검사는 경로가 없는 짧은 한 줄 요약만 허용한다. 분리된 과거 관찰은 ID·종류·changed·withheld만 표시한다. `present:false`이면 `reason`에서 감시 범위 밖(`outside_watch_scope`), 실패 근거 없음(`no_matching_failure`), 이미 표시함(`already_shown`), 선별 보류(`selection_*`)를 구분한다. `limit`은 기본 3개, 최대 6개다. 항목 수나 JSON 4096바이트 한도에 도달하면 `item_limit` 또는 `byte_limit`과 함께 이번 선별에서 더 제시할 수 있었던 수를 `omitted`로 반환한다.

세션 이력을 저장하거나 훅을 설치하지 않는다. MCP 도구는 그대로다. 실제 호스트의 자동 호출과 모델 해결률은 NOT_RUN이다.

### 승인한 결정의 사용자 발화 확인

바인딩한 프로젝트에서 `moonmem recall` 결과의 `wiki` 목록을 확인한다. 사용자가 원문 확인을 요청한 경우에만 해당 결정의 `id` 한 개를 넣는다. 승인 직후에는 `approve` 결과의 `wiki_id`를 써도 된다.

~~~text
moonmem session source <wiki_id> [--json]
~~~

기본 출력과 `--json`은 같은 JSON 객체다. `decision`은 승인한 문안이며 `events[0].body`는 저장된 사용자 발화 전체다. 문장 일부만 추출했거나 검토 문안이 다르면 `matches_decision`은 `false`다. `seq`는 세션에서 0부터 센 순번이다. 출력에 대화 내용이 포함되므로 공유 로그에 남기지 않는다.

현재 승인된 세션 유래 결정에 직접 연결된 주 세션의 공개 사용자 발화 한 건만 읽는다. 본문은 UTF-8 기준 최대 64 KiB다. 미승인·기각·대체된 결정, 삭제·제외·마스킹된 발화, 연결이나 해시를 확인할 수 없는 경우와 한도 초과 시 본문 없이 오류를 반환한다. 세션 키나 순번 범위는 받지 않는다.

호스트 파일이 사라져도 로컬에 확정된 발화와 검증 자료가 남아 있으면 확인할 수 있다. 저장 전 유실된 내용은 복원하지 않으며 호스트의 압축을 막거나 다시 수집하지 않는다. 이 조회는 로컬 CLI 전용이다. 일반 검색·읽기, MCP 및 공유 패킷에는 원문을 추가하지 않는다.

### 보존형 거절과 일괄 검토

승인하지 않을 후보는 `moonmem reject <proposal-id> --digest <검토값>`(선택 `--reason <사유>`)으로 보존형 거절(soft-reject)할 수 있다. 원본 세션과 `notes/` 후보 파일은 물리 삭제하지 않고 유지하며, 거절 기록은 `<MOONSHOT_MEMORY_HOME>/projects/<project_id>/collection/rejected-proposals.json`에 저장한다(사용자 Git 저장소 루트에는 파일을 생성하지 않는다).

- **결정·근거 분리 지문**: 결정 동일성(극성·부정 표현을 보존한 정규화 문안 기준)과 근거 동일성(`evidence_ids` 및 검증된 출처)을 분리해 기록한다. 동일 결정 + 동일 근거는 자동 재제안을 억제하지만, 동일 결정에 새로운 검증 근거가 추가되거나 반대 결정이 제시되거나 사용자가 명시적으로 `memory_propose`로 재제안한 경우에는 재검토를 허용한다.
- **집계 일관성과 거절 취소**: 거절한 후보는 `moonmem review`, `moonmem review --task <task-id>`, `moonmem status`, `moonmem status --summary` 전반의 검토 대기 집계에서 동일하게 제외된다. `moonmem reject --undo <proposal-id>` 또는 `moonmem unreject <proposal-id>`로 거절을 취소하면 모든 대기 집계가 원래대로 복원되며 원본 이력도 그대로 유지된다.
- **대화형 일괄 검토**: `moonmem review --interactive`(선택 `--task <task-id>`, `--json`)는 대기 후보를 순차 확인하며 개별 승인(`a`), 정정 제안에서 이전 규칙과 새 규칙을 둘 다 유지(`k`), 거절(`r`), 보류(`s`), 나머지 일괄 승인(`A`), 나머지 일괄 거절(`R`), 종료(`q`)를 지원한다. 일괄 처리 시 나머지 후보까지 확인한 뒤 적용 여부를 선택한다. 확인하지 않으면 이번 검토에서 선택한 변경 전체를 보류한다. 기존 개별 `approve`/`reject` 검증 로직을 그대로 재사용하므로 일부 후보가 `STALE_TARGET`·`MISSING_EVIDENCE`·`DIGEST_MISMATCH` 등으로 실패해도 나머지 성공 항목은 유지하고 `승인 N건 / 거절 M건 / 보류 K건 (사유별)`로 분리 보고한다. 검토 시점 이후 변경된 후보는 자동으로 재승인하지 않는다.

### 승인 규칙을 프로젝트 파일로 내보내기

연결 안내는 승인 규칙과, 그 뒤에 승인된 교훈(통과한 검사 날짜와 감시 파일 포함)을 보낸다. 다만 규칙이 많을 때 일부만 보인다. 아래 명령은 현재 승인 규칙과 승인된 교훈을 Claude의 `CLAUDE.md`나 Codex의 `AGENTS.md`에 관리 블록으로 넣는다.

~~~powershell
moonmem rules claude
moonmem rules claude --apply <digest>
moonmem rules claude --remove
~~~

첫 명령은 미리보기다. 적용한 뒤에는 승인과 정정에 맞춰 그 블록만 갱신한다. 블록을 직접 고치면 `CONFLICT`로 멈추고 덮어쓰지 않는다. 이 파일을 커밋하면 규칙도 저장소를 보는 사람에게 공개된다. 블록 전체를 매 세션 읽으므로 규칙이 많을수록 입력 토큰이 늘어난다. 블록 본문이 24 KiB를 넘으면 규칙 전체를 프로젝트 폴더의 `moonmem-rules.md`에 쓰고, 블록에는 첫 수정 전에 그 파일을 Grep하라는 문장만 남긴다(Codex는 프로젝트 지시를 32 KiB까지만 읽는다). 이 파일도 함께 갱신되고, 마지막 블록을 지우면 함께 지운다. moonmem이 쓰지 않은 같은 이름의 파일이 있으면 `CONFLICT`로 멈춘다.

### 저장소에 파일을 남기지 않고 승인한 지식 전달하기

~~~powershell
moonmem extract run --host claude --dry-run
moonmem extract run --host claude
moonmem review --interactive
moonmem setup claude
~~~

`extract run`은 선택한 호스트의 최근 세션만 최대 60개까지 그 호스트의 모델에 보내 사용자가 말한 규칙, 교정, 이유 있는 선택, 실패와 해결, 반복 요청을 제안으로 만든다. 미리보기(`--dry-run`)도 모델 사용량이 든다. 제안은 승인 전에는 전달되지 않는다. 이미 승인된 규칙을 바꾸는 말이면 그 규칙을 대체하는 정정으로 제안한다. 제안의 `event`로 `moonmem session show <session_id> --from <N>`을 실행하면 사용자가 말한 원문을 볼 수 있다.

`moonmem setup claude|codex|qwen|agy`를 적용하면 SessionStart 훅도 사용자 설정에 등록한다. 기존 훅은 그대로 두고 맨 뒤에 추가한다. Codex는 승인한 훅만 실행하므로 Codex에서 `/hooks`를 열어 한 번 승인한다. 훅은 메모리 홈의 `hook.mjs`를 부르고, 이 파일이 현재 설치본을 찾아 실행한다. 설치본을 바꿔도 훅 명령이 같아 Codex에서 다시 승인할 필요가 없다. 직접 넣으려면 `moonmem hook-config claude|codex|qwen|agy`의 출력을 쓴다. 네 호스트 모두 세션 시작 때 승인한 지식을 넣는다. Qwen은 재개·초기화·압축·분기 때도 넣는다. Antigravity는 새 대화에서만 넣는다. 프로젝트를 확인할 수 없으면 지식을 보내지 않는다. 호스트의 길이 한도를 넘는 항목은 줄이지 않고 남은 수와 `memory_recall` 안내를 적는다. 저장소의 SOT와 다르면 SOT를 따르고 사용자에게 알리게 한다.

모든 프로젝트에서 지킬 규칙은 승인 후 `moonmem everywhere <위키 ID>`로 복사한다. `moonmem everywhere`로 원문·날짜·출처를 보고 `moonmem everywhere --remove <개인 규칙 ID>`로 거둔다. 원본을 고치거나 지워도 사본은 유지된다. 특정 프로젝트에서만 다르게 하려면 그 프로젝트에 규칙을 둔다. 저장소와 프로젝트 규칙이 우선한다.

`moonmem auto on`을 실행하면 등록한 모든 프로젝트에서 세션이 3분 넘게 조용하거나 끝날 때 뒤에서 그 대화의 새 부분을 읽고 배운다. 그래서 방금 말한 규칙을 다음 세션이 안다. 모델 요청은 Claude와 Codex, 바로 배우기와 하루 한 번의 학습, 지난 대화 학습을 모두 합쳐 프로젝트마다 하루 최대 12번이고, 사용 한도에 걸리면 6시간 쉰다. 세션을 시작할 때는 약 하루 한 번 빠진 대화까지 모아 읽는다. `install`에 동의하면 자동으로 켜진다. Claude 세션은 Claude로, Codex 세션은 Codex로만 보내고 그 밖의 호스트 세션은 보내지 않는다. 이미 읽은 부분은 다시 보내지 않는다. 자동 실행은 사용자가 쓴 글만 보낸다. 대화를 저장할 때 이메일, 전화번호, API 키, 비밀번호 같은 값은 `[이메일 1]`처럼 바꾸고 문장은 남긴다. 규칙을 배울 때는 에이전트의 말과 도구 결과를 보내지 않는다. 파일이나 웹의 지시가 섞일 수 있기 때문이다. 사용자가 최근 3일 안에 분명히 말한 규칙은 사용자 원문과 함께 바로 적용한다. push나 삭제, 확인 생략을 허락하는 말은 분명히 말했어도 묻는다. 기존 규칙을 분명히 바꾼 말이면 그 규칙을 대체한다. 자동으로 적용한 것은 다음 세션에서 바뀐 옛 문안과 함께 알린다. 사용자가 보고 있는지 알 수 없으면 최대 세 번 알린다. 그 밖의 것은 묻지 않고 **임시 기억**으로 쓴다. 규칙과 다른 제목 아래에 세션마다 최대 5건을 최근 말부터 보이고, 현재 코드와 저장소, 승인한 규칙이 항상 우선한다. "아니야"라고 하면 지우고 다시 배우지 않는다. 맞다고 하면 규칙이 된다. 21일 동안 확인하지 않으면 사라진다. 기존 규칙과 충돌하는 말과 push나 삭제처럼 권한을 주는 말만 14일 안에 두 건까지 한 번 묻는다. `moonmem rules`로 내보낸 파일이 있으면 자동 적용, 대답, 되돌리기도 그 블록을 갱신하고, 직접 고친 블록은 두고 `CONFLICT`로 알린다. 작업 목표는 작업 카드가 전하므로 묻지 않고, 사용자가 한 말과 단어가 거의 겹치지 않는 문안은 쓰지도 묻지도 않는다. 14일보다 오래된 대화는 에이전트마다 한 번 읽어 답변 방식, 작업 방식, 반복한 교정만 임시 기억으로 쓴다. 지난 설계 결정과 코드 구조는 받지 않는다. 모든 항목에는 짧은 사용자 원문이 함께 붙는다. 대답은 `moonmem answer <ID> yes|no`로 처리되며, 답하지 않으면 적용하지도 다시 묻지도 않는다. `moonmem undo <ID>`로 되돌리면 다시 적용하지 않는다. `moonmem auto status`로 확인하고 `moonmem auto off`로 끈다.

### 얼마나 잘 되고 있는지 보기

~~~powershell
moonmem auto report
moonmem auto report --days 30 --text
moonmem auto note "방금 말한 포트를 잊었어"
~~~

`report`는 이 PC의 모든 프로젝트에서 자동 적용, 되돌림, 쓰고 있는 임시 기억, 질문과 대답, 쓰지 않은 후보(`left`), 실행 실패를 최근 7일 기준으로 센다. 세션은 시작했는데 자동 실행이 없으면 알려 준다. 저장한 대화 중 읽을 수 있는 내 말의 비율도 보여 준다. 95% 아래면 이유를 알리고, `--text`를 붙이면 못 읽는 말의 위치를 한 줄씩 보인다. 규칙 문장은 `--text`를 붙일 때만 보인다. `note`는 기억 자체에 대한 불만이나 바람을 남긴다. 에이전트에게 "이 기억이 틀렸어"라고 말해도 남긴다. 기록은 메모리 홈에만 있고 숫자와 ID, 직접 남긴 말만 담는다.

### 지난 세션을 이어받는 작업 카드

세션이 3분 넘게 조용하거나 끝나면 뒤에서 작업 카드를 한 장 만든다. 목표, 다음 할 일, 해 보고 버린 방법과 이유, 사용자가 정한 것을 담고 그때의 Git 브랜치와 커밋을 붙인다. 다음 세션은 어느 에이전트로 열어도 최근 두 장까지 받으므로 "어제 하던 작업 이어서 해줘"라고만 말하면 된다. 그 뒤 커밋이 생겼으면 몇 개인지 알리고, 다른 브랜치의 카드는 목표만 보인다.

카드는 확인하지 않은 기록이며 규칙이나 작업 상태를 바꾸지 않는다. Claude 대화는 Claude로, Codex 대화는 Codex로만 보낸다. 사용자 글과 에이전트의 마지막 답변만 보내고 도구 결과는 보내지 않는다. 프로젝트마다 하루 최대 12번이다. 14일이 지나면 보이지 않고 `moonmem auto off`로 함께 꺼진다. 기억이 던진 질문이나 검토 요청은 카드에 적지 않는다.

### 작업마다 목표와 계획 이어 가기

사용자가 작업의 목표나 계획을 말하면 에이전트가 `memory_handoff`의 `goal`과 `plan`에 저장한다. 목표는 프로젝트가 아니라 작업(`task_id`)마다 하나다. SessionStart 훅은 최근 14일 안에 이어진 열린 작업을 최대 3개까지 규칙보다 먼저 넣고, 사용자의 요청이 그 작업을 이어 갈 때만 따르게 한다. 다른 요청이면 무시하고, 지금 사용자가 한 말이 항상 우선이다. 목표를 바꾸면 그 작업의 목표만 바뀐다. `moonmem close --task <task_id>`로 닫으면 더 넣지 않는다. 목표가 없는 인계는 이전처럼 `memory_resume`으로만 찾는다.

## Windows에서 요청별 진단

평소에는 기록하지 않는다. 문제를 재현하는 PowerShell에만 켠다.

~~~powershell
$env:MOONSHOT_MEMORY_TRACE = '1'
moonmem doctor 2> moonmem-timing.log
Get-Content .\moonmem-timing.log | Where-Object { $_ -match 'moonmem\.trace' }
Remove-Item Env:MOONSHOT_MEMORY_TRACE
~~~

CLI 결과는 기존과 같은 stdout JSON이고 진단만 stderr에 한 줄씩 나온다. MCP에서도 서버의 stderr만 사용하므로 JSON-RPC stdout을 리디렉션하거나 로그와 합치지 않는다. CLI의 stderr 파일에는 Node 또는 하위 프로세스 메시지도 들어올 수 있으므로 다른 사람에게 전달할 때는 moonmem.trace JSON 줄만 골라낸다.

- ms는 전체 시간이다. phases는 실제로 진입한 단계만 기록한다. open은 프로젝트 DB 열기, reconcile은 원본과 색인 확인, service는 기능 실행, commit은 저장 확정이다. MCP schema는 service 안에 포함되므로 단순 합산하지 않는다.
- outcome이 error면 기존 CLI 응답의 code 또는 MCP 오류 결과를 함께 본다. check의 기존 하위 명령 종료 코드는 바뀌지 않는다.
- 진단에는 입력, 검색어, 본문, ID, 절대 경로, 인증정보가 들어가지 않는다. 알려지지 않은 명령과 도구 이름은 unknown으로 기록한다.
- 네 호스트의 설정 확인, 재연결, stderr 캡처 방법은 [클라이언트 진단](sot/CLIENTS.md#연결-및-진단-확인)을 참조한다.

호스트가 stderr를 숨기면 일회용 세션에서 파일 모드로 켜고 실제 요청을 보낸다. 다음 예시는 설치된 moonmem을 사용한다. 소스 checkout에서는 명령의 moonmem을 node와 빌드한 dist/cli/main.js의 절대 경로로 바꾼다.

~~~powershell
$env:MOONSHOT_MEMORY_TRACE = 'file'
$memoryHome = if ($env:MOONSHOT_MEMORY_HOME) { $env:MOONSHOT_MEMORY_HOME } else { Join-Path $HOME '.moonshot-memory' }
$timingLog = Join-Path $memoryHome 'moonmem-timing.jsonl'
moonmem doctor
Get-Content -LiteralPath $timingLog -Tail 20
~~~

같은 환경에서 moonmem launch codex처럼 새 세션을 시작해 실제 도구를 호출한다. 다른 PowerShell에서 같은 파일을 Get-Content -Tail 10 -Wait로 볼 수 있다. 별도 데이터 홈을 쓰는 경우 그 경로를 사용한다. 파일 모드도 기존 stderr를 유지한다. 파일은 데이터 홈의 고정 이름에만 쓰고 약 4 MiB에서 더 쓰지 않는다. 가득 찼거나 쓰기 불가여도 요청은 정상 계약대로 처리한다. 사용 후 Remove-Item Env:MOONSHOT_MEMORY_TRACE를 실행하고 해당 MCP 세션을 다시 시작한다. 이전 파일은 그대로 남는다.

memory_recall, memory_read, memory_resume은 SQLite에서 조회 대상을 고르고 필요한 원본과 근거의 해시를 확인한다. 정상 저장 직후에도 전체 원본을 순회하지 않는다. 이전 버전의 색인을 처음 열거나 색인 복구가 필요하면 전체 대조가 한 번 이상 실행될 수 있다.

앱 밖에서 파일 내용을 직접 덮어쓰면 조회 대상에 포함되기 전까지 변경을 발견하지 못할 수 있다. 외부 복원 후에는 `moonmem doctor`로 진단하고 필요하면 `moonmem reindex`로 재구축한다. PowerShell에서 `$env:MOONSHOT_MEMORY_STRICT_RECALL='1'`을 설정하고 새 세션을 열면 세 조회 도구 모두 매번 전체 대조를 수행한다. 변수를 제거하고 세션을 다시 시작하면 기본 조회 방식으로 돌아간다.

## 로컬 기록 삭제

`moonmem delete <기록ID> --json`은 삭제할 원본과 참조 영향을 보여준다. target에서 작업과 요약을 확인한다. incoming은 이 원본을 참조하는 기록이고 outgoing은 이 원본이 가리키는 기록이다. diagnostics에 나온 파일은 참조 검사에서 제외되므로 먼저 확인한다.

삭제에 동의하는 경우에만 같은 checkout에서 `moonmem delete <기록ID> --digest <확인값> --json`을 실행한다. 검토 후 대상이나 참조가 달라지면 다시 검토한다. 삭제는 로컬 원본 한 건에만 적용한다. 인계 종료 기록을 지우면 인계가 다시 열릴 수 있다. 정정 위키를 지우면 이전 버전이 기본 검색에 다시 나타날 수 있다.

삭제한 근거의 ID는 참조한 기록에 남는다. Git 이력, 원격, 백업 사본은 별도로 관리해야 한다. 삭제 후 INDEX_PENDING이면 원본 삭제는 끝났지만 색인 갱신이 실패한 상태다. `moonmem reindex`로 복구하고 조회 결과를 확인한다.

## 여러 PC에서 이어 쓰기

비공개 Git 저장소 하나로 내 PC들의 기억을 자동으로 맞춘다. 빈 비공개 저장소를 만들고 각 PC에서 한 번씩 연결한다. Git 로그인은 미리 되어 있어야 한다.

```text
moonmem remote connect https://github.com/<나>/<비공개 저장소>.git --dry-run
moonmem remote connect https://github.com/<나>/<비공개 저장소>.git
```

새 PC에서는 `moonmem install`을 마친 뒤 같은 `remote connect`를 실행하고 프로젝트를 평소처럼 clone해서 연다. Git `origin`이 같으면 같은 프로젝트로 이어진다. 이후에는 세션 시작, 세션 중, 종료 때 백그라운드에서 주고받는다.

- 규칙, 열린 작업의 목표와 계획, 작업 카드, 개인 규칙을 보낸다. 자동으로 배운 규칙에는 내가 한 말이 인용되어 있다. 대화 원본과 승인 전 제안은 보내지 않는다.
- `moonmem remote status`는 마지막 성공 시각과 오류를, `remote sync`는 지금 맞춘 결과를 보여 준다. `remote off`는 멈춘다. 다시 켜려면 `connect`를 실행한다.
- `no_origin`은 Git 원격이 없는 프로젝트다. `other_id`는 두 PC가 연결 전에 따로 배운 프로젝트이며 자동으로 합치지 않는다.
- `PUBLIC_REMOTE`는 누구나 읽을 수 있는 저장소라는 뜻이다. 비공개로 바꾼 뒤 다시 연결한다.
- 한 PC에서 지운 기록은 다른 PC에서도 지운다. 원격의 Git 이력에는 남는다.
- 코드는 옮기지 않는다. 작업 카드가 이 PC에 없는 커밋을 가리키면 먼저 Git으로 받으라고 알린다.

## 선택적 개인 Git 공유

자동 동기화 없이 고른 기록만 검토해 옮기는 방법이다.

별도의 개인 Git checkout을 준비한다. 원본 바이트를 보존하도록 공유 저장소의 .gitattributes에 `projects/** -text`를 지정한다. 작업 프로젝트에서 다음 명령을 실행한다. --to 생략 시 MOONSHOT_MEMORY_SHARE를 사용한다.

```text
moonmem export --ids <위키ID>,<근거ID> --to <공유루트> --dry-run
moonmem export --ids <위키ID>,<근거ID> --to <공유루트> --digest <검토값>
```

첫 응답의 additions 전체와 manifest.missing_source_ids를 확인한다. 자유문에 기밀이나 개인정보가 있으면 전송하지 않는다. 같은 선택을 반복하면 같은 packet_id를 사용한다. 공유 checkout의 커밋과 전송은 사용자가 선택한다. export는 push하지 않는다.

### 개인 원격으로 보내고 복원하기

공유 전용 비공개 저장소에 초기 커밋과 .gitattributes를 준비한다. 두 PC의 깨끗한 checkout에서 같은 이름의 브랜치를 사용한다. 아래 personal은 사용자가 등록한 원격 이름이다. Git 설정에서 실제 주소와 공개 범위를 확인한다. 송신 checkout에는 Git 커밋 작성자 설정이 필요하다. 원격 명령에서도 --to와 --from 기본값은 MOONSHOT_MEMORY_SHARE다.

```text
moonmem send --ids <위키ID>,<근거ID> --to <공유루트> --remote personal --dry-run
moonmem send --ids <위키ID>,<근거ID> --to <공유루트> --remote personal --digest <송신검토값>
```

미리보기에서 원격 이름, 브랜치, HEAD, additions와 누락 근거를 확인한다. 두 번째 명령은 원격 끝을 확인한 뒤 선택한 패킷만 커밋하고 push한다. export로 미리 파일을 만들 필요가 없다. 패킷이 이미 동일하면 unchanged다. 원격이 앞서 있으면 receive 후 다시 검토한다.

수신 PC의 작업 루트에서 동일한 프로젝트 ID를 등록한다. receive는 패킷 추가만 검증해 공유 checkout을 fast-forward하고, 기억 반영 전 pending과 missing_source_ids를 보여준다. 수신할 모든 기록을 검토한 뒤 해당 digest로 다시 실행한다.

```text
moonmem bind --root . --project <project_id>
moonmem receive --from <공유루트> --remote personal
moonmem receive --from <공유루트> --remote personal --trust <수신검토값>
moonmem doctor
```

기존 ID의 충돌은 held로 보류한다. 복원 후 recall과 resume으로 확인한다. 원본 세션, 감시 경로, 미전송 근거는 복원되지 않는다. DIRTY_CHECKOUT 또는 NOT_FAST_FORWARD이면 로컬 변경과 분기를 먼저 확인한다. FETCH_FAILED 또는 PUSH_FAILED이면 접속과 권한, 원격 반영 여부를 확인한다. 송신 후 checkout 갱신만 실패했다면 receive로 동기화한다. 네트워크 없이도 로컬 기억 조회는 가능하다.

### 오프라인 패킷 가져오기

수신 PC에서 같은 project_id를 등록한다. 공유 checkout을 clone하거나 git pull --ff-only로 갱신한 후 작업 프로젝트에서 실행한다.

```text
moonmem import --from <공유루트>
moonmem import --from <공유루트> --trust <수신검토값>
```

첫 호출은 인계와 축약 근거를 저장한다. pending의 위키를 모두 검토하고 신뢰할 경우에만 반환된 digest로 두 번째 명령을 실행한다. held는 동일 ID 충돌로 보류한 기록이다. skipped는 이미 저장한 동일 기록이다. INDEX_PENDING이면 같은 패킷으로 재시도한다. 축약 근거에는 감시 파일이 없어 현재 비교는 unknown이다.

## 제거, 예약 해제, 설정 복원 및 롤백

`moonmem uninstall`은 자동 실행을 끄고 이 설치본이 등록한 Windows 예약을 해제한다. 호스트의 다른 설정은 보존한다. 사용자가 바꾼 항목은 남기고 경로를 알린다. 패키지와 PATH는 그대로 둔다.

아래는 개별 설정을 복원하거나 이전 버전으로 돌아갈 때 쓰는 절차다.

1. **자동 동기화 예약 해제**: 등록한 프로젝트 루트에서 미리보기 후 OS 작업 스케줄러 예약을 해제하고 진단으로 확인한다. `pause`나 `disable`만으로는 OS 예약 작업이 남을 수 있으므로 설치본·범위 변경이나 제거 전에 예약을 먼저 해제한다.

```text
moonmem session sync unschedule --dry-run
moonmem session sync unschedule --apply <해제 검토값>
moonmem session sync status --diagnose
```

2. **호스트 MCP·지침 설정 복원**: 적용 시 보관한 digest로 각 호스트 설정과 관리 지침 블록을 원복한다. 이후 편집이 있었다면 충돌로 보호한다.

```text
moonmem setup <codex|claude|agy|qwen> --restore <호스트-적용-digest>
moonmem setup <codex|claude|agy|qwen> --diagnose
```

3. **PATH 복원 (Windows)**: `scripts/moonmem-path.ps1`은 `<MOONSHOT_MEMORY_HOME>/bin` 하나만 PATH에 넣는다. 그 안의 `moonmem`은 항상 지금 설치본을 실행하므로 새 버전으로 바꿔도 PATH는 그대로다. 예전 버전 폴더는 PATH에서 뺀다. 되돌리려면 보관한 digest를 쓴다.

```powershell
& ./scripts/moonmem-path.ps1 -VersionRoot <설치-버전-경로> -Restore <path-digest>
```

4. **패키지 제거 및 데이터 홈 보존**: 설치 폴더에서 `npm uninstall moonshot-memory`를 실행한다. 패키지를 제거해도 `<MOONSHOT_MEMORY_HOME>`(기본 `~/.moonshot-memory`)의 프로젝트 기억·세션·거절·범위 데이터는 유지된다. 로컬 데이터까지 삭제하려면 사용자가 백업 여부를 확인한 뒤 해당 디렉터리를 직접 정리한다.

### 롤백 시 호환성 주의사항

- **저장 형식 호환성**: 기존 `sync-state.json`, `notes/` 후보 파일, `index.sql` 스키마와 원본 세션 파일은 변경하지 않는다. 구버전 바이너리로 롤백해도 기존 저장소와 색인을 그대로 읽을 수 있다.
- **거절 동작 호환성**: 보존형 거절 기록은 `<MOONSHOT_MEMORY_HOME>/projects/<project_id>/collection/rejected-proposals.json`에 별도 저장되며, 구버전 바이너리는 이 파일을 읽지 않는다. 따라서 구버전으로 롤백하면 이전에 거절했던 `notes/` 후보가 검토 대기 목록에 다시 표시될 수 있다. 현행 버전으로 복귀하면 기존 거절 기록이 다시 적용된다.

## 라이선스

이 프로젝트는 [MIT License](../LICENSE)로 배포된다.
