# Moonshot Memory

[![CI](https://github.com/munlucky/moonshot-memory/actions/workflows/test.yml/badge.svg)](https://github.com/munlucky/moonshot-memory/actions/workflows/test.yml)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](../LICENSE)

[English](../README.md) | **한국어**

**코딩 에이전트에게 한 번만 말하세요. 다음 세션은 어느 에이전트로 열어도 이미 알고 있습니다.**

Moonshot Memory는 **Claude Code**, **Codex**, **Qwen Code**, **Antigravity**가 함께 쓰는 장기 기억을 내 컴퓨터에 둡니다. 평소 대화에서 스스로 배우며, 저장소에 파일을 추가하지 않고 계정도 외부 서버도 필요 없습니다.

[빠른 시작](#빠른-시작) · [지원 에이전트](#지원-에이전트) · [동작 방식](#동작-방식) · [기억하는 내용](#다음-세션이-받는-것) · [데이터와 개인정보](#데이터와-개인정보) · [자주 쓰는 명령](#자주-쓰는-명령) · [문서](#문서)

```text
월요일, Claude Code   나        앞으로 여기서는 npm 말고 pnpm을 써.
월요일, 잠시 뒤        ...       세션이 조용해지면 내가 한 말 그대로 규칙이 됩니다
화요일, Codex         에이전트   새로 기억했습니다: npm 말고 pnpm. 틀리면 "undo"라고 하세요.
                     나        어제 하던 작업 이어서 해줘.
                     에이전트   캐시를 디스크로 옮기던 중입니다. 메모리에 두는 방법은 2GB에서 포기했고, 다음은 ...
```

## 지원 에이전트

| 에이전트 | 기억 주입 (Hook) | MCP 도구 | 자동 학습 (규칙·작업 카드) | 비고 |
| --- | :---: | :---: | :---: | --- |
| **Claude Code** | 지원 | 지원 | 지원 | 전체 기능 지원 |
| **Codex CLI** | 지원 | 지원 | 지원 | `/hooks`에서 새 훅 1회 승인 필요 |
| **Qwen Code** | 지원 | 지원 (`--qwen`) | 로컬 저장만 지원 | 자동 추출은 아직 미지원 |
| **Antigravity (`agy`)** | 지원 | 지원 | 미지원 | 기억은 받지만 대화 자동 학습은 미지원 |

**지원 운영체제:** GitHub Actions에서 **Windows**, **macOS**, **Linux**의 단위·패키지·MCP 시험을 실행합니다. 실제 에이전트와의 일상 사용은 현재 **Windows**에서만 검증했습니다.

## 빠른 시작

### 사전 요구 사항

- [Node.js 24](https://nodejs.org) 이상
- Git
- 위 4개 코딩 에이전트 중 하나 이상

### 설치

```sh
git clone https://github.com/munlucky/moonshot-memory
cd moonshot-memory
npm ci
npm run build
npm install -g .
moonmem install
```

`moonmem install`은 바꿀 설정 파일과 읽을 세션 폴더를 모두 미리 보여 주고 한 번만 동의를 묻습니다. 파일을 바꾸지 않고 먼저 확인하려면 `moonmem install --dry-run`을 실행하세요.

- Git 프로젝트 폴더 안에서 `moonmem install`을 실행하면 그 프로젝트부터 시작합니다. 다른 Git 프로젝트는 지원 에이전트를 열면 자동으로 등록됩니다.
- 전역 명령이 복제한 폴더에서 실행되므로 클론한 폴더를 지우지 마세요.
- Codex는 `/hooks`에서 추가된 `SessionStart` 훅을 한 번 승인해야 합니다.

### 30초 동작 확인

```sh
moonmem doctor         # Node, SQLite FTS5, 로컬 저장소 상태 점검
moonmem auto status    # 자동 학습 동의 상태와 제외 폴더 확인
moonmem recall "pnpm"  # 현재 프로젝트에 기억된 규칙·검사 검색
```

그다음부터는 평소처럼 작업하면 됩니다. 다음 세션을 열면 배운 규칙, 최근 작업 카드, 열린 목표가 자동으로 전달됩니다.

<details>
<summary>업데이트, 제거, 설치 시 변경되는 설정 파일 목록</summary>

**업데이트** (복제한 `moonshot-memory` 폴더에서 실행):

```sh
git pull
npm ci
npm run build
```

**제거:**

```sh
moonmem uninstall --dry-run   # 제거될 항목 미리 보기
moonmem uninstall             # Moonshot Memory가 추가한 MCP·지침·훅 항목만 제거
```

저장된 기억은 `~/.moonshot-memory`(또는 `$MOONSHOT_MEMORY_HOME`)에 남으며, 직접 폴더를 지우면 완전히 삭제됩니다.

**`moonmem install`이 변경하는 설정 파일** (감지된 에이전트만 수정하며 기존 다른 설정은 보존합니다):

| 에이전트 | MCP 설정 | 전역 지침 | SessionStart 훅 |
| --- | --- | --- | --- |
| Claude Code | `~/.claude.json` | `~/.claude/CLAUDE.md` | `~/.claude/settings.json` |
| Codex CLI | `~/.codex/config.toml` | `~/.codex/AGENTS.md` | `~/.codex/hooks.json` |
| Qwen Code | `~/.qwen/settings.json` | `~/.qwen/QWEN.md` | `~/.qwen/settings.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/GEMINI.md` | `~/.gemini/config/hooks.json` |

</details>

## 동작 방식

```mermaid
flowchart LR
  A["평소 코딩 세션<br/>(Claude Code / Codex)"] -->|"세션이 조용해지거나<br/>하루 한 번 정리"| B["로컬 저장소<br/>~/.moonshot-memory"]
  B -->|"쓰던 같은 에이전트로<br/>규칙·작업 카드 추출"| C["검증된 기억<br/>(SQLite + 로컬 파일)"]
  C -->|"SessionStart 훅<br/>및 MCP 서버"| D["다음 세션<br/>(Claude / Codex / Qwen / Antigravity)"]
```

1. **평소처럼 작업합니다.** `MEMORY.md`를 직접 관리하거나 저장소에 어떤 파일도 커밋할 필요가 없습니다.
2. **조용해진 세션을 로컬에서 정리합니다.** Claude Code나 Codex 세션이 조용해지거나 하루 한 번 정리할 때, 사용자가 분명히 말한 규칙과 Git 커밋에 묶인 작업 카드를 `~/.moonshot-memory`에 저장합니다.
3. **다음 세션이 맥락을 이어받습니다.** 어느 지원 에이전트로 새 세션을 열든 `SessionStart` 훅과 MCP 도구(`moonmem serve`)로 규칙, 작업 카드, 열린 목표가 전달됩니다.

## 다음 세션이 받는 것

| 기억 종류 | 어디서 오나 | 유지 기간 |
| --- | --- | --- |
| **규칙** | 사용자가 규칙이라고 분명히 말한 내용 (사용자 원문 첨부). 한 번 알려 주고 `"undo"`로 되돌릴 수 있음 | 사용자가 바꿀 때까지 |
| **작업 카드** | 목표, 다음 할 일, 포기한 방법과 이유, 결정 사항 (Git 커밋에 묶임) | 14일 |
| **임시 기억** | 규칙이라고 명시하지 않았지만 교정하거나 선호를 밝힌 내용 (미확인 표시) | 확인하지 않으면 21일 |
| **목표와 계획** | 작업 하나에 정해 둔 목표와 단계 | 해당 작업을 닫을 때까지 |

질문은 기존 규칙을 바꾸거나 push·삭제처럼 되돌릴 수 없는 작업을 허용하는 내용일 때만 합니다.

## 데이터와 개인정보

| 항목 | 내용 |
| --- | --- |
| **저장 위치** | 내 컴퓨터의 `~/.moonshot-memory` (`MOONSHOT_MEMORY_HOME`으로 변경 가능). Git 저장소에는 **0개 파일**을 추가합니다. |
| **서버·텔레메트리** | 없음. 외부 서버, 계정, 사용 정보 수집이 전혀 없습니다. |
| **외부 전송 범위** | 학습 시에만 대화를 **내가 쓰던 같은 에이전트**로 한 번 더 보냅니다(Claude → Claude, Codex → Codex). 내 사용량에서 차감되며 프로젝트당 24시간 최대 **규칙 12회**, **작업 카드 12회**로 제한됩니다. |
| **여러 PC 동기화** | 선택 기능. `moonmem remote connect <URL>`로 내 비공개 Git 저장소를 통해 규칙·목표·계획·작업 카드만 동기화합니다. 대화 원본은 보내지 않습니다. |
| **비밀 정보 제거** | 키, 비밀번호, 이메일, 전화번호는 저장 전에 자리표시로 치환합니다. *(단, 비밀번호라는 표시 없이 적힌 문자열은 놓칠 수 있습니다.)* |

**핵심 신뢰 원칙:**
- **규칙은 나만 만듭니다.** 사용자가 직접 입력한 문장이 있어야 하며, 파일·웹·도구·다른 에이전트의 출력에서는 규칙을 배우지 않습니다.
- **코드가 이깁니다.** 현재 코드, 저장소 문서, 지금 사용자가 하는 말이 기억보다 항상 우선한다고 매 세션에 명시합니다.

## 자주 쓰는 명령

간단한 요약은 `moonmem --help`로 확인합니다. `install`과 `uninstall`에는 `--dry-run`으로 미리 보기를, 프로그램 연동에는 `--json`을 붙일 수 있습니다.

| 명령 | 설명 |
| --- | --- |
| `moonmem auto status` | 현재 프로젝트에서 배운 내용과 동의 상태 확인 |
| `moonmem auto report [--days N]` | 전체 프로젝트에서 기억이 얼마나 잘 작동하는지 보고서 출력 |
| `moonmem undo <ID>` | 자동으로 배운 규칙·기억 되돌리기 |
| `moonmem everywhere <ID>` | 프로젝트 규칙을 모든 프로젝트에 적용 |
| `moonmem recall "<검색어>"` | 기억된 규칙과 검증 검사 검색 |
| `moonmem auto exclude <폴더>` | 특정 폴더를 학습에서 제외 (`auto include`로 해제) |
| `moonmem auto off` | 자동 학습 일시 중지 (`auto on`으로 재개) |
| `moonmem review --interactive` | 대기 중인 제안을 대화형으로 승인·거절 |
| `moonmem remote connect <URL>` | 개인 비공개 Git 저장소로 여러 PC 간 기억 동기화 |
| `moonmem doctor` | 저장소 무결성, Node 버전, SQLite FTS5 점검 |

## 효과가 있나

직접 만든 과제로 제 일을 하는지 확인한 소규모 자체 시험 결과입니다. 다른 도구와 순위를 비교하는 외부 벤치마크가 아닙니다.

| 질문 | 관찰 결과 | 비교 기준 |
| --- | --- | --- |
| 대화에서 배운 규칙을 `CLAUDE.md`·`AGENTS.md`에 직접 쓴 규칙만큼 지키나 | **22/22** 대 **22/22** (Claude Sonnet 및 Gemini) | 규칙 없음: **1/11** |
| 새 세션이 설명 없이 이전 작업을 이어 가나 | 작업 카드 **10/12** | 사람이 설명: **10/12**, 둘 다 없음: **0/12** |
| 변경된 저장소 파일 수 | **0개** | 모든 기억은 `~/.moonshot-memory`에 저장 |

**필요 없을 수 있는 경우:** 프로젝트가 하나이고 `CLAUDE.md`나 `AGENTS.md`를 잘 관리하고 있다면 필요하지 않을 수 있습니다. 여러 에이전트·브랜치·프로젝트를 오가거나 지침 파일을 매번 관리하기 어려울 때 유용합니다. 내 환경에서의 효과는 `moonmem auto report`로 확인할 수 있습니다.

## 현재 상태와 한계

> [!NOTE]
> Moonshot Memory는 초기 버전(`0.1.0`)입니다. 자동 규칙 적용은 2026년 12월에 시작했으며 장기 정확도를 계속 측정하고 있습니다.

- **1인 사용자 기준:** 개인 PC 또는 개인 비공개 Git 원격을 통한 여러 PC 사용을 대상으로 합니다. 팀 단위 권한 분리는 범위 밖입니다.
- **에이전트별 학습 지원 차이:** Claude Code와 Codex는 규칙·작업 카드 자동 학습을 지원하며, Qwen Code는 세션 로컬 저장만, Antigravity는 기억 주입만 지원합니다.
- **운영체제 검증 범위:** CI 시험은 Windows·macOS·Linux에서 실행하지만, 실제 에이전트와의 일상 사용은 Windows에서만 확인했습니다.

## 문서

- [English README](../README.md)
- [전체 명령 안내](COMMANDS.ko.md) — [여러 PC에서 이어 쓰기](COMMANDS.ko.md#여러-pc에서-이어-쓰기) 포함
- [시스템 설계 및 기준 (SOT)](SOT.md)
- [에이전트별 설정 및 MCP 계약](sot/CLIENTS.md)

## 기여

버그 제보, macOS/Linux 실사용 피드백, PR 모두 환영합니다. 기억이 틀렸다면 에이전트에게 `"이 기억이 틀렸어"`라고 말하거나(로컬에 기록됨) [이슈](https://github.com/munlucky/moonshot-memory/issues)를 남겨 주세요.

```sh
npm ci
npm run typecheck
npm test
```

PR을 열기 전에 [기여 가이드 (한국어)](CONTRIBUTING.ko.md) 또는 [CONTRIBUTING.md](../CONTRIBUTING.md)를 확인해 주세요(`main`은 검증된 단일 squash 커밋으로 관리합니다).

## 라이선스

[MIT](../LICENSE)
