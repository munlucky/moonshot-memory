# Contributing to Moonshot Memory

**English** | [한국어](docs/CONTRIBUTING.ko.md)

Thank you for your interest in contributing to Moonshot Memory. Bug reports, macOS/Linux real-agent feedback, documentation improvements, and pull requests are all welcome.

## Local Development

Requires [Node.js 24](https://nodejs.org) or later and Git.

```sh
git clone https://github.com/munlucky/moonshot-memory
cd moonshot-memory
npm ci
npm run typecheck
npm run build
npm test
```

Additional test suites:

```sh
npm run test:timing   # Contention and timing checks
npm run test:stdio    # MCP stdio round-trip checks
npm run test:package  # Packed tarball install checks
```

## Branching & Landing Policy (`main`)

Working branches and worktrees are for iteration; `main` tracks verified results only. The rule is **one independent change = one commit on `main`**. Unrelated changes belong in separate commits or pull requests.

1. **Branch from `main`.** Create a working branch or worktree from the current `main` commit. Commit freely while iterating; do not experiment directly on `main`.
2. **Verify before landing.** Confirm the changed scope and run the relevant checks (`npm run typecheck`, `npm test`, etc.). Use `type(scope): summary` for commit titles and include the purpose, verified scope, and any unverified scope in the commit body.
3. **Prepare a single squash commit.**
   - For GitHub pull requests, use **Squash and merge**.
   - For local landing, squash the verified branch onto a fresh candidate branch based on current `main` (`git merge --squash <verified-commit>`). If `main` moved and causes conflicts or behavior changes, re-verify the new candidate.
   - If using Moonshot Relay, only the final squash commit produced by the official completion flow is eligible as a landing candidate.
4. **Validate the landing candidate.** Before moving `main`, run the landing check to verify a single-parent relationship on top of `main` (and byte-identical tree parity with `--snapshot`):

```sh
node scripts/check-main-landing.mjs <current-main-commit> <candidate-commit> --snapshot <verified-commit>
```

5. **Fast-forward only the validated candidate.** Move local `main` only with `git merge --ff-only <candidate-commit>`. Do not fast-forward multi-commit WIP branches onto `main`.
6. **Never rewrite public remote history.** Revert remote changes with `git revert` or a follow-up commit—never force-push `main`. Clean up temporary worktrees and local branches once landed.

## Reporting Bugs & Wrong Memories

- **Bug reports & feature requests:** [Open a GitHub issue](https://github.com/munlucky/moonshot-memory/issues).
- **Wrong or noisy memory in daily use:** Tell your agent `"this memory got it wrong"` (or run `moonmem auto note "..."`) to record local feedback, and include non-sensitive details if filing an issue.

## History Notes

- On 2026-12-12, 19 unpushed local commits were consolidated; the pre-squash local archive ref is `refs/archive/moonshot-memory/mvp-pre-squash-20261212` (local backup only).
- On 2026-12-27, with explicit maintainer approval, remote `main` history was rewritten once solely to remove `Co-Authored-By: Claude …` trailer lines without changing any code. Old-to-new SHA mappings are recorded in [docs/history-rewrite-20261227.md](docs/history-rewrite-20261227.md).

References: [Git `merge --squash`](https://git-scm.com/docs/git-merge) · [GitHub PR merge methods](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/about-merge-methods-on-github)
