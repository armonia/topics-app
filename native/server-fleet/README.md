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
primary routes without Bun, with the board cards of the security alerts, the
memory history, the cloud figures of the cloud row, the agents of the overview and
the secret store of the primary lease. The cloud node's heartbeat is in `wire/remote_agents`. Not wired
there:

- the primary's commit answers 501: `server-rs::open_database` must call
  `Fence::boot_primary_change` before it opens the database;
- `server-core::Db::set_read_only`, `server-rs::open_database` (the retired
  database file) and `server-rs::restart`: a server retired while it runs keeps
  its database writable and does not restart. The fence and the boot wait cover
  the routes of this area only;
- `server-shared::AskUserBridge` is not in the registry: a parked chat of the
  overview is seen from its message rows only.

The sweeps of `nodes` other than the offload rounds are not started: they need
the chat, tasks and UI state ports.

The node side (`wire/nodes`) creates the mirrored cards, writes the revocation
notifications, lists the secret names, sweeps a cut run's processes and measures
this machine's worktrees. Still not wired:

- no `server_dispatcher::engine::Handle` is installed, so **a mirrored run is
  accepted and stays queued in `todo`**;
- the worktree list and the cleanup answer 501 until the worktrees area puts its
  `cleanup::GcRunner` in the registry: only it can say who is inside a folder;
- `prefs::settings::rules::validate` is private, so the worktree policy is not
  written.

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
