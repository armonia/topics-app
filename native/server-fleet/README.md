# server-fleet

The "nodes" entry of `openspec/changes/server-on-rust/ownership.json`: other
computers, the primary computer, processes, commands, machine health and memory.
A library: it serves no route by itself and nothing in it is switched on.

## Check

    cargo test --manifest-path native/server-fleet/Cargo.toml
    cargo build --release --manifest-path native/server-fleet/Cargo.toml --bins
    cargo build --manifest-path native/server-fleet/Cargo.toml --bins
    bun test ./native/server-fleet/parity/

## `MachineStore::delete` and who writes `topics` and `tasks`

The `ON DELETE SET NULL` of `topics` and `tasks` reaches the authorizer of
`Db::write` as a write to a table this crate does not own. Without Bun it no
longer matters: the writer is `SOLE_WRITER` and the delete goes through (checked
with the real schema in `server-app`, `wire/fleet/machines.rs`). In front of Bun,
with a `Db` of owned tables only, it is still refused, and the machine parity
test still asserts that.

## Wired in `server-app`, and what is left

`server-app/src/wire/fleet/machines*` serves the machine, delegated-request and
primary routes without Bun. Not wired there, each logged as `not wired: ...`:

- the primary's commit answers 501: the restore needs
  `Fence::boot_primary_change` before `server-rs` opens the database;
- a read-only database, the retired database file and a restart (`server-core`,
  `server-rs`); the fence and the boot wait cover the routes of this area only;
- the secret store of the primary lease, the board cards of the security alerts
  and of the node-side revocations, the agents of the overview, this machine's
  worktree summary, the cloud node, the memory history.

The sweeps of `nodes` other than the offload rounds are not started: they need
the chat, tasks and UI state ports.

## Not ported

| file or function | why |
| --- | --- |
| `lib/test-node-bin.ts` | imported by tests only |
| `lib/idle-gc.ts` | collects the heap of the Bun process: stays in Bun while Bun lives |
| `primary-lease.ts`: `checkEffect`, `confirmOnStore`, `runCron`, `sendOnce`, `handOver`, `mayRunChannels`, `withEffectTimeout`, `sendsToReview` | no caller outside tests; `MACHINE-26` describes the send and cron checks |
| `machine-store.ts`: `getOffloadConfig`, `countTasks` | no caller |

## Ports

One file per area in `src/ports/`. `src/wiring.rs` connects the runner and swap
parser ports to `processes`, and gives the primary headers and the capability
report to `NodeWiring`. Still to connect, although both ends are in this crate:
the process methods of `commands::Host`, `Census::plan_park`, and the parts of
`NodeRegistry` and `NodeAccess` that the machines store and the node client
already answer. The server must call `reap_bounded_groups` on every exit.

Tables written: `machines`, `topics_check_paused_pins`, and `primary_state`
(on its own connection, outside `Db::write`).

## Bun defects, reproduced

- A `null` comment in a run report, or a `null` JSON answer of a node, raises a `TypeError` instead of a `NodeError`.
- A non-JSON body in `claimDelegatedRequest` comes out unnamed; `state: ["active"]` is accepted.
- `endedWhileAway` throws on a `startedAt` that is no date when there is no exit file nor log.
- `outputBytes` of a reloaded log counts UTF-16 units, not bytes.
- A timed out replica command kills the shell only: its child can survive.
- `commitIncoming` with a manifest without `counts` throws instead of answering a verdict.
- The reaper's SIGKILL knows a process by its command alone.
- An unreadable Defender signature date turns the check into "read failed".
- `Include` of `sshd_config` goes through `String.replace`: `$&` and `$$` are expanded.

## Known differences

- The node client ignores `HTTP_PROXY`/`HTTPS_PROXY`, which Bun's `fetch` honours.
- Texts of network, JSON, SQLite, file system and `until` errors are Rust's.
- `Date.parse` reads ISO, RFC 2822 and the `date` format only.
- A cut in the middle of a surrogate pair gives U+FFFD.
- A malformed persisted command row is skipped (Bun keeps it); the key order of `cmd` in `scripts.json` is fixed.
- The command state folder is fixed at construction; script log writes are synchronous.
