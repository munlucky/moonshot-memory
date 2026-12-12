# P0 · 캐시 만료 인계 비교

2026-12-12 Windows. **부분 실증**. ai-memory의 SQL 세 문장을 실행했다. 설치된 제품을 통한 다섯 과제는 모두 NOT_RUN이다. 이 기록은 출시 판정이나 P0 전체 통과 근거로 쓸 수 없다.

## 별도 검토 환경에서 전달받은 관찰

2026-12-12 Windows 기존 검토 보고서의 기록이다. 3ca0785 별도 아카이브와 b80c0ac의 P0 실행기를 사용했고, 검토자는 공식 ai-memory 3.7.4 ZIP의 SHA-256을 릴리스 digest와 대조했다. 격리된 루프백 서버에 임시로 --enable-api를 적용한 뒤, 같은 Git HEAD에서 바뀐 파일과 E1 실패·E2 성공, H1/H2 목록·취소·재연결을 관찰했다. 본문만 받은 별도 홈 B에서는 주장 조회는 됐지만 누락 근거와 unknown 구조화 표시를 확인하지 못했다. 홈 A/B는 같은 PC다.

이 절은 별도 검토에서 보고된 결과만 기록한다. 이번 마감 후보에서는 외부 제품 재실행이 **0/5 NOT_RUN**이며, 원격 전송이나 두 물리 PC 또는 제품 동등성을 입증하지 않는다. 이 후보의 P0 로컬 검증은 SQL, Moonshot Memory CLI, 모의·합성 시험뿐이다.

## 기준과 환경

HEAD `9994cb6fbb2728d4d089e1bf6551541c2754ed17`에서 [SOT §8](../../docs/SOT.md), [CLIENTS](../../docs/sot/CLIENTS.md), [RELAY](../../docs/sot/RELAY.md), [사례](../../docs/sot/cases.json), [DDL](../../docs/sot/index.sql), [스키마](../../docs/sot/mcp-tools.v1.json), [검사기](../../docs/sot/verify.py)를 전부 대조했다. docs의 기준 대비 차이는 없었다. 비교 대상은 기존 조사에서 지정한 [akitaonrails/ai-memory c1966f8](https://github.com/akitaonrails/ai-memory/tree/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0)이다. Cargo 워크스페이스 버전은 3.7.4다. 설치 버전은 확인하지 못했다.

- `Get-Command ai-memory.exe -All`과 `where.exe ai-memory`에서 실행 파일을 찾지 못했다. [Windows 기본 경로](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/docs/windows.md)인 `%LOCALAPPDATA%\Programs\ai-memory\ai-memory.exe`와 `%USERPROFILE%` 아래 `bin`, `.cargo\bin`, `.local\bin`, `scoop\shims`에도 해당 파일이 없었다. ai-memory 프로세스도 발견되지 않았다.
- Cargo 실행 파일은 있으나 설치 목록 파일 접근이 거부됐다. WSL 목록은 E_ACCESSDENIED, Docker 엔진 파이프는 연결 실패였다. 셸에서 github.com과 api.github.com의 HTTPS 연결이 실패했다. GitHub 커넥터로 고정 원문을 읽었다. 다른 환경의 설치 여부는 미확인이다.
- Git 2.40.1.windows.1, Node v24.18.0, Python 3.14.6을 사용했다. 사용자 홈, 프로젝트 원본, 실제 훅과 MCP 설정에 쓰지 않는다.

## 재현

루트에서 아래 두 명령을 실행한다. 첫 명령은 쓰기 가능한 현재 폴더에 일회용 Git 저장소를 만들고 메모리 SQLite를 사용한다. 두 번째는 문서 계약만 검사한다.

```powershell
py -3 research/p0/replay.py
py -3 docs/sot/verify.py
```

[SQL](handoffs.sql)은 [수동 삽입](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-store/src/ops.rs#L6699-L6727), [목록](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-store/src/reader.rs#L16769-L16809), [취소](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-store/src/ops.rs#L7187-L7208)의 문자열을 추출했다. Rust 포맷 자리는 소유자 미지정 분기, 상태 필터 사용, 한도 12로 펼쳤다. [재현 코드](replay.py)는 축약 테이블과 합성 ID를 쓴다. 원본 마이그레이션, 인증, 감사, 트랜잭션 경계, MCP 직렬화와 훅은 시험하지 않았다.

| 과제 | 실행해서 확인한 범위 | v1 판정 기준 |
|---|---|---|
| 동일 HEAD 수정 | Git HEAD `7dffa75fef9db8a2b371d843a7c13f81b47cf860` 유지. `cache.cjs`만 변경. SHA-256 앞 12자 `f9da9eee10ee` → `c4dd9a3dded1` | 수정 후 E1은 changed. 같은 커밋을 이유로 matched를 반환하면 실패 |
| 두 작업 | 같은 프로젝트에 수동 H1(T1), H2(T2) 삽입. open 조회 두 번 모두 H2,H1. T1/T2는 본문에 넣은 표식 | 작업 생략 시 choose_task. 명시한 T1만 재조회 가능해야 함 |
| 출처 없는 PC | 별도 v1 DB에 미승인 D1과 E2 참조만 투입. LEFT JOIN으로 E2 누락 확인. 실제 전송과 ai-memory 복원은 NOT_RUN | 누락 ID E2와 unknown을 표시. 수신자 승인 전 기본 위키 검색 제외 |
| 취소 | H2 취소 UPDATE 영향 행 수 1, 반복 시 0. expired에서 H2, open에서 H1 확인 | 명시적 close로 해당 끝만 비활성화. 조회는 상태 불변 |
| 실패 후 성공 | now=ttl=10에서 `>` 검사 종료 1, `>=` 수정 후 0. H1 조회에서 두 종료 코드가 요약문에 남음 | E1 failed와 E2 passed를 독립 근거로 복원. 현재 E2 파일 일치는 새 성공을 뜻하지 않음 |

계약 검사 PASS. 스키마 10개, 사례 18개, 성공 응답 12개, 거부 입력 7개, 링크·DDL·FTS5를 확인했다.

## 동일 입력으로 실행한 Moonshot Memory P1

2026-12-12에 PATH와 위 Windows 설치 후보 5곳을 다시 확인했다. ai-memory 실행 파일은 발견되지 않았다. **ai-memory 실제품 실행은 0/5이며 P0는 미완료다.** 아래 결과는 [P1](../P1.md) CLI 쪽의 비교 자료다.

```powershell
npm run build
py -3 research/p0/replay.py --moonmem
```

기존 SQL 시험과 별도의 임시 저장소에서 같은 Git 과제를 반복했다. 두 실행의 HEAD와 수정 전후 SHA-256이 각각 같았다. CLI가 기록한 cache.cjs와 test.cjs의 해시를 Python으로 직접 계산한 값과 대조했다.

| 과제 | Moonshot Memory CLI 관찰 | ai-memory 실제품 |
|---|---|---|
| 동일 HEAD 수정 | E1 검사 직후 matched, 수정 후 resume에서 changed | NOT_RUN |
| 두 작업 | resume 두 번 모두 choose_task와 T1·T2 반환 | NOT_RUN |
| 출처 없는 PC | 같은 PC의 빈 홈 B에 합성 H1만 배치했다. 재색인 후 H1은 unknown, source_ids에 E1·E2 유지, checks는 0건 | NOT_RUN |
| 취소 | T2 끝만 close하고 재색인한 뒤 T1의 인계와 검사 응답이 종료 전과 일치 | NOT_RUN |
| 실패 후 성공 | 서로 다른 ID로 E1 failed/changed와 E2 passed/matched 복원 | NOT_RUN |

홈 B는 누락 근거 판정만 시험한다. 실제 두 PC 간 전송, Git packet 검사, 위키 신뢰와 승인, ai-memory 복원은 검증하지 않았다. 제품 간 우열과 대체 가능성은 판정하지 않는다.

## 실제 제품에서 남은 재현 순서

실제품 시험에는 EXE 또는 ZIP 한 개와 해당 파일의 `--sha256`을 함께 지정한다. 빈 값(`--sha256=`)이나 파일과 해시 중 하나만 지정하면 SQL 시험 전에 종료 코드 2로 중단한다. 둘 다 생략하면 실제품 시험은 NOT_RUN이다.

[v3.7.4](https://github.com/akitaonrails/ai-memory/tree/v3.7.4)의 [Windows 배포 절차](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/.github/workflows/release.yml#L264-L316)는 ai-memory-windows-x86_64.zip의 SHA-256을 제공한다. 공식 배포 출처에서 확인한 ZIP 해시 64자리와 해당 파일을 다음처럼 사용한다. Python 3.11 이상과 루트 잠금 파일의 Node 의존성이 필요하다.

```powershell
py -3 research/p0/replay.py --ai-memory-zip $releaseZip --sha256 $trustedZipSha256
```

ZIP을 먼저 검증하고 루트의 ai-memory.exe 한 건만 임시 폴더에 복사한다. 이때 출력하는 실행 파일 해시는 관찰값이다. 실행 파일만 따로 제공받은 경우에는 신뢰할 수 있는 출처에서 별도로 확인한 **실행 파일 자체**의 SHA-256을 사용한다.

```powershell
py -3 research/p0/replay.py --ai-memory $verifiedExe --sha256 $trustedExeSha256
```

[실행기](replay.py)는 해시 불일치 시 바이너리를 실행하지 않는다. 버전을 검사한 뒤 새 임시 홈에서 루프백 HTTP 서버를 실행한다. 서버마다 임시 인증값을 만들고 사용자 설정과 모델 키를 전달하지 않는다. 종료 시 시험 서버와 임시 폴더만 정리한다. [호출 코드](product.mjs)는 SDK로 해당 서버의 도구 목록을 확인한다. [CLI 원문](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-cli/src/cli.rs)의 serve와 check-diff 인수를 사용한다.

- A page와 B manual claim only의 samePage는 쓰기와 재조회에서 같은 경로와 비어 있지 않은 동일 page_id를 받았는지 표시한다. bodyVisible과 claimVisible은 읽은 본문에서만 검사한다. [쓰기 결과](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-mcp/src/server.rs#L6255-L6259)와 [읽기 결과](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-mcp/src/server.rs#L7082-L7092)를 대조했다.
- E1과 E2 각각에서 cache_changed는 변경 목록에 cache.cjs가 있는지, page_matched는 출처를 등록한 페이지가 변경 후보로 나왔는지를 뜻한다. source_matched는 해당 페이지의 [matched_source_files](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-cli/src/commands/check_diff.rs#L19-L37)에 cache.cjs가 있는지 표시한다. page_matched를 Moonshot의 현재 파일 일치 판정으로 해석하지 않는다.
- bothListedTwice, historyInSummary, listedFields는 두 번의 목록에서 두 ID 유지, 실패와 성공 요약 보존, 선택한 구조화 필드 유무를 구분한다. sameId, cancelled, expired는 [취소 응답](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-mcp/src/server.rs#L8286-L8360)을 나타낸다. 첫 취소가 성공했을 때만 같은 ID로 반복한다. 새 연결에서 onlyT1과 historyRetained로 잔여 작업과 본문 보존을 따로 확인한다.
- B에는 원본 코드나 E2 없이 D1 문장을 수동으로 입력한다. claimVisible과 두 필드 검사 결과는 해당 읽기 응답에만 적용한다. 별도 PC, 제품 자체 전송, 다른 이름의 필드나 자유문에 나타난 경고는 별도 확인이 필요하다.
- 실행기는 관찰값을 출력한다. 종료 코드 0만으로 동등성이나 P0 통과를 선언하지 않는다. 서버 기동 후 개별 MCP 호출 단계나 check-diff가 중단되면 INTERRUPTED를 출력한다. 선행 결과가 없는 종속 시험은 NOT_RUN으로 표시한다. 가능한 후속 단계를 마친 뒤 실패 종료한다. 버전·해시·서버 시작이나 Git 준비 실패는 실행을 중단한다.

실행기는 A와 B 각각에서 `serve --transport http --bind 127.0.0.1:<임시 포트> --enable-api --no-watcher --workspace default --project p0 --mcp-tool-profile full`을 사용한다. API는 이 격리된 시험 서버에서만 켠다. `check-diff`는 같은 홈과 루프백 주소를 사용한다.

`node --test research/p0/driver.test.mjs`는 합성 SDK 서버에서 호출·재연결·응답 추출 1건 PASS다. `py -3 -B research/p0/test_replay.py`는 [합성 제어 흐름 시험](test_replay.py) 6건 PASS다. 옵션 오류의 조기 종료, 모의 프로세스에 전달된 루프백 주소와 API 인수, EXE와 ZIP 해시 불일치 차단, 루트 실행 파일만 선택, 중첩 경로만 있는 ZIP 거부, 취소 실패 후 재조회·B 관찰 지속과 실패 반환을 확인했다. 실제 ai-memory 서버 기동과 check-diff는 NOT_RUN이다.

검증된 실행 파일의 경로와 버전을 먼저 기록한다. 깨끗한 두 환경 A/B에서 별도 데이터 홈을 사용하고 훅 자동 수락을 끈다. 실제 개인 저장소를 연결하지 않는다. 아래에서 H1/H2는 begin이 반환한 실제 ID로 교체한다.

1. A에서 재현 코드와 같은 파일을 커밋한다. E1을 실행하고 `memory_write_page`의 `source_files`에 cache.cjs와 커밋을 지정한다. 수정 전후 `ai-memory check-diff --base HEAD --json`과 인계 목록을 각각 비교한다. E2 실행 뒤에도 HEAD는 고정한다.
2. 같은 프로젝트에서 `memory_handoff_begin`으로 T1의 두 결과와 T2의 문서 작업을 각각 작성한다. `memory_handoff_list`를 두 번 호출해 ID, 작업 선택 필드, 본문, 결과별 근거와 비교 상태를 대조한다. accept는 호출하지 않는다.
3. B에는 D1 설명과 E2 식별자만 전달하고 원본 E2와 체크아웃은 제공하지 않는다. B에서 페이지 조회와 출처 확인을 수행해 누락 표시와 조회 실패를 구별한다. 제품이 지원하는 전달 단위와 수동 작업을 기록한다.
4. A에서 `memory_handoff_cancel`로 H2를 취소하고 같은 ID로 취소를 반복한다. 새 연결에서 H1만 열려 있는지, 실패·성공 각각을 원본으로 다시 읽을 수 있는지 확인한다. 단계별 응답에서 합성 ID와 판정만 기록한다.

## 재사용 범위

- [인계 API](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-mcp/src/server.rs#L7975-L8051)의 비소비 목록과 ID별 취소를 회귀 시험 기준으로 재사용한다. accept는 상태를 바꾸므로 resume에 연결하지 않는다. 목록 순서만으로 작업을 고르지 않는다.
- [파일 검사](https://github.com/akitaonrails/ai-memory/blob/c1966f80cb8f4d8766d8dbb8e97d9a5c29c1e9e0/crates/ai-memory-consolidate/src/source_files.rs#L134-L254)는 작업 파일과 기록 커밋의 blob을 대조하며 저장소가 없거나 커밋을 해석할 수 없으면 결과가 비거나 해당 항목을 건너뛴다. 변경 목록은 검토 후보로 쓸 수 있다. 빈 목록을 matched로 해석할 수 없다. 같은 HEAD의 서로 다른 검사 시점을 구분하려면 검사별 감시 해시가 필요하다.
- 본문에 쓴 결과만으로는 근거별 복원과 누락 판정을 입증할 수 없다. v1의 독립 근거, 명시적 인계 연결, closure, 승인과 Relay 사본 경계를 유지한다. 제품 의존성 추가와 어댑터 대체 여부는 실제품 비교 전까지 보류한다.

## 1a0d16f 기준 재확인

2026-12-12 Windows에서 Get-Command, where.exe, 위 설치 후보 5곳을 재확인했다. 실행 파일을 찾지 못했다. github.com의 releases와 api.github.com의 releases/latest는 curl 종료 7로 연결되지 않았다. 검증된 바이너리를 확보하지 못해 실제품 비교는 0/5 NOT_RUN이다. [Git 패킷 시험](../P4.md)은 Moonshot의 수신 동작만 확인한다.

## 5e5eb34 기준 추가 설치 경로 점검

기존 PATH와 후보 5곳 외에 Program Files 및 Program Files (x86)의 ai-memory, 사용자 WinGet Links, Chocolatey bin, Scoop apps/ai-memory/current, C:\dev\ai-memory\target\release에서 ai-memory.exe를 확인했다. 접근 가능한 경로에서 발견하지 못했다. 실행 중인 동명 프로세스와 HKCU·HKLM의 Windows Uninstall 목록에서도 일치하는 항목을 확인하지 못했다. 다른 경로 또는 접근 제한 영역의 설치 여부는 모른다. 실제품 시험 0/5 NOT_RUN을 유지한다.

## f959e03 기준 오프라인 확보 점검

Cargo registry의 src와 cache에서 ai-memory 항목은 각각 0건이었다. Cargo git/checkouts는 없었다. 작업 트리와 Downloads, Desktop, 사용자 .cache, C:\dev 직속에서 ai-memory ZIP을 찾지 못했다. GitHub 커넥터로 v3.7.4의 Cargo.toml과 고정 커밋의 배포 절차를 확인했다. 원문 조회만 가능했고 실행할 배포물은 확보하지 못했다. P0 실제품 0/5 NOT_RUN이다.
