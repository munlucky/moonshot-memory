export const HELP = `moonmem - long-term memory for coding agents, kept on this computer

  moonmem install              connect Claude Code, Codex, Qwen Code and Antigravity (one question)
  moonmem uninstall            remove every setting it made; the memory itself stays

  moonmem auto status          what was learned in this project
  moonmem auto report          how well it works, in all projects (--days N, --text)
  moonmem undo ID              take back something it learned
  moonmem everywhere ID        use a rule in all projects
  moonmem auto exclude FOLDER  never learn in this folder (include: again)
  moonmem auto off             stop learning (on: again)

  moonmem remote connect URL   share this memory between your computers through a private Git repository
  moonmem remote status        when it was last shared (sync: now, off: stop)

  moonmem recall "words"       search what is remembered
  moonmem review --interactive approve or reject proposals by hand
  moonmem doctor               check the store

Add --dry-run to install or uninstall to see the changes first, and --json for programs.
All commands: https://github.com/munlucky/moonshot-memory/blob/main/docs/COMMANDS.ko.md`
