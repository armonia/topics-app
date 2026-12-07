# harness

Generic pieces of the agent harness that drives Claude Code sessions: subagent
profiles, hooks and workflow scripts. Nothing here belongs to one installation:
paths, names and settings of a machine live in its own data repo, and an
installer copies these files into the harness folder of the CLI.

| Folder | What it holds | Its check |
|---|---|---|
| `agents/` | subagent profiles (`oracle`, `scout`, `verifier`, `worker`) | none, they are prompts |
| `hooks/` | `block-coauthor.sh`, a PreToolUse hook that refuses co-author trailers in commits and PRs | `bash hooks/block-coauthor-test.sh` |
| `workflows/` | `gauntlet.js` and `revisione-pr.js`, Workflow scripts | `node workflows/<name>.test.mjs` |

## Installer

`bash harness/install.sh --dry-run` shows the diff against `~/.claude` (or
`--target DIR` / `CLAUDE_HOME`) and exits 1 if anything would change; without
the flag it copies what differs and never deletes files that exist only in the
target. `--check` fails when a hook command in `settings.json` points to a file
that is not on disk. Check: `bash install-test.sh`. This folder is the source of
truth for the generic pieces; instance-only profiles (such as a personal
`delegate`) stay out of it.

The CI job `harness` runs these checks when a file under `harness/` changes.
The release flow of the app never builds or ships anything from this folder.

The instance-strings gate (`tests/unit/no-instance-strings.test.ts`) holds this
folder at zero: a file added here may not carry a home path, an account, a
phone, a long id or an IP.
