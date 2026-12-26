# 검증된 main의 로컬 도입

## 1. 배포 후보와 설치

[반영 규칙](../../CONTRIBUTING.md)에 따라 검증 트리와 main의 단일 부모 관계를 확인하고 반영한 뒤 시작한다. 과거 계획의 SHA를 설치 대상으로 사용하지 않는다. Windows PowerShell 7, Node 24, npm, Git과 py -3의 jsonschema가 필요하다. 실행 전 아래 상태를 확인한다. 다른 버전이 있으면 설치 경로와 소유자를 확인한다. 사용자 PATH나 설정을 통째로 교체하지 않는다.

~~~powershell
git status --short --branch
git worktree list
Get-Command moonmem.cmd -All -ErrorAction SilentlyContinue
npm.cmd list -g moonshot-memory --depth=0
$env:MOONSHOT_MEMORY_HOME
$env:MOONSHOT_MEMORY_SHARE
$sha = git rev-parse refs/heads/main
$out = Join-Path $env:LOCALAPPDATA "moonmem-build-$sha"
$prefix = Join-Path $env:LOCALAPPDATA 'Programs/MoonshotMemory'
npm.cmd run release -- build $sha $out
if ($LASTEXITCODE) { throw '빌드 실패' }
~~~

출력 폴더는 저장소 밖의 새 경로여야 한다. 빌드 도구는 main SHA를 재확인하고 그 커밋을 새 폴더에 독립 복제로 체크아웃한다. 추적한 파일만 줄바꿈 변환 없이 꺼내며, Stage 0 시험이 커밋 출처를 git으로 확인한다. `.git`은 패키지에 들어가지 않는다. npm ci, SOT 검증, typecheck, 전체 시험, stdio, 패키지 시험 후 허용 파일 목록을 검사한다. 기존 dist와 의존성은 유지한다. 빌드 직후 출력한 SHA-256과 커밋을 별도로 보존한다. 같은 폴더의 release.json만으로 출처를 신뢰하지 않는다.

~~~powershell
$hash = Read-Host '확인한 패키지 SHA-256'
npm.cmd --no-update-notifier run release -- install $sha $out $hash $prefix
if ($LASTEXITCODE) { throw '설치 실패' }
$version = Join-Path $prefix $sha
$cli = Join-Path $version 'node_modules/.bin/moonmem.cmd'
~~~

설치는 tgz 해시를 확인하고 스크립트를 끈 오프라인 npm 설치 후 JS·계약 파일의 해시와 bin을 대조한다. installed.json에 SHA, Node·패키지 버전, 파일 해시와 경로를 남긴다. 기존 같은 SHA의 설치본은 일치할 때만 재사용한다. 실패한 새 폴더는 활성화하지 않는다. 기존 데이터 홈과 공유 checkout은 유지한다.

## 2. 활성화와 복구

`moonmem install`로 전체 프로젝트에 한 번 동의한다. Codex는 `/hooks`에서 한 번 승인한다. `moonmem uninstall`은 자동 실행을 끄고 이 설치본에 일치하는 예약을 기존 unschedule 절차로 해제한다. 호스트에서 관리 항목만 제거한다. 데이터 홈과 패키지는 남긴다.

### 개별 설정과 버전 전환

`moonmem setup` 또는 `moonmem setup --diagnose`로 네 호스트의 설치 경로·홈·등록과 관리 지침 상태를 읽는다. host별 next를 따라 미리보기에서 install 또는 upgrade와 변경 파일을 대조한다. 적용 결과의 restore 명령과 해당 설치본을 보관한다. 같은 상위 폴더의 다른 커밋 설치본에서 옮기는 경우 새 설치본의 setup이 등록 경로와 프로젝트별 Codex 고정 경로를 upgrade로 바꾼다. 그 밖의 경로 충돌은 이전 설치본으로 복원한 뒤 새 설치본에서 다시 미리본다. 예약 작업은 자동으로 옮기지 않는다. 이전 설치본에서 해제하고 새 설치본에서 등록한다. 사용자 수정은 보존한다. configured는 파일 일치만 나타낸다. roots·지침 로딩·도구 발견·호스트 호출은 실제 새 세션에서 따로 확인한다.

기존 AGY Stop을 설치한 사용자는 새 버전으로 경로를 전환하기 전에 아래 해제 절차를 수행한다. 신규 설치나 Hook을 사용하지 않은 환경에서는 건너뛴다.

### 업그레이드 전 기존 AGY Stop 해제

1. 설치에 사용한 **구버전** `moonmem.cmd` 절대 경로를 `$oldCli`로 보관한다. 당시 사용자와 데이터 홈에서 `& $oldCli setup agy --hook --diagnose`로 확인한다. 새 버전은 Hook 명령을 거부한다. 새 설치가 예전 전역 설정을 자동으로 편집하지 않는다.
2. `configured`이면 `& $oldCli setup agy --hook --disable --dry-run`의 대상과 동작을 확인한다. 검토한 값으로 `& $oldCli setup agy --hook --disable --apply <digest>`를 실행한다. 같은 구버전으로 다시 진단해 `disabled` 또는 `missing`을 확인한다. 다른 Hook과 MCP 등록은 유지한다.
3. 항목까지 제거하려면 기존 설치 영수증과 변경 순서를 먼저 확인한다. 호스트를 종료한 상태에서만 `& $oldCli setup agy --hook --restore <변경-digest>`로 변경을 역순 복원한다. 비활성화를 복원하면 일시적으로 다시 켜지므로 바로 설치 변경까지 복원하고 `missing`을 확인한다. 비활성화만 원하는 경우 복원하지 않는다.
4. 구버전 분실·중복·사용자 편집·`CONFLICT`이면 자동 전환을 중지한다. 사용자 설정 `~/.gemini/config/hooks.json`에서 `moonmem-agy-stop`의 소유자와 실행 경로를 확인한다. 설정 파일 전체를 덮어쓰지 않는다. 비활성화 확인 후 새 버전에서 [대화별 v2 승인](CLIENTS.md)을 별도로 검토한다.

### 설치본 선택

~~~powershell
$pathPlan = & ./scripts/moonmem-path.ps1 -VersionRoot $version
if ($pathPlan.status -eq 'preview') {
  & ./scripts/moonmem-path.ps1 -VersionRoot $version -Apply $pathPlan.digest
}
& $cli setup codex --diagnose
& $cli setup codex --dry-run
~~~

PATH에는 메모리 홈의 `bin` 하나만 넣는다. 그 안의 `moonmem`은 `release.json`이 가리키는 설치본을 실행한다. 이전에 넣은 버전별 폴더는 뺀다. 바꾸기 전 값은 메모리 홈의 `path-before.txt`에 남긴다. PATH는 기본 User 범위다. 임시 검증은 같은 PowerShell 안에서 -Scope Process를 사용한다. 새 PowerShell에서 Get-Command moonmem.cmd -All로 우선순위를 대조한다. 호스트별로 [설정 계약](CLIENTS.md)을 따라 필요한 경우에만 setup HOST --apply DIGEST를 실행한다. 기존 동명 설정은 자동 대체하지 않는다. 미리보기가 upgrade이면 그대로 적용한다. conflict이고 이전 버전에서 관리한 항목이면 해당 설치본의 setup HOST --restore DIGEST로 되돌린 뒤 새 미리보기를 검토한다. PATH와 호스트별 적용 digest를 따로 보관한다. 복원 시 새 설정을 먼저 되돌리고 이전 설치본의 설정을 재적용한다.

~~~powershell
& $cli setup codex --restore <호스트-적용-digest>
& ./scripts/moonmem-path.ps1 -VersionRoot $version -Restore $pathPlan.digest
~~~

위의 꺾쇠 부분은 실제 값으로 교체한다. 이후 변경한 설정 또는 PATH는 충돌로 보호한다. 이전 버전과 기억 데이터는 삭제하지 않는다. 개인 원격은 선택 사항이다. [공유 절차](../COMMANDS.ko.md)에 따라 별도 checkout과 원격을 선택하며 자동 push는 없다.

### Qwen Code 설치 경로 전환

1. 이전 설치본의 절대 경로를 `$oldCli`로 보관한다. 같은 사용자와 데이터 홈에서 `& $cli setup qwen --dry-run`을 실행한다. upgrade이면 3단계의 적용만 한다. 기존 일반 `serve` 등록이나 다른 상위 폴더의 진입점은 conflict다. 이미 configured이면 재적용할 필요가 없다.
2. 이전 setup이 등록한 항목이면 `& $oldCli setup qwen --restore <이전-digest>`로 복원한다. 수동 등록, digest 분실, 복원 충돌 시 자동 전환을 중단하고 settings.json과 QWEN.md의 소유자와 변경 내역을 확인한다.
3. `& $cli setup qwen --dry-run`을 다시 실행한다. 파일별 변경과 지침, 데이터 홈, args의 새 진입점과 `serve --qwen`을 확인하고 `& $cli setup qwen --apply <새-digest>`로 적용한다. 이전 digest를 재사용하지 않는다.
4. `& $cli setup qwen --diagnose`에서 configured를 확인한다. [새 Qwen 세션](CLIENTS.md)에서 승인 위키 검색과 상세 읽기를 확인한다. 진단만으로 호스트 호출이나 지침 로딩을 판정할 수 없다.
5. 롤백하려면 `& $cli setup qwen --restore <새-digest>` 후 이전 설치본에서 다시 미리보기를 확인하고 적용한다. 어느 단계든 충돌이 발생하면 기존 파일을 덮어쓰지 않는다.

## 3. 첫 프로젝트 검증과 확대

기존 MOONSHOT_MEMORY_HOME 또는 기본 홈을 유지한다. 각 Git checkout에서 `moonmem bind`와 `moonmem doctor`로 프로젝트·바인딩, FTS5, diagnostics를 확인한다. 연결 worktree는 project_id가 같고 binding_id가 달라야 한다. 독립 clone은 별도 프로젝트다. 새 worktree에서 `moonmem session sync status`가 disabled여도 별도 상태 파일이 없으면 같은 프로젝트의 활성 checkout이 수집한다. 상위 폴더 일괄 바인딩을 피한다. 여섯 프로젝트 ID는 서로 달라야 한다.

이전 버전에서 등록한 worktree는 경로를 재사용하기 전에 원본에서 `git worktree list`를 확인하고 `moonmem bind`를 실행한다. 남아 있는 checkout의 기존 ID를 확인한다. 삭제 경로에 새로 만든 작업 폴더가 CONFLICT이면 기존 승인 데이터를 복사하지 않는다. 새 경로에서 등록하고 수집 범위를 검토한다. 식별값을 기록한 바인딩은 이전 형식만 읽는 설치본과 혼용하지 않는다.

| 순서와 루트 이름 | 최초 검토할 task | 보존 범위 |
|---|---|---|
| 1 moonshot-memory | memory-query, memory-landing, memory-sharing | 조회 경로, 단일 부모, 위키 신뢰. 과거 성능과 현재 검사 구분 |
| 2 moonshot-relay | relay-settlement, relay-timeline | 제품 개발 판단만 다룬다. 실제 run은 대상 프로젝트에서 relay import와 기존 확인 절차 사용 |
| 3 moon-blog | blog-editorial, blog-visuals | 편집·검증 방법만 기록한다. 미공개 원고, 영수증, 분석 계정 제외. 발행·배포 금지 |
| 4 ontology-knowledge-platform | wiki-sync, wiki-review-ui | 개발 결정만 기록한다. Wiki 본문·그래프·DB·대화 제외. 통합 검증 구분 |
| 5 공인중개사 시험준비 | exam-resume, exam2-data | 문항과 학습 기록 제외. 구조 검사와 원문·법률·의미 검수 구분. 법령 결론 자동 등록 금지 |
| 6 ai-reunion-saju | saju-report, saju-model-qa | docs/sot의 PRD·SPEC·DESIGN·ADR 확인. 개인정보·상담·결제·리포트 원문 제외. 유료 호출 금지 |

첫 프로젝트에서 아래 절차로 승인한 기억을 새 세션에서 다시 검색한다. Relay 없이 Codex가 남긴 결정을 Claude Code, agy, Qwen이 실제로 찾아 근거를 확인하고 현행 코드에 맞는 검사를 선택하는지 확인한다. 직접 실행과 launch 결과를 구분한다. 그 후에만 나머지 다섯 곳으로 확대한다.

~~~text
moonmem history scan
moonmem history register --task memory-query
moonmem history register --task memory-query --apply <등록검토값>
moonmem review <proposal-id>
moonmem approve <proposal-id> --digest <승인검토값>
moonmem history report
moonmem history scan --apply <조사검토값>
~~~

1. scan은 현재 브랜치·HEAD·변경 여부, worktree 수, 미병합 브랜치 끝, 첫 부모 SHA 목록과 최초 후보의 출처·허용 파일을 표시한다. 커밋 메시지·원문 데이터는 수집하지 않는다. 해당 프로젝트의 작업 규칙과 관련 diff, 최신 기준 문서를 직접 대조한다. 초기 13건은 등록 목표가 아니다. 폐기·생성물·중복 변경은 제외하고 이유를 조사 보고에 남긴다. 추가 결정은 기존 check와 propose로 선별한다.
2. 커밋이 병합되지 않았거나 파일이 없으면 보류한다. squash 등으로 대체된 경우 추적 파일의 변경 내용을 확인한 뒤 register에 --source 전체SHA를 명시한다. main 조상과 대상 경로 변경을 확인한다. 미리보기와 적용에 같은 인수를 쓴다. 대상 파일과 현재 main의 Git 차이만 자동 검사한다. 실제 동작·화면·모델 검사는 NOT_RUN이며 파일 일치가 과거 판단의 정확성을 증명하지 않는다.
3. 안전하게 격리 가능한 동작 검사는 별도로 check --task TASK --watch 소스 --watch 시험 -- 실행파일 인수로 실행한다. 예를 들어 memory-query는 빌드 후 node --test test/recall-index.test.mjs를 사용한다. register에 --ids 근거ID,근거ID로 동일 작업의 성공·감시 일치 근거를 연결할 수 있다. 외부 서비스나 실데이터가 필요하면 실행하지 않는다.
4. 기존 위키와 관련 근거를 대조한다. 같은 결정은 duplicate로 생략한다. 변경된 경우 --target 기존위키ID로 정정한다. 고정 문안이 실제 판단과 다르면 적용하지 않고 기존 propose로 검토 문안을 직접 작성한다. --apply는 검사와 제안까지만 수행한다. 사용자가 확인한 경우에만 별도 approve를 실행한다. 중단 시 report에서 근거와 대기 ID를 먼저 확인한다. INDEX_PENDING이면 doctor와 reindex로 대조한다.
5. 마지막 조사 범위를 검토한 뒤 scan --apply로 데이터 홈 history 아래 프로젝트별 기준 SHA를 저장한다. 다음 scan은 신규 SHA와 후보별 보류·승인 상태를 보여준다. 이력이 달라지면 공통 조상부터 대조하고 공통점이 없으면 전체를 다시 조사한다. 조사 범위 확인은 전체 이력 등록 완료를 의미하지 않는다.
6. 새 프로세스의 report로 열린 인계, 대기 제안, 승인 위키 검색 여부와 연결 근거의 현재 비교를 확인한다. 다음 프로젝트의 루트에서 history isolate --ids 위키ID,근거ID를 실행한다. 마지막 프로젝트는 첫 프로젝트에서 대조한다. 검색어 일치만으로 격리를 판정하지 않는다.

### 로컬 세션 확대 전 격리 검증

실제 세션 수집과 분리해 [P6 검증](../../research/local-session-p6.md)을 실행한다. 빌드 후 `node research/session-rollout.mjs --isolated-v1`은 등록된 여섯 프로젝트의 v1 원본을 확인하고 임시 홈에 바이트 단위로 복사한다. 임시 폴더에는 기존 승인 지식과 근거 사본이 생기므로 공유·동기화되지 않는 로컬 경로를 사용한다. 정상 종료와 예외 처리 시 시험용 홈을 폐기한다. 호스트 파일을 탐색하지 않는다.

이 검증에서는 원격 없는 임시 저장소와 합성 JSONL을 사용한다. 기존 검색 결과, 프로젝트 경계, 확정 턴 추가, 반복 수집과 재색인을 확인한다. 첫 프로젝트의 실제 호스트 재사용과 해당 프로젝트의 검토가 끝나야 실홈 이관을 시작할 수 있다. 검토 시 호스트·프로젝트별 선택 범위와 제외 사유, 예상 바이트를 확인한다. 적용 전 백업과 격리 복원으로 같은 범위를 검증한다. 입력 또는 대상이 바뀌면 미리보기를 다시 수행한다. 실홈 적용 후 기존 위키, 타 프로젝트 ID 차단, 다음 수집의 추가분을 확인하고 다음 프로젝트로 진행한다.

### 실제 세션 인수 체크리스트

1. 원격 main과 로컬 main의 전체 SHA를 대조한다. 해당 SHA의 설치 영수증, 파일 해시, 네 호스트의 설정 진단이 모두 맞으면 재설치나 사용자 설정 변경 없이 그 실행 파일을 사용한다. 진단 통과와 새 세션에서의 자연어 도구 사용은 구분한다.
2. 지정한 등록 루트와 종료 턴이 확인된 입력 하나에서 scan, import --dry-run을 수행한다. 첫 프로젝트에서 범위·건수·보호 처리·예상 용량을 검토하고, 기존 기록을 바이트 단위로 보존한 별도 홈에서 같은 범위의 적용, 재실행 신규 0건, 원본 없이 색인과 사건 복원을 확인한다. 실홈 적용은 프로젝트별 검토 범위의 명시적 승인을 받은 뒤에만 하며, 입력·설치 SHA·홈·바인딩·digest가 바뀌면 다시 검토한다.
3. 기존 시험 세션을 개발 결정으로 다시 등록하지 않는다. 도구 실행과 사용자의 실제 결정을 구분한다. 좁은 발화 묶음만 시험한 경우 그 격리 사본의 수집 위치를 실홈에 옮기거나 전체 세션을 대체하지 않는다. 실제 검사로 작업 경험을 파생하고 별도의 승인 전에는 위키로 올리지 않는다.
4. 새 실제 호스트 세션에서 승인된 신규 결정의 검색, 상세 근거 조회와 최종 답변 반영을 확인한다. SDK 직접 호출, 호스트의 합성 데이터 자동 조회, 실제 결정의 호스트 재사용을 각각 기록한다. 첫 프로젝트 재사용과 검토가 끝나면 한 프로젝트씩 확대한다. 기존 승인 위키와 타 프로젝트 접근 차단, 중복 0건을 재확인한다.
5. Antigravity CLI/앱은 출처별로 명시 승인한 대화만 파일 전체와 사본을 대조해 공개 발화를 순서대로 수집하며, 지원 범위가 바뀌면 새 digest로 재승인하고 미승인·미지원 출처는 수집하지 않는다. 전체 홈 복사, 설정·인증 파일 복사, 비공개 원고·문항·상담 본문 등록, 개인 원격 전송을 후속 조치로 자동 실행하지 않는다.

#### 2026-12-13 Windows 운영 확인

- 원격 및 로컬 main `0dfc409` 설치본의 영수증 대상 파일 37개 해시가 일치했다. Codex, Claude Code, Antigravity, Qwen Code 설정 진단은 configured였다. PATH나 호스트 설정은 바꾸지 않았다.
- 기존 여섯 운영 홈 바인딩과 격리 복원본에서 각각 승인 위키 13/13건 검색·상세 조회와 타 프로젝트 위키 ID 65/65건 비노출을 확인했다.
- 첫 프로젝트의 실제 기록 두 사건을 격리해 원본 없이 복원하고, 검토한 결정 한 건만 격리본에서 승인했다. 독립된 Codex·Claude Code·Qwen Code 세션이 각각 3회 자동 검색과 상세 조회를 수행해 정확한 결정과 위키 ID를 답변에 반영했다.
- 승인받은 첫 Codex 세션 한 개를 로컬 운영 홈에 적용했다. 사건 369건을 저장했고 재확인 시 신규 0건이었다. 기존 원본을 바꾸지 않았고 다른 프로젝트 다섯 곳에서 새 세션 열람을 차단했다. 작업 경험 1건과 미승인 위키 후보 1건을 만들었고 신규 후보는 운영 기본 검색과 상세 API에 노출되지 않았다. 적용 후 6개 프로젝트의 기존 위키 검색·열람 13/13과 프로젝트 격리 65/65를 다시 확인했다.
- Antigravity CLI는 격리 서버에서 검색과 상세 읽기 실행을 확인했지만 프로세스 오류로 최종 답변 반영을 확인하지 못했다. Antigravity CLI·앱 세션의 원본 이관, 나머지 다섯 프로젝트 확대와 운영 위키 승인은 별도 검토가 필요하다. 원격으로 전송하지 않았으며 출처 원문, 원래 식별자, 로컬 수집 범위와 검토값은 제품 저장소에 넣지 않는다.

#### 2026-12-13 Windows 운영 확대

- 후속 요청 범위에서 나머지 다섯 바인딩에 확인한 실제 Codex 세션을 한 개씩 저장했다. 584건을 추가하고 본문 42건은 제외했다. 첫 이관을 포함하면 운영 홈 여섯 프로젝트에 세션 6개, 사건 953건이다. 같은 입력 재검사에서 신규 0건, 기존 원본 파일 변경 0건이었다.
- 각 프로젝트에서 원본 없이 복원한 결과를 대조하고, 최종 저장 구간에 연결한 검사와 작업 경험을 만들었다. 운영 홈의 실제 `memory_recall`, `memory_read`, 선택형 `memory_episode_v1`를 여섯 프로젝트에서 실행했다. 새 검사 근거 타 프로젝트 조회 30건은 차단됐고, 미승인 후보는 기본 검색·상세 읽기에 표시되지 않았다.
- 다른 도구와 원문을 노출하지 않는 읽기 전용 연결을 사용했다. 새 Claude Code 세션 6개에서 검색→상세 읽기→작업 경험 조회를 거쳐 실제 검사의 범위·근거 ID를 답변에 반영했다. 이 결과는 저장과 후속 사용을 검증하며, 과거 프로젝트 기능의 재검증이나 기본 에이전트 설정에서의 무힌트 검색을 의미하지 않는다.
- 확대 후 사용자가 검토한 블로그·리포트 품질 기준 두 건만 운영 위키에 승인했다. 새 Codex와 Claude Code에서 각각 두 건을 실제 운영 홈에서 검색하고 상세 읽어 답변에 반영했다(4/4). 승인 위키 두 건의 다른 프로젝트 접근 10건은 모두 차단됐다.
- 이 범위는 승인된 실제 표본 이관이다. 전체 과거 로그, 주기 수집, Antigravity 원본 어댑터, 외부 전송은 포함하지 않는다. 장기 지식은 후보의 별도 검토와 승인으로 관리한다.

## 검증 상태

격리 설치 시험은 임시 홈과 Git 저장소 6개, 합성 이력, 설치한 CLI와 SDK stdio를 사용한다. PATH는 Process 범위에서만 시험한다. 기존 설정 복원과 승인 전 비노출, 승인 후 새 프로세스 조회 및 다음 프로젝트의 ID 차단을 확인한다.

Qwen 전환 시험은 빌드 경로에서 별도 패키지 설치 경로로 전환하며 충돌, 이전 digest 거부, 복원과 재적용을 확인한다. settings.json에 등록된 명령으로 SDK stdio를 열어 승인 위키를 검색하고 읽는다. 일반 serve 등록 충돌은 별도 setup 시험에서 확인한다. 실제 Qwen Code의 자연어 도구 선택은 별도 검증 항목이다.

2026-12-13 Windows, Node 24.18.0에서 위 시험을 통과했다. 프로젝트마다 첫 후보 한 건을 등록했다. 별도 임시 main에서 만든 패키지도 새 경로에 설치해 moonmem.cmd init을 확인했다. npm 11.16.0은 --offline을 지정해도 npm 자체 업데이트 조회를 시도했다. 외부 실행과 내부 설치에서 알림을 끈 뒤 설치 로그에 HTTP 요청이 없었다.

같은 환경에서 a958bb6의 추적 소스를 별도로 빌드하고 MOONSHOT_MEMORY_BENCH_PREVIOUS에 해당 CLI 경로를 지정해 `node research/recall-benchmark.mjs`를 실행했다. 기존 형식의 같은 기록과 ID로 두 stdio 연결을 번갈아 호출했다. 단위는 ms다.

| 기록 수 | 빌드 | 첫 연결 포함 1회 | 반복 20회 p50 | 반복 p95 |
|---|---|---:|---:|---:|
| 1,000 | a958bb6 | 492.3 | 10.9 | 12.2 |
| 1,000 | 설치·이력 추가 | 529.0 | 11.0 | 13.3 |
| 10,000 | a958bb6 | 522.0 | 17.5 | 18.2 |
| 10,000 | 설치·이력 추가 | 528.5 | 17.3 | 18.7 |

반복 조회와 인계 저장 직후 recall, read, resume 결과는 모두 일치했다. 반복 p95는 각각 1.1ms와 0.5ms 증가했다. 첫 연결은 규모별 한 번만 측정했다.

실제 main 반영·개인 설치·사용자 PATH 변경·네 호스트 실제 호출·첫 프로젝트의 에이전트 간 재사용·추가 다섯 프로젝트 이력 조사 및 승인·외부 원격 송수신·실서비스와 모델 평가·Linux 실증은 NOT_RUN이다. 이 결과를 실사용 출시 승인으로 해석하지 않는다.

## 네 호스트 수집 운영 계약 (2026-12-14)

### 첫 수집을 직접 실행하고 예약하기

등록한 checkout에서 아래 첫 명령으로 [범위 파일](CLIENTS.md)을 검토한다. 첫 실행까지 동의할 때만 두 번째 명령에 방금 확인한 digest를 넣는다. 원본의 경로나 내용이 달라져 거부되면 다시 미리본다.

~~~text
moonmem session sync start --source <범위 파일> --dry-run
moonmem session sync start --source <범위 파일> --apply <digest>
moonmem session sync status
~~~

결과의 run과 status의 collection·derivation을 대조한다. 부분 턴이나 잘림은 호스트가 기록을 완성한 후 다시 실행한다. 확정분은 유지한다. 파생 실패·중단 또는 실행 누락은 `moonmem session sync run` 한 번으로 미처리 구간을 대조한다. 충돌은 근거와 귀속을 검토한다. 범위 변경에는 새 미리보기와 승인이 필요하다.

Windows에서 매일 현지 00:00 실행을 원하면 `moonmem session sync schedule --dry-run`으로 프로그램·인수·작업 디렉터리와 작업 이름을 확인한다. 예약 계정에도 같은 데이터 홈이 설정돼 있어야 한다. 동의한 경우에만 `moonmem session sync schedule --apply <예약 검토값>`으로 등록한다. 일반 사용자 로그인 중에 실행하며 누락 보충을 켜고 절전 해제와 중복 실행은 끈다. 설치본의 scheduled 진입점이 바인딩과 동의를 대조한 다음 같은 runSync를 실행한다. 기존 동명 작업을 덮어쓰지 않는다.

일반 status의 schedule.approved는 로컬 동의다. registration은 기본 unchecked다. `moonmem session sync status --diagnose`에서 Windows 작업 동작의 일치 여부·상태·마지막 실행 시각과 결과를 확인한다. last_invocation_at은 예약 경로에서 수집을 확정한 시각이다. 수동으로도 같은 경로를 호출할 수 있어 이것만으로 실제 예약 인수를 판정하지 않는다. S3의 실예약 실행은 NOT_RUN이다.

예약만 해제하려면 `moonmem session sync unschedule --dry-run`으로 확인한 뒤 `moonmem session sync unschedule --apply <해제 검토값>`을 실행한다. 수동 수집은 가능하다. pause는 같은 범위 재활성화 전까지 양쪽 실행을 차단한다. disable이나 범위 변경은 로컬 예약 동의를 해제하지만 OS 작업은 남을 수 있다. 설치본·범위 변경 전에 기존 예약을 해제한다. 등록 직후 중단됐거나 OS 해제가 실패했다면 --diagnose로 동작을 대조하고 같은 설치본에서 해제한다.

### 범위만 승인하고 수동 실행하기

1. 등록한 프로젝트 루트에서 [범위와 대화 매핑](CLIENTS.md)을 확인한다. Codex·Claude·Qwen·AGY의 수집 범위는 `moonmem session sync enable --source <범위 파일> --dry-run`으로 검토한 뒤 같은 명령에서 `--dry-run`을 `--apply <digest>`로 바꿔 승인한다. AGY CLI와 앱은 각각 대화별로 명시 승인한다. 이전 승인의 지원 범위가 달라지면 변경 내역과 새 digest를 확인한다.
2. 수동 실행은 `moonmem session sync run`을 쓴다. `moonmem session sync status`로 출처별 성공·부분·보류를 확인한다. AGY는 파일 전체와 모든 승인 사본을 다시 대조하고 공개 발화를 순서대로 저장한다. 종료 근거가 없는 대화도 저장할 수 있다. 같은 입력으로 재실행하면 신규 사건이 0건이어야 한다.
3. 자정 실행은 기본으로 꺼 둔다. 수집 승인과 별도로 사용자가 동의할 때만 위의 `session sync schedule` 절차를 따른다. 예약에 승인 명령이나 digest를 넣지 않는다. 예약 명령은 호스트 훅을 등록하지 않는다.
4. 예약을 해제해도 수동 실행 권한은 유지한다. 수집을 `pause` 또는 `disable`하면 예약 호출도 쓸 수 없다. 범위나 바인딩이 달라지면 예약으로 재승인하지 않는다. 예약 실행 이력과 실제 수집 결과는 따로 확인한다.

승인한 대화에 발화가 추가될 때마다 재승인할 필요는 없다. 새 대화는 기존 매핑에 없으면 `PROJECT_UNKNOWN`으로 보류한다. 출처별 매핑을 검토하고 새 digest로 승인한다. 공개 행 오류나 미완성 끝줄로 `held`가 늘면 원본을 수정하지 말고 호스트 기록이 완성된 후 같은 명령으로 다시 대조한다. [격리 인수표](../../research/session-agy-acceptance.md)는 실제 화면·예약 검증과 구분한다.

### 기존 Windows 수동 등록에서 이전하기

아래는 과거에 직접 등록한 작업을 식별하기 위한 기록이다. 기존 `run` 작업은 제품 예약 동의와 해제를 확인하지 않는다. 먼저 해당 작업을 중지하고 실행 종료를 확인한다. 새 등록은 위의 `schedule` 절차를 사용한다. 새 동작은 `session sync scheduled <binding-id>`이며 `status --diagnose`에서 확인한다. 이전 작업과 새 작업을 동시에 켜지 않는다.

수집 요청을 받으면 먼저 바인딩과 범위를 확인한다. 승인 범위가 없으면 승인 미리보기에서 멈춘다. 수동 실행과 예약 실행은 체크포인트를 공유한다. 날짜 필터가 없으므로 어제 자료만 수집한다고 안내하지 않는다. 선별 이관은 별도로 `session scan`·`import` 또는 `session batch`에서 검토한다. 조회 도구는 수집을 시작하지 않는다. 기존 `--interval`과 `--cycles`는 명시 실행에만 사용한다.

예약 중에도 수동 실행할 수 있다. PC가 꺼져 있으면 다음 수동 또는 예약 실행에서 누락분을 대조한다. 경합 시 기존 상태를 덮어쓰지 말고 실행이 끝난 뒤 상태와 다음 실행의 신규 건수를 확인한다. 경합과 입력 오류를 구분한다. 루트 이동·계정·바인딩 변경 시 예약을 끄고 재확인한다. 자동 재바인딩·승인·무한 재시도는 설정하지 않는다. 공유 로그에서 원문·대화 ID·개인 경로를 제외한다. 유휴 시간 경과 후에도 다음 경계 검사가 있어야 파생 기록을 만들 수 있다.

먼저 예약 없이 등록 루트에서 `moonmem session sync status`의 프로젝트와 활성 범위를 확인한다. `moonmem session sync run --dry-run`을 검토하고 수동 실행을 확인한다. 예약에 동의하지 않으면 여기서 끝난다. 여러 프로젝트를 순회하는 전역 작업은 만들지 않는다.

1. 작업 스케줄러에서 기존 작업의 프로그램·인수·시작 위치를 확인한다. [실행 동작](https://learn.microsoft.com/en-us/windows/win32/taskschd/execaction)의 node.exe, 설치본 경로와 checkout 루트를 대조한다. 이전 작업은 인수가 `session sync run`으로 끝난다. 경로만 보고 다른 작업을 변경하지 않는다.
2. 새 등록의 [작업 설정](https://learn.microsoft.com/en-us/windows/win32/taskschd/tasksettings)에서 로그인한 일반 사용자, 00:00, 중복 실행 무시, 누락 보충(`StartWhenAvailable`), 절전 해제 꺼짐을 확인한다. 전원 정책과 실제 보충 시각은 별도 확인한다. 여러 날을 놓쳐도 마지막 확정 위치 이후만 대조하며 AGY는 파일 전체를 다시 읽는다.
3. 작업 스케줄러의 다음 실행 시각·마지막 실행 시각·결과·기록과 같은 루트의 `moonmem session sync status --diagnose`를 함께 본다. 종료 코드 0이어도 출처별 `blocked_reason`, `held_files`, `partial_sessions`, `last_success_at`을 확인한다. `SCOPE_CHANGED`나 `UNBOUND`면 작업을 중지하고 범위와 바인딩을 다시 확인한다.

### 변경 전 검증 기록

2026-12-14 Windows, Node 24.18.0에서 격리 worktree HEAD와 로컬 main은 모두 `14f9f3adc30bf881d21215c3905508c210ae036a`였다. 추적 파일 차이는 없었다. `npm.cmd ci --offline --no-audit --no-fund`로 잠금 파일 기준 97개 패키지를 설치했다. 각 명령의 제한은 60초다. 재검사는 프로세스의 TEMP와 TMP만 worktree의 `.npm-cache/tmp`로 지정했다.

| 명령 | 기본 환경 | 임시 경로 지정 |
|---|---|---|
| `npm.cmd run typecheck` | PASS | PASS |
| `npm.cmd run build` | PASS | PASS |
| `npm.cmd test` | FAIL (임시 디렉터리 생성 EPERM 확인) | TIMEOUT |
| `npm.cmd run test:stdio` | PASS 2/2 | PASS 2/2 |
| `npm.cmd run test:package` | TIMEOUT | PASS 1/1 |
| `py -3 -B docs/sot/verify.py` | PASS | PASS |

시간을 초과한 시험은 합격 여부 미확인이다. 실제 AGY 화면 대조, 예약 등록·실행과 절전 복귀, 실홈 수집은 NOT_RUN이다. 아래 과거 기록의 실측 시점과 판정은 유지한다.

## 세션 확대 인수 절차

[기준선](../../research/session-completion-baseline.md)의 과거 운영 표본과 현재 실행 결과를 분리한다. 아래 순서는 [인수 계약](../SOT.md)을 적용할 때 사용한다.

1. 기준선 표 순서로 프로젝트를 하나씩 진행한다. 설치 SHA와 파일 해시, 바인딩·홈, 기존 원본별 해시·건수·용량, 승인·대기·정정, 기준 질의와 금지 ID를 로컬에 고정한다. 기존 승인을 다른 자료나 자동 수집·공유에 확대하지 않는다.
2. 출처별 미리보기와 예상 용량을 검토한다. 백업 후 격리본에서 적용·재적용·호스트 분리·재색인·순서와 분기 및 근거 대조를 수행한다. 실홈 원본을 제거하지 않는다. 승인 범위와 digest가 같을 때만 적용한다.
3. 오배정·보호 자료 유입·기존 원본 변경이면 해당 묶음의 쓰기와 파생을 즉시 멈춘다. 영향 참조는 로컬에서 대조한다. 중단 시 확정 묶음과 수집 위치를 비교하고 격리 복구를 검증한다. 잘못된 후보는 보류하고 승인된 오류는 정정한다.
4. 실제 검사와 경험·후보를 검토하고 승인 전후 재사용과 프로젝트 격리, 다음 추가분을 확인한다. 결정이 없으면 사유만 남긴다. 자료가 없는 조합은 확인 근거를 남기고 성공에서 제외한다. 미지원 출처가 독립 시험을 막지 않는다.

프로젝트와 출처별로 발견 파일·식별 불가 파일·고유 세션·기존·신규·부분·보류·제외·신규 사건·본문 보류와 마스킹·재실행 신규·잔여 사유를 기록한다. 경험·후보·승인·대기·정정은 별도 집계한다. 최종 보고에 15항목 판정, 대조표, 실제 호스트 성공 횟수, 성능 비교, 검토 대기와 미지원 범위를 포함한다.

### 세션 완료 격리 검증 현황 (Stage 8–9)

2026-12-13 Windows, Node 24.18.0 격리 작업 트리에서 [6개 프로젝트 대조](../../research/session-project-reconciliation.md)와 [최종 인수 보고](../../research/session-completion-acceptance.md)를 검증했다. 기존 [기준선](../../research/session-completion-baseline.md)과 [P5](../../research/local-session-p5.md)·[P6](../../research/local-session-p6.md) 조사 조건은 그대로 보존하며 실홈(`~/.moonshot-memory`)과 사용자 호스트 설정은 변경하지 않았다.

- **격리 6개 프로젝트 × 10개 출처 리허설 (`PASS`)**: `node research/session-rollout.mjs --reconcile-isolated`로 임시 홈에서 6개 프로젝트 109파일·72고유 세션(`6+48+6+6+6`)·182신규 사건·재실행 신규 `0`·자동 승인 `0`·오프라인 L4 재색인 복원·타 프로젝트 위키 `65/65` 및 근거 `65/65` 차단·보호 자료 유출 `0`건을 확인했다. `agy_cli`와 `agy_app`은 각각 `AGY_CLI_NO_READ_ONLY_EXPORT`, `AGY_APP_NO_READ_ONLY_EXPORT`로 fail-closed 유지한다([agy 출처 조사](../../research/session-agy-sources.md)).
- **격리 교차 호스트·승인 경계 검증 (`PASS`)**: 임시 사용자 홈에 4호스트 기본 등록(`codex`/`claude`/`agy` = `serve`, `qwen` = `serve --qwen`)을 적용하고 SDK stdio로 [평가 사례](cases.json)의 6개 고정 질문, `codex → claude → agy → qwen → codex` 순환, 승인 전 비노출·승인 후 노출·정정 후 최신판 교체, 금지 항목 4종 차단과 정상 조회의 L0/호스트/열거 IO 각 `0`회를 확인했다.
- **L0 규모별 교차 벤치마크 (`PASS`)**: `node research/recall-benchmark.mjs`에서 L0 `0`·`1,000`·`10,000`세션(20회 × 3묶음 교차)의 warm `p95` 중앙값은 `15.06`·`14.25`·`14.62ms`(허용 상한 `17.06ms` 이내), 별도 `MOONSHOT_MEMORY_BENCH_REBUILD=1` 실행에서는 `12.94`·`12.14`·`12.63ms`(상한 `14.94ms`, L4 `rebuild_ms` `13.74`·`4,198.63`·`37,738.12ms`)였다. 모든 규모에서 정상 조회의 `io.l0 = 0`, `io.host = 0`, `io.enumeration = 0`을 확인했다.
- **미실행·보류 한계 (`BLOCKED / NOT_RUN`)**: `agy_cli`·`agy_app` 실수집(`BLOCKED`), 실홈 6개 프로젝트 대조·이관(`BLOCKED / NOT_RUN`), 실제 4개 CLI 자연어 72회 재사용(`0/72 NOT_RUN`), `main` 반영·로컬 설치·사용자 위키 승인·개인 원격 공유(`NOT_RUN`)는 완료되지 않았다. [SOT §10](../SOT.md)에 따라 전체 인수 `PASS`를 선언하지 않는다.
