# scripts/ops

Generic operations scripts imported from the old repo (revision 96152bdd), without
history. They keep a Mac healthy while many agents open worktrees and write logs.
They have no build and are not part of the app release
(`tests/unit/release-flow-skips-modules.test.ts`); CI runs the module only when it
changes (`.github/workflows/ops.yml`, macOS runner: APFS clones, BSD `date`, lldb).

Nothing here holds instance data. What varies is an environment variable with an
empty or neutral default.

## Inside

| Script | What it does | Knobs |
|---|---|---|
| `finished-worktrees` (+ `-test.sh`) | removes git worktrees that are really finished (clean, idle, work already in main or idle 14 days; the branch stays) | `WT_ROOTS` (default `$HOME/Projects`) |
| `prune-worktrees` | removes clean idle worktrees whose commit is already on a remote | `--days`, `--dry-run` |
| `dedup-worktree-clones` | turns identical tracked heavy files across worktrees into APFS clones | `--report`, `--dry-run` |
| `dedup-clones` | same, for identical files inside plain folders | `--dry-run` |
| `disk-basins-check` | exits 1 when a disk basin grows back (finished worktrees, desktop VM image, full copies, staging in `~/.cache`, loss rate) | `DISK_BASINS_REPOS`, `DISK_BASINS_LEDGER`, `DISK_BASINS_CACHE` |
| `born-scan` | where the files born in the last N minutes sit, and what holds deleted space | N minutes |
| `rotate-logs.sh` | inode-safe truncate of big logs, expiry of old event files | `LOG_DIR`, `LOG_FILES`, `EVENT_DIR` |
| `jcode-log-expire` (+ `-test.sh`) | expires old lines of the jcode logs, line by line, keeping the inode | `JCODE_LOG_DIR`, `JCODE_LOG_DAYS` |
| `zombie-reap` | reaps the zombies of a live process through lldb, without stopping it | `ZOMBIE_REAP_ONLY`, `ZOMBIE_REAP_NOTIFY`, `ZOMBIE_REAP_MIN_AGE` |
| `gates-ci-local` | runs the CI "gates" job of this repo locally before a push | repo dir |
| `ci-failed-specs.py` | final failed Playwright specs per CI job | run id |
| `ci-source-mtimes.py` | gives our own crates the file dates the cached Rust build saw, so only what changed compiles | manifest path |
| `ci-server-symbols.sh` (+ `-test.sh`) | CI: sets the debug symbols of the Rust server aside; the step fails when they are of another build, the program still ships | binary, output dir |
| `server-profile.py` (+ `-test.py`) | names and weights of a `sample` of the Rust server, with the symbols of its own build | sample file, `TOPICS_SYMBOLS_DIR` |
| `projects-check` (+ `-test.sh`) | fails on duplicate or stale pinned projects in a Topics server | `--base`, `--fixture` |
| `ui-audit.js` | deterministic layout audit through the DOM | options in its header |

## Reading a profile of the Rust server

The shipped program has no function names. Its symbols are the artifact
`topics-server-rs-symbols-macOS-arm64` (or `-Linux`) of the «Rust server» run that
built it, kept 90 days. On a Mac one command finds them and names a sample:

```bash
sample <pid> 30 5 -file /tmp/server.txt        # the server keeps running
python3 scripts/ops/server-profile.py /tmp/server.txt
```

It takes only the symbols with the identifier of the sampled program: with any other
`atos` answers a wrong name and no error. By hand, the two must be equal:

```bash
gh run download <run> -n topics-server-rs-symbols-macOS-arm64 -D /tmp/symbols
dwarfdump --uuid <program> /tmp/symbols/topics-server-rs.dSYM
```

## Who holds the memory of the Rust server

`footprint` and the hourly `[memory]` line say how much, never who. A trial build says who:
it notes one allocation every 256 KB with its stack, and forgets it when it is freed. Built by
hand, for Apple Silicon only; no release can take it (its artifact has another name, its
program no key).

```bash
gh workflow run server-rs.yml --ref <branch> -f memory_profile=true
gh run download <run> -n topics-server-rs-memory-profile-macOS-arm64 -D /tmp/trial && chmod +x /tmp/trial/topics-server-rs
```

On a copy, beside the server in use: its own port, folder and home, and `TOPICS_QUIET=1`, so
that it starts nothing outside itself.

```bash
mkdir -p /tmp/trial/data && sqlite3 -readonly <live topics.db> ".backup /tmp/trial/data/topics.db"
TOPICS_QUIET=1 NO_TLS=1 BUN_PORT=20555 DATA_DIR=/tmp/trial/data TOPICS_TEST_SERVER_BIN=/tmp/trial/topics-server-rs \
  TOPICS_MEMORY_PROFILE=/tmp/trial/who.txt bash scripts/start-test-server.sh
python3 scripts/ops/server-profile.py --memory /tmp/trial/who.txt --symbols /tmp/trial/topics-server-rs.dSYM
```

The file is written again every minute. A copy has no turns at work and no windows: it shows
what the server holds by itself, not what the conversations add.

## Left out, and why

About 250 files of the source were not imported, in five groups:

- **Tied to a person or a private channel**: messaging, chat and voice scripts, the
  morning brief, invoicing and payment scripts, account, login and token handling,
  device re-signing, scripts named after one customer or person.
- **Tied to one machine or one installation**: the tools of a Windows PC, the
  maintenance and health runners of one Mac, the launchd restart and update scripts
  of one app install, the on-demand jcode server sweep and its auth sync, the
  public-mirror publishing scripts, the one-off setup and its bars.
- **Tied to one board and its house conventions**: scripts that read a private
  Topics database, a card convention or an agent phrase (board sentinel, rework
  rate, finished-session gate, task sync, estimates, the request registry).
- **Watchers and one-off studies**: competitor and market watchers, accounting
  checks, demos, fixtures of other scripts.
- **Redundant**: the Italian `dedup-cloni`, same job as `dedup-clones`.

`zombie-reap` was cleaned: the call to a private local endpoint became the optional
`ZOMBIE_REAP_NOTIFY` hook, and the default of `ZOMBIE_REAP_ONLY` is empty (report
every parent, reap none).
