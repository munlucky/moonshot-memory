# Moonshot Memory

[![CI](https://github.com/munlucky/moonshot-memory/actions/workflows/test.yml/badge.svg)](https://github.com/munlucky/moonshot-memory/actions/workflows/test.yml)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](LICENSE)

**English** | [한국어](docs/README.ko.md)

**Say it to your coding agent once. The next session already knows it, in whichever agent you open.**

Moonshot Memory gives **Claude Code**, **Codex**, **Qwen Code**, and **Antigravity** one shared long-term memory on your computer. It learns from your normal conversations with no files added to your repository, no account, and no external server.

[Quick Start](#quick-start) · [Supported Agents](#supported-agents) · [How It Works](#how-it-works) · [What Gets Remembered](#what-the-next-session-gets) · [Data & Privacy](#data--privacy) · [Commands](#everyday-commands) · [Documentation](#documentation)

```text
Monday, Claude Code      you    From now on, use pnpm here, never npm.
Monday, a minute after   ...    the session went quiet, and the rule is learned with your exact words
Tuesday, Codex           agent  Newly remembered: use pnpm, never npm. Say "undo" if that is wrong.
                         you    Go on with yesterday's work.
                         agent  You were moving the cache to disk. Keeping it in memory was given up at 2 GB. Next is ...
```

## Supported Agents

| Agent | Memory Injection (Hook) | MCP Tools | Auto-Learning (Rules & Work Cards) | Notes |
| --- | :---: | :---: | :---: | --- |
| **Claude Code** | Yes | Yes | Yes | Full support |
| **Codex CLI** | Yes | Yes | Yes | Approve the new hook once in `/hooks` |
| **Qwen Code** | Yes | Yes (`--qwen`) | Stored locally only | Automatic extraction not enabled yet |
| **Antigravity (`agy`)** | Yes | Yes | No | Receives memory; conversations not auto-learned |

**Operating systems:** Automated unit, package, and MCP tests run on **Windows**, **macOS**, and **Linux** in GitHub Actions. Daily use with real agents has been verified on **Windows** only so far.

## Quick Start

### Prerequisites

- [Node.js 24](https://nodejs.org) or later
- Git
- At least one of the four supported coding agents

### Install

```sh
git clone https://github.com/munlucky/moonshot-memory
cd moonshot-memory
npm ci
npm run build
npm install -g .
moonmem install
```

`moonmem install` previews every file it will change and every session folder it will read, then asks for confirmation once. Want to inspect first without modifying anything? Run `moonmem install --dry-run`.

- Run `moonmem install` inside a Git project to start with it. Other Git projects join automatically when you open a supported agent there.
- Keep the cloned folder because the global command runs from it.
- In Codex, approve the added `SessionStart` hook once in `/hooks`.

### 30-Second Check

```sh
moonmem doctor         # Verify Node, SQLite FTS5, and local store health
moonmem auto status    # Confirm active consent and excluded folders
moonmem recall "pnpm"  # Search remembered rules and checks in this project
```

After that, work as usual. In a new session, your agent receives learned rules, recent work cards, and open goals automatically.

<details>
<summary>Update, uninstall, and exact config files touched</summary>

**Update** (run inside your cloned `moonshot-memory` folder):

```sh
git pull
npm ci
npm run build
```

**Uninstall:**

```sh
moonmem uninstall --dry-run   # Preview removals
moonmem uninstall             # Remove only Moonshot Memory's MCP, instruction, and hook entries
```

Your stored memory stays in `~/.moonshot-memory` (or `$MOONSHOT_MEMORY_HOME`) until you delete that folder yourself.

**Config files touched by `moonmem install`** (only for detected agents; existing unrelated settings are preserved):

| Agent | MCP Config | Global Instructions | SessionStart Hook |
| --- | --- | --- | --- |
| Claude Code | `~/.claude.json` | `~/.claude/CLAUDE.md` | `~/.claude/settings.json` |
| Codex CLI | `~/.codex/config.toml` | `~/.codex/AGENTS.md` | `~/.codex/hooks.json` |
| Qwen Code | `~/.qwen/settings.json` | `~/.qwen/QWEN.md` | `~/.qwen/settings.json` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/GEMINI.md` | `~/.gemini/config/hooks.json` |

</details>

## How It Works

```mermaid
flowchart LR
  A["Normal coding session<br/>(Claude Code / Codex)"] -->|"Session goes quiet<br/>or daily pass"| B["Local store<br/>~/.moonshot-memory"]
  B -->|"Extract rules & work cards<br/>via the same agent"| C["Verified memory<br/>(SQLite + local files)"]
  C -->|"SessionStart hook<br/>& MCP server"| D["Next session<br/>(Claude / Codex / Qwen / Antigravity)"]
```

1. **You work normally.** Moonshot Memory does not ask you to maintain a `MEMORY.md` file or commit anything to your repository.
2. **Quiet sessions are distilled locally.** When a Claude Code or Codex session goes quiet (or during a daily pass), Moonshot Memory extracts plain rules you stated and a commit-anchored work card into `~/.moonshot-memory`.
3. **The next session starts informed.** Whichever supported agent you open next receives relevant rules, work cards, and open goals through its `SessionStart` hook and MCP tools (`moonmem serve`).

## What the Next Session Gets

| Memory Type | Where It Comes From | How Long It Holds |
| --- | --- | --- |
| **Rules** | What you plainly stated as a rule, with your exact words attached. You are told once, and `"undo"` takes it back | Until you change it |
| **Work card** | Goal, next step, dead ends with reasons, and your decisions, tied to the Git commit | 14 days |
| **Temporary memory** | Corrections or preferences you gave without calling them a rule (marked as unconfirmed) | 21 days, unless confirmed |
| **Goals and plans** | What you set for one piece of work | Until that work is closed |

You are asked a confirmation question only when something would change an existing rule or allow an irreversible action (such as a push or deletion).

## Data & Privacy

| Question | Answer |
| --- | --- |
| **Where is data stored?** | Locally in `~/.moonshot-memory` (override via `MOONSHOT_MEMORY_HOME`). **0 files** are added to your Git repository. |
| **Server or telemetry?** | None. No external server, no account, and no telemetry. |
| **What leaves my machine?** | During learning, a conversation is sent once more **only to the same agent you used** (Claude → Claude, Codex → Codex). It counts against your own usage, capped at **12 rule-learning calls** and **12 work-card calls** per project per 24 hours. |
| **Multi-PC sync?** | Optional. `moonmem remote connect <URL>` syncs rules, goals, plans, and work cards through your own private Git repository. Raw conversations are never synced. See [Multi-PC Sync](docs/COMMANDS.md#multi-pc-sync-remote). |
| **Secret redaction?** | Keys, passwords, email addresses, and phone numbers are redacted before storage. *(Caveat: a password written without any label or marker can be missed.)* |

**Core trust rules:**
- **Only you can make a rule.** A rule requires a sentence you typed. Text from files, web pages, tool outputs, and other agents is never used for rule learning.
- **The code wins.** Every session is explicitly instructed that the current code, repository documentation, and what you say right now take precedence over memory.

## Everyday Commands

Run `moonmem --help` for the quick summary. Add `--dry-run` to `install` or `uninstall` to preview changes, and `--json` for machine-readable output.

| Command | What It Does |
| --- | --- |
| `moonmem auto status` | Show what was learned in the current project |
| `moonmem auto report [--days N]` | Measure how well memory is working across projects |
| `moonmem undo <ID>` | Take back something Moonshot Memory learned |
| `moonmem everywhere <ID>` | Apply a project rule across all your projects |
| `moonmem recall "<query>"` | Search remembered rules and verification checks |
| `moonmem auto exclude <folder>` | Stop learning in a folder (`auto include` to re-enable) |
| `moonmem auto off` | Pause automatic learning globally (`auto on` to resume) |
| `moonmem review --interactive` | Approve or reject pending proposals manually |
| `moonmem remote connect <URL>` | Sync memory across your machines via a private Git repo |
| `moonmem doctor` | Check store integrity, Node version, and SQLite FTS5 |

## Does It Work?

These are small, self-written evaluations designed to verify that Moonshot Memory does its job. They are **not** third-party benchmarks ranking it against other tools.

| Question | Observed Result | Scope / Baseline |
| --- | --- | --- |
| Are rules learned from conversations followed as well as rules written in `CLAUDE.md` or `AGENTS.md`? | **22/22** vs. **22/22** (Claude Sonnet & Gemini) | Without rules: **1/11** |
| Can a new session continue earlier work without re-explaining it? | **10/12** with a work card | Human explanation: **10/12**; neither: **0/12** |
| Repository files modified | **0** | All memory stored in `~/.moonshot-memory` |

**When you may not need this:** If you work on a single project with one well-maintained `CLAUDE.md` or `AGENTS.md`, this tool may be unnecessary. It helps most when you switch between multiple agents, worktrees, or repositories, or when nobody keeps instruction files up to date. Run `moonmem auto report` to check how much value it delivers in your own workflow.

## Status & Limits

> [!NOTE]
> Moonshot Memory is early-stage (`0.1.0`). Automatic rule application started in December 2026, and long-term accuracy is still being measured.

- **Single-user design:** Built for one developer across one or more personal machines (via a private Git remote). Team-wide role-based sharing is out of scope.
- **Agent learning parity:** Claude Code and Codex support automatic rule and work-card learning; Qwen Code stores sessions locally without auto-extraction yet; Antigravity receives memory but its conversations are not auto-learned.
- **OS verification:** CI tests run on Windows, macOS, and Linux, while daily real-agent usage has only been checked on Windows.

## Documentation

- [Command Reference & Multi-PC Sync](docs/COMMANDS.md)
- [Korean README](docs/README.ko.md)
- [Full Command Reference (Korean)](docs/COMMANDS.ko.md)
- [System Design & SOT (Korean)](docs/SOT.md)
- [Per-Agent Setup & MCP Contract (Korean)](docs/sot/CLIENTS.md)

## Contributing

Bug reports, macOS/Linux real-agent feedback, and pull requests are welcome. If a memory was wrong, tell your agent `"this memory got it wrong"` (recorded locally) or [open an issue](https://github.com/munlucky/moonshot-memory/issues).

```sh
npm ci
npm run typecheck
npm test
```

Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request (`main` tracks verified single-squash commits).

## License

[MIT](LICENSE)
