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

Add a module with its `Router` and merge it in `src/slices.rs`. A path or method
nobody claims goes to the bundle and then to Bun. A gated path may be answered
here only while the gate is on.
