# Command Reference

**English** | [한국어 (전체 기술 안내)](COMMANDS.ko.md)

New to Moonshot Memory? Start with the [README](../README.md). This page covers the everyday CLI commands, multi-PC sync, review workflows, and clean uninstall/rollback. For exhaustive low-level flags and internal edge cases, see the [full Korean command reference](COMMANDS.ko.md).

## Supported Operating Systems

| OS | Status | Notes |
| --- | --- | --- |
| **Windows** | Verified | Tested on PowerShell 7 + Node.js 24. Supports Task Scheduler midnight sync (`00:00`) and `scripts/moonmem-path.ps1` |
| **macOS** | CI tested | Unit, package, and MCP tests pass in GitHub Actions; daily real-agent usage not yet verified. Syncs on session start |
| **Linux** | CI tested | Unit, package, and MCP tests pass in GitHub Actions; daily real-agent usage not yet verified. Syncs on session start |

## Install, Setup & Uninstall

```sh
moonmem install --dry-run    # Preview all files and session folders without writing
moonmem install              # Connect detected agents (asks once)
moonmem uninstall --dry-run  # Preview removals
moonmem uninstall            # Remove only Moonshot Memory's MCP, instruction, and hook entries
```

- Pass `--yes` for non-interactive execution and `--json` for machine-readable output.
- Default data location is `~/.moonshot-memory` (override with `MOONSHOT_MEMORY_HOME`, using the same path across all agents).
- `moonmem uninstall` leaves your stored memory intact in `~/.moonshot-memory` until you delete that folder yourself.
- To inspect or manage a single host directly:

```sh
moonmem setup <codex|claude|agy|qwen> --dry-run
moonmem setup <codex|claude|agy|qwen> --apply <digest>
moonmem setup <codex|claude|agy|qwen> --diagnose
moonmem setup <codex|claude|agy|qwen> --restore <digest>
```

> [!NOTE]
> In Codex CLI, approve the newly added `SessionStart` hook once in `/hooks`.

## Automatic Learning & Control

```sh
moonmem auto status                  # Show consent state, learned summary, and excluded folders
moonmem auto report                  # Last 7 days effectiveness report across all projects
moonmem auto report --days 30 --text # Include rule text and unreadable-line diagnostics
moonmem auto note "missed the port"  # Record local feedback about memory quality
moonmem auto exclude <folder>        # Exclude a folder (and subfolders) from learning
moonmem auto include <folder>        # Resume collection paused by exclude
moonmem auto off                     # Pause automatic registration and background learning
moonmem auto on                      # Resume automatic learning
```

- **Quota caps:** At most **12 rule-learning calls** and **12 work-card calls** per project per 24 hours (Claude conversations go only to Claude; Codex conversations go only to Codex).
- **Undo & promote:**

```sh
moonmem undo <ID>                # Reject an auto-learned rule or temporary memory so it will not return
moonmem answer <ID> yes|no       # Answer a pending confirmation question
moonmem everywhere <ID>          # Copy an approved project rule to apply across all projects
moonmem everywhere               # List personal cross-project rules
moonmem everywhere --remove <ID> # Remove a personal cross-project rule
```

## Search, Review & Verification

```sh
moonmem recall "pnpm"                 # Search remembered rules and verification checks
moonmem status                        # Project totals and open handoffs
moonmem review --interactive          # Interactively approve, reject, keep both, or skip proposals
moonmem review <proposal-id>          # Inspect one proposal diff and evidence
moonmem approve <proposal-id> --digest <digest>
moonmem reject <proposal-id> --digest <digest> [--reason "..."]
moonmem reject --undo <proposal-id>   # Restore a soft-rejected proposal
moonmem close --task <task-id>        # Close an open task handoff (add --head <id> if branched)
```

- **Current-only / literal CLI search:** Pipe JSON to `moonmem recall --current` (filters out stale checks whose watched files changed) or add `--literal` for exact code symbols such as `=>` or `C++`.
- **Record a verification check tied to watched files:**

```sh
moonmem check --task T1 --watch src/cache.ts -- npm test
```

## Multi-PC Sync (`remote`)

Keep memory synchronized across your personal machines through a **private** Git repository of your own. Create an empty private repo first (Git authentication must already work on each machine):

```sh
moonmem remote connect https://github.com/<you>/<private-repo>.git --dry-run
moonmem remote connect https://github.com/<you>/<private-repo>.git
```

On another machine, run `moonmem install`, connect the same private repo URL, and clone your projects as usual—projects sharing the same Git `origin` link automatically.

```sh
moonmem remote status   # Show last sync timestamp and any errors
moonmem remote sync     # Trigger an immediate sync
moonmem remote off      # Stop remote sync (re-enable with remote connect)
```

- **What syncs:** Approved rules (including your quoted rule sentences), open goals/plans, work cards, and personal `everywhere` rules.
- **What never syncs:** Raw conversation transcripts and unapproved proposals.
- **Safety checks:** Public repositories are rejected (`PUBLIC_REMOTE`). Deletions propagate across connected machines (though Git history in the private remote retains prior commits). Code itself is never synced.

## Diagnostics, Maintenance & Deletion

```sh
moonmem doctor                                  # Check Node version, SQLite FTS5, and store integrity
moonmem reindex                                 # Rebuild the local SQLite index from canonical files
moonmem delete <record-id> --json               # Preview impact before deleting one local record
moonmem delete <record-id> --digest <digest> --json
```

To trace slow CLI or MCP calls without logging prompts, paths, or secrets, set `MOONSHOT_MEMORY_TRACE=1` (stderr) or `MOONSHOT_MEMORY_TRACE=file` (`~/.moonshot-memory/moonmem-timing.jsonl`, capped at ~4 MiB) for a single session, then unset it.

## License

[MIT License](../LICENSE)
