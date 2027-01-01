# server-rs

The Rust server of Topics (`openspec/changes/server-on-rust`). Today it is the
front door of slice S1: public listeners, TLS, tunnel ports, app bundle, and a
proxy to Bun that buffers nothing. Off by default.

Built in CI (`.github/workflows/server-rs.yml`), never on the computer of who
uses the app.

## Two arrangements

| started by | how | if the front dies |
| --- | --- | --- |
| Bun (setting `rustFrontEnabled` or `TOPICS_RUST_FRONT=1`) | Bun listens on a private loopback port and runs the binary | Bun restarts it; after 5 quick deaths Bun takes the public port back |
| on its own (the contract, later the app) | the binary runs `bun server.ts` behind itself | the next front takes over the same Bun (`~/.topics/front-<port>.json`) |

## Who is calling

Bun treats a loopback caller as the owner, and behind a front everybody calls
from loopback. The front therefore sends the address, the door (main or tunnel)
and the scheme in `x-topics-front-*` headers together with a per-boot secret.
It strips whatever the client sent under that prefix; Bun drops the headers from
anyone without the secret (`server/lib/front-channel.ts`).

## The access gate (slice S2)

Off by default: the `rustGateEnabled` setting, or `TOPICS_RUST_GATE=1`. With it
on, `src/gate.rs` decides with `native/gate` in front of every router, on a
read-only connection to Bun's database. A stranger is refused here; a known
device goes on with the verdict in `x-topics-front-gate`, and Bun writes what
the decision has to write before routing. Bun decides itself, as without a
front, when the gate is off, when the database cannot be opened, and when a
verdict is about another database (after a primary switch).

## Porting a slice

`native/server-core` is what a slice builds on:

| what | how |
| --- | --- |
| the request | a handler takes `Ctx` (never `State<Ctx>`, which has no caller): `db`, `home`, `data_dir`, `caller`, `bun`, `events` |
| reading | `ctx.db.read(\|c\| ..)`, off the async threads, on connections that cannot write |
| writing | `ctx.db.write(\|c\| ..)`, only the tables in `Slice::owned_tables` |
| the other tables | `ctx.bun.call(method, path, json)`: Bun, their one writer, is asked |
| sockets | `ctx.events.publish(frame)`: in order, to every client |
| answers | `Reply::json`, `Reply::json_status`, `Reply::error`, as `ctx.json` and `ctx.errorResponse` |
| JavaScript | `js::iso_time`, `js::stringify`, `js::number`; `settings::read`; `dirs`; `paths` of S3 |

Implement `Slice` (an id and a `Router<Ctx>`) and add one line to `all()` in
`src/slices.rs`. A crate under `native/server-*` is built and tested by the
workflow without being listed there.

A slice is off unless the `rustSlices` setting (a list of ids) or
`TOPICS_RUST_SLICES` (ids by comma, `all` for every one; it wins when set)
names it. It is read at start: take the id out, restart, and Bun answers again.
A claimed route still goes to Bun when the gate is off (on a gated path), when
the gate has something to refuse or to write, for `HEAD`, and for a request
signed by a person.

The first slice is `files` (`src/files_slice.rs` over `native/server-files`).
Not done here yet: the refusals of a server that handed the primary over
(`server/lib/primary-fence.ts`) apply only to what Bun answers.

## Without Bun (`TOPICS_RUST_SOLO=1`)

The binary is the whole server: `native/server-app` wires every crate, and what
is not served answers 501 and logs `[solo] not ported: ...`. The start and the
end are in `src/boot.rs` (order in its header), `/__daemon/*` in `src/daemon.rs`.
Stop steps of a service go in `ShutdownHooks` (`server-shared`), owed writes in
`Database::on_before_close` (the handle `wire/db.rs` registers); both run before
the database is checkpointed and closed. `HEAD` on `/api` is 404 and on a file
it is served, as in Bun. A person's signature gives nothing at the door: the
route of a reserved action verifies it. A checkout holding a migration the binary
does not embed is refused at start, before the lock and the database.

### The boot entry, file by file

"here" is this crate; `wire/x.rs` is `native/server-app/src/wire/x.rs`, the file
that has to cover it. **Missing** means no crate has the Rust code yet.

| Bun | covered here or in `wire/db.rs`, `wire/shared.rs` | the rest, and whose it is |
| --- | --- | --- |
| `server.ts` | signals, worktree isolation, lock, `GATEWAY_TOKEN`, stage order, end-of-boot write fence (`boot.rs`) | process registry of the last life: `wire/fleet.rs`. The `uncaughtException` net has no twin: a panic ends its task only |
| `server/boot/browser.ts` | the five `ui_state` repairs (`wire/db.rs`) | browser service, DOM hosts, viewport, presence, restore: `wire/browser.rs`, `wire/browser_api.rs`; API key root and AI provider: `wire/providers.rs` |
| `server/boot/core.ts` | pending primary switch, retired file, write fence, database | primary role, lease, boot hold, replaced primary: `wire/fleet.rs`; upload roots: `wire/browser.rs` |
| `server/boot/dependency-audit-alert.ts` | | **Missing**; belongs with machine health, `wire/fleet.rs` |
| `server/boot/governor.ts` | | budget governor: `wire/metering.rs`; swap freezer: `wire/system_around.rs`; dispatch tick: `wire/dispatcher.rs` |
| `server/boot/heartbeat.ts` | retirement reconciliation (`wire/shared.rs`), `ui_state` snapshots (`wire/db.rs`) | node and cloud heartbeat, offload sweep: `wire/fleet.rs`; PR review tick, dev bundle reload, bundle probe timer: `wire/system_around.rs`; provider snapshot: `wire/providers.rs`; VAPID: `wire/attention.rs` |
| `server/boot/hold-recheck.ts` | | **Missing** as one function; `wire/providers.rs` |
| `server/boot/http.ts` | TLS, desktop CORS and preflight, compression (`listen.rs`, `slices.rs`, `solo.rs`) | the route table is the routers of every `wire/*.rs` |
| `server/boot/late.ts` | nothing to do: services are found when used (`Registry`) | |
| `server/boot/mac-bridge-wiring.ts` | | `wire/agents_around.rs` |
| `server/boot/post-listen.ts` | state file, banner, port probe (`boot.rs`), planner statistics (`wire/db.rs`) | turn host: `wire/native_agent.rs`; production release, triage, model follow, memory watch, media and temp cleanup: `wire/system_around.rs`; orphan census, process reaper, machine health: `wire/fleet.rs`; quota sweep and sampler, external limit resume: `wire/metering.rs`; self-check rounds: `wire/chat.rs`; browser restore: `wire/browser.rs` |
| `server/boot/production-release-wiring.ts` | | `wire/system_around.rs` |
| `server/boot/quiescence.ts` | `/__daemon/idle` and `restart-when-idle` (`wire/restart.rs`, `daemon.rs`) | the notice to the person when a wait is long: **missing** |
| `server/boot/reattach.ts` | | `wire/chat.rs` |
| `server/boot/relay.ts` | | `wire/relay.rs`; licence switch `wire/system_around.rs` |
| `server/boot/routers-first.ts` | | each crate's `router`; attention aging and finished-session sweep: `wire/attention.rs`, `wire/chat.rs`; hub live feed: `wire/system_around.rs` |
| `server/boot/routers-second.ts` | | each crate's `router`; session tracker timers: `wire/claude_code.rs` |
| `server/boot/scope.ts` | types only | |
| `server/boot/terminals-ws.ts` | orphaned unread rows (`wire/shared.rs`) | live terminals: `wire/terminals.rs`; external sessions: `wire/chat.rs`; app socket heartbeat: `wire/hub.rs`; browser socket reaping: `wire/browser.rs` |
| `server/boot/timers-shutdown.ts` | the shutdown (`boot.rs`, `ShutdownHooks`) | idle GC and heap census are the JavaScript runtime's own; incremental vacuum, keep-awake, loop lag: `wire/system_around.rs`; tool output backfill: `wire/chat_around.rs`; turns, providers, check trees and frozen processes to stop: their crates, through `ShutdownHooks` |
| `server/boot/tracker.ts` | | `wire/claude_code.rs`; usage store: `wire/metering.rs` |
| `server/sidecar-entry.ts` | the binary is its own entry | the `--ai-bridge-daemon` and MCP bridge arguments are not read: `wire/mcp.rs` if its bridge is to be this binary |

## The production supervisor and the way back

`scripts/start-prod.sh` starts this server and no other. Before every launch it asks
`scripts/server-engine.ts` which program to run.

| command | what it does |
| --- | --- |
| `bun run server:engine` | what is running, which programs were healthy or given up on, the last verdict |
| `bun run server:previous [--now]` | leaves the running program for the previous one once the turns in flight have finished; `--now` cuts them |
| `bun run server:retry` | forgets what was given up on: the next start tries it again |

The health check runs beside every start: healthy within 120 s (up to 10 minutes while
the database is being written) and for 60 s more. The same process then stays as the
sentinel (`scripts/server-sentinel.ts`, RUSTSRV-10). A program that fails gives way to
the one of the previous version, kept in `~/.topics/server-rs/<key>/` and started on the
folder it was healthy on (`scripts/server-way-back.ts`). With no previous program the
same one starts again, at most five times in ten minutes, then the supervisor waits and
says so. A server that answers is never restarted for its memory or CPU: that is only
said. What the supervisor says also reaches the bell and the phones through the next
server that answers. In release mode `current` goes back with the program, and
`release.sh` refuses a release whose program was given up on until `server:retry`.

Each release runs the program of its own sources (`scripts/server-program.ts`,
RUSTSRV-11). The key is one hash over the git trees `native/`, `server-rs/` and
`runtime/db/migrations` (`scripts/server-program-key.sh`); CI stamps it in the build
and `topics-server-rs --program` says it. `release.sh` takes the
program from the green «Rust server» run of the same key and keeps it in
`~/.topics/server-rs/<key>/`; until there is one the release waits (exit 5, the
reason in `release.log`). `healthz` says the release (`commit`) and what was compiled
(`programCommit`): same key, not always the same commit.

Once, before the first switch: restart the supervisor, so that the running bash
is the one that reads the switch (`launchctl kickstart -k
gui/$(id -u)/com.armonia.topics-server` on macOS, `systemctl restart
topics.service` on Linux). Read `openspec/changes/server-on-rust/before-switch-on.md`
first: what is listed there as not ported does not answer without Bun.

## Administrator rights from the chat (CHAT-RUN-06, without Bun only)

Once per machine, with the person's password:

| system | install | then |
| --- | --- | --- |
| Linux | `sudo sh scripts/install-askpass.sh <topics-askpass>` | the password is typed under the run |
| macOS | `sudo sh services/admin-mac/install.sh <signed server>` (**not yet tried on a Mac**, see its README) | macOS asks Touch ID, showing the command; from a phone with a registered passkey, Face ID signs it there |
| Windows | none | "Open in terminal" |

Without it a `sudo` of a run fails and the chat says to use the terminal.
`cargo build` makes `topics-askpass` beside the server; packaging it with the
app is not done. Spec: `openspec/specs/chat/CHAT-RUN-06.md`.
