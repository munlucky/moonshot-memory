# 세션 수집 후속 기준선 · 2026-12-13

## 코드와 실행 경로

- PASS — 로컬 main, origin/main 추적 참조, 원 checkout, ops/local-session-rollout, Relay 작업 트리의 시작점은 모두 `0dfc40908df6f51c01658633ef507ffbb51bafd3`다. 원격 접속은 하지 않았다. Relay에 없는 SESSION_COMPLETION_PLAN.md는 같은 커밋의 원 checkout에서 1~5절을 확인했다. 작업 트리에는 node_modules가 없어 같은 lockfile의 원 checkout 의존성을 복사했다. npm ls --depth=0에서 5개가 일치했다.
- PASS — Node v24.18.0. 해당 SHA의 로컬 release.json과 tgz SHA-256이 일치했다. 압축본과 배포 빌드 폴더에서 각각 37/37 파일이 배포 기록과 일치했다. 수정 후 작업 트리 빌드는 27개 동일, 9개 줄바꿈 차이, remote.js 1개 구현 차이다. 이 대조는 설치 영수증 검증을 대신하지 않는다.
- BLOCKED — 설치 경로의 installed.json 접근이 거부됐다. 현재 셸 및 새 pwsh -NoProfile에서 Get-Command moonmem.cmd -All 결과는 0개다. 이 환경에서 조회한 User PATH에 두 SHA가 모두 없다. 계획의 사용자 PATH 0dfc409·기존 셸 0616f38과 다르다. 설치 누락 또는 구버전 프로세스로 단정하지 않는다.

| 호스트 | CLI 경로 검색 | 사용자 설정에서 확인한 Node main.js 진입점 | 격리 빌드 tools/list |
|---|---|---|---|
| Codex | codex.exe | 0dfc409 serve | v1 5개 |
| Claude Code | claude.exe | 0dfc409 serve | v1 5개 |
| agy | agy.exe | 0dfc409 serve | v1 5개 |
| Qwen Code | qwen.cmd 미발견 | 0dfc409 serve --qwen | v1 5개 |

설정에서 실행 인수만 대조했다. 두 진입 방식 각각 SDK stdio로 resume·recall·read·handoff·propose를 확인했다. --episodes-v1에서만 memory_episode_v1이 추가됐다. 실행 중인 호스트별 실제 서버 버전·도구 재발견과 일반 답변 시험은 NOT_RUN이다. 설치 경로에 접근 가능한 환경에서 영수증과 파일을 다시 대조한 후 호스트를 새로 시작해 확인한다.

## 운영 자료의 시점과 범위

[P0](local-session-p0.md)의 이관 전 61건과 고정 질의 13개를 대조군으로 쓴다. 각 행의 기존 승인 위키만 허용하고 나머지 프로젝트의 ID를 금지한다. 정확한 대응은 P0 표를 따른다. 아래 세션 열만 후속 운영 기록이다.

| 프로젝트 | P0 기록 | 승인 | 바이트 | 금지 위키 | 후속 Codex 표본 |
|---|---:|---:|---:|---:|---:|
| moonshot-memory | 17 | 3 | 155910 | 10 | 1 |
| moonshot-relay | 12 | 2 | 117152 | 11 | 1 |
| moon-blog | 10 | 2 | 105196 | 11 | 1 |
| ontology-knowledge-platform | 6 | 2 | 91875 | 11 | 1 |
| 공인중개사 시험준비 | 8 | 2 | 94532 | 11 | 1 |
| ai-reunion-saju | 8 | 2 | 94218 | 11 | 1 |

- [P2](local-session-p2.md)의 종료 JSONL 표본은 Codex·Claude·Qwen 순으로 공개 사건 369·8·7건이다. 보류 본문은 11·0·0건이다. 보관·압축·하위 실행은 별도 검증한다. agy CLI·앱은 각각 BLOCKED다. 최초 파일 1,451개는 고유 세션 수가 아니다.
- [P5](local-session-p5.md) 격리 비교의 L0 0·1천·1만 세션 p95 중앙값은 11.47·10.97·11.93ms다. 기준 질문은 [P3 평가표](local-session-p3-evaluation.md)와 [후속 사례](../docs/sot/cases.json)에 고정한다. 신규 승인·정정의 실제 허용 및 금지 ID는 운영 재검증 전에 로컬에서 추가한다.
- [P6](local-session-p6.md)와 커밋된 ROLLOUT 이후 ops 작업 트리의 미커밋 24줄을 대조했다. 당시 설치 파일 37개, 설정 네 곳, 기존 위키 13/13과 격리 65/65를 확인했다는 기록이다. 여섯 표본 369+584=953건, 추가 다섯 곳 본문 제외 42건, 재검사 신규 0건이다. Claude의 선택형 경험 사용 6회와 신규 승인 두 건의 Codex·Claude 재사용 4/4는 기본 CLI 72회에 산입하지 않는다. agy 최종 답변은 미확인이다.
- 계획에만 명시된 후보 5건 중 승인 2·대기 3과 온톨로지 경험 한정 조건을 유지한다. 운영 기록은 승인 2건을 뒷받침한다. 실제 정정은 미확인이다. 현재 연결이 UNBOUND여서 실홈 원본 수·해시·용량·승인 상태·성능 갱신은 BLOCKED다. 재바인딩 후 승인된 환경에서 대조한다. 미확인 증감은 0으로 세지 않는다.

## 저장소 분리 회귀

기존 checkout 검사는 경로 중첩만 막았다. 임시 Git에서 별도 송신 checkout과 바인딩의 origin을 같은 bare 저장소로 지정했을 때 수정 전 미리보기가 통과했다. [공유 시험](../test/share.test.mjs)은 별도 구현 빌드와 바인딩 각각에서 동일 목적지, 상대 경로·file URL·push URL·SSH와 HTTPS 표기를 대조한다. 거부 시 FETCH_HEAD가 없고 원격 끝은 그대로다. 이름만 같은 다른 경로, 정상 개인 전송·복원, 원격 없는 오프라인 흐름도 확인한다. 제품 origin은 전송 대상으로 사용하지 않는다.
