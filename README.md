# Moonshot Memory

[![test](https://github.com/munlucky/moonshot-memory/actions/workflows/test.yml/badge.svg)](https://github.com/munlucky/moonshot-memory/actions/workflows/test.yml) [한국어](docs/README.ko.md)

**Say it to your coding agent once. The next session already knows it, in whichever agent you open.**

Moonshot Memory gives Claude Code, Codex, Qwen Code and Antigravity one long-term memory on your computer. It learns from your normal conversations. There is no file to maintain, no account and no server, and nothing is added to your repository.

```text
Monday, Claude Code      you    From now on, use pnpm here, never npm.
Monday, a minute after   ...    the session went quiet, and the rule is learned with your exact words
Tuesday, Codex           agent  Newly remembered: use pnpm, never npm. Say "undo" if that is wrong.
                         you    Go on with yesterday's work.
                         agent  You were moving the cache to disk. Keeping it in memory was given up at 2 GB. Next is ...
```

## Install

You need [Node.js 24](https://nodejs.org) or later, Git, and at least one of the four agents.

```sh
git clone https://github.com/munlucky/moonshot-memory
cd moonshot-memory
npm ci
npm run build
npm install -g .
moonmem install
```

`moonmem install` shows every file it will change and every folder it will read, and asks once. Codex asks you to approve the new hook once in `/hooks`. After that, work as usual.

- Run `moonmem install` inside a project to start with it. Other Git projects join by themselves when you open an agent there.
- Keep the cloned folder, because the command runs from it. To update, run `git pull`, `npm ci` and `npm run build` in it.
- See the changes without making them: `moonmem install --dry-run`
- Leave a folder out: `moonmem auto exclude <folder>`
- Stop learning: `moonmem auto off`
- Remove it: `moonmem uninstall`. Your memory stays in `~/.moonshot-memory` until you delete that folder.

## What the next session gets

| | Where it comes from | How long it holds |
|---|---|---|
| **Rules** | What you plainly stated as a rule, with your own words attached. You are told once, and "undo" takes it back | Until you change it |
| **Work card** | Goal, next step, dead ends with their reason and your decisions, tied to the Git commit | 14 days |
| **Temporary memory** | What you corrected or preferred without calling it a rule. It is marked as unconfirmed | 21 days, unless you confirm it |
| **Goals and plans** | What you set for one piece of work | Until that work is closed |

You are asked a question only when something would change a rule you already have, or would allow what cannot be taken back, such as a push or a deletion.

## What keeps it honest

- **Only you can make a rule.** A rule needs a sentence that you typed. Text from files, web pages, tools and other agents is not used for learning.
- **The code wins.** Every session is told that the current code, the repository's own documents and what you say now come before the memory.
- **Secrets stay out.** Keys, passwords, e-mail addresses and phone numbers are replaced before a conversation is stored. A password written without any sign that it is one can be missed.
- **It stays with the agent you used.** Conversations are stored on your computer. To learn from one, it is sent once more to the same agent: Claude to Claude, Codex to Codex. That counts against your own usage, at most 12 times a day per project for rules and 12 for work cards. Moonshot Memory has no server and sends no telemetry.

## Does it work?

These are our own small tests, with tasks we wrote ourselves. They show that it does its job. They do not rank it against other tools.

| Question | Result |
|---|---|
| Are rules learned from conversations followed as well as rules written in `CLAUDE.md` or `AGENTS.md`? | 22 of 22 and 22 of 22 with Claude Sonnet, and the same with Gemini. Without rules 1 of 11 |
| Can a new session go on with earlier work without an explanation? | 10 of 12 with a work card, 10 of 12 when a person explained it, 0 of 12 without either |
| How many repository files were changed? | 0 |

If one project with one well-kept `CLAUDE.md` is all you have, you may not need this. It helps when you use several agents, branches or projects, or when nobody keeps that file up to date. `moonmem auto report` shows how well it works for you.

## Limits

- Antigravity gets the memory but its conversations are not learned from. Qwen Code conversations are stored but not learned from yet.
- Tests run on Windows, macOS and Linux. Daily use with real agents has been checked on Windows only.
- It is for one person. With several computers, `moonmem remote connect URL` keeps their memory the same through a private Git repository of yours. Rules, goals, plans and work cards travel, conversations do not. [How it works](docs/COMMANDS.ko.md#여러-pc에서-이어-쓰기) (Korean).
- It is young. Rules are applied automatically since December 2026, and long-term accuracy is still being measured.

## More

- `moonmem --help` lists the everyday commands. [All commands](docs/COMMANDS.ko.md), [the design](docs/SOT.md) and [the setup of each agent](docs/sot/CLIENTS.md) are documented in Korean.
- Something wrong? Tell your agent "this memory got it wrong", which keeps a note on your computer, or [open an issue](https://github.com/munlucky/moonshot-memory/issues).
- To work on it: `npm ci && npm test`. See [CONTRIBUTING.md](CONTRIBUTING.md).

MIT license.
