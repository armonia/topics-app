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
