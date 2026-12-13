# 로컬 세션 P2 읽기 전용 검증

2026-12-13 Windows · Node 24.18.0 · P1 기준 0a8a09a6. 실사용 데이터 홈에 세션을 저장하지 않았다. 아래 건수는 한 파일씩 읽은 결과로, 이관 건수나 전체 호스트 지원율을 나타내지 않는다.

## 표본에서 확인한 범위

기존 moonshot-memory 바인딩에서 마지막 턴의 종료 신호가 있는 JSONL을 호스트별로 한 건씩 확인했다. 본문·경로·원래 식별자를 보고서에 남기지 않았다. 역할별 건수는 본문 보류 사건도 포함한다.

| 호스트 | 입력 줄 | 사용자 | 공개 답변 | 도구 호출·결과 | 본문 보류 | 마스킹 |
|---|---:|---:|---:|---:|---:|---:|
| Codex | 1251 | 9 | 38 | 322 | 11 | 2 |
| Claude Code | 69 | 1 | 1 | 6 | 0 | 0 |
| Qwen Code | 12 | 1 | 2 | 4 | 0 | 0 |

세 표본 모두 첫 발화가 사용자였고 사건 시각은 비내림차순이었다. 모든 사건의 프로젝트가 바인딩과 일치했다. Codex는 마지막 도구 결과 뒤 task_complete가 있었다. Claude는 end_turn 뒤 비용 기록이 있었고 Qwen은 마지막 모델 응답이 텍스트로 끝났다. 종료한 턴을 근거로 세션 폐쇄나 작업 완료를 확정하지 않는다. 생성 PC는 미확인이다. 실표본의 의미 단위 민감정보 검수, 실제 Zstd·하위 세션 이관, 네 호스트의 지식 재사용은 NOT_RUN이다.

## 호스트별 선택 규칙

- Codex는 턴과 발화자별로 item_completed의 공개 메시지, 이전 event_msg 메시지, response_item 메시지 순서로 한 표현을 선택한다. 원래 위치로 도구 사건과 합친다. 도구 인수·출력, 개발자 지침, 추론, 완료 통지의 응답 사본은 제외한다. 파일 위치와 압축 여부는 세션 키에 넣지 않는다.
- Claude는 user·assistant 본문의 공개 블록과 도구 메타데이터를 구분한다. api-request-blob, 사고 과정과 첨부를 읽기 결과에서 제외한다. Qwen은 message.parts의 텍스트·함수 호출·결과를 분리한다. real_user 근거가 없는 사용자 역할은 결정으로 취급하지 않는다.
- 하위 지시는 subagent, 요약·인용·재개는 별도 역할로 둔다. 부모와 같은 세션 ID를 쓰면 에이전트 ID로 로컬 하위 키를 만든다. 부모 관계를 식별할 수 없으면 PARENT_UNKNOWN으로 보류한다. 같은 사건 ID의 같은 내용은 한 번만 처리하고 다른 내용은 EVENT_CONFLICT로 중단한다.
- JSONL은 LF가 있는 줄만 읽는다. Node Zstd 스트림은 메모리에서 해제한다. 한 줄 8 MiB, 해제 후 파일 64 MiB까지 지원한다. 불완전한 끝은 pending_bytes로 남긴다. 형식 오류·읽기 중 변경·프로젝트 불일치는 해당 파일만 보류한다. scan은 수집 위치를 갱신하지 않는다.

## Antigravity

설치된 agy 1.5.30에서 agy help conversations, agy conversations list --help, agy acp --help를 확인했다. CLI와 앱의 conversations 디렉터리에는 각각 DB 파일 166개와 292개가 있었다. 파일 수만 확인했고 내용을 열거나 잠금·암호화 설정을 변경하지 않았다.

- CLI는 [대화 관리](https://antigravity.google/docs/cli/conversations/)의 목록·정리·압축을 제공한다. 목록은 사건 본문 내보내기를 제공하지 않는다. [ACP 세션 문서](https://antigravity.google/docs/ide/extensions/acp/)의 load는 이전 확장 기록을 자동으로 가져올 수 있다. 원본 변경 없는 내보내기 경로를 확인하지 못해 AGY_CLI_NO_READ_ONLY_EXPORT로 보류한다.
- 앱 대화는 같은 ACP 문서에서 CLI의 목록과 로드 대상에서 제외된다. [변경 이력](https://antigravity.google/changelog)에 있는 Markdown PDF 내보내기는 파일과 산출물에 적용된다. 앱 대화의 사건·역할·프로젝트를 확인할 공식 읽기 경로는 검증하지 못해 AGY_APP_NO_READ_ONLY_EXPORT로 보류한다.

## 재현

빌드 후 node --test test/session-adapters.test.mjs로 격리 검증한다. 실제 Node Zstd로 압축한 합성 입력, 보관 이동, UTF-8 분할, 형식 전환, 부모·하위 역할, 충돌, 혼합 루트, 손상과 agy 보류를 포함한다. 합성 입력만 P1 저장기에 넘겨 재수집 중복과 원본 순서를 대조한다. 실제 파일의 읽기 전용 검사는 [CLI 계약](../docs/SOT.md)의 session scan을 사용한다.
