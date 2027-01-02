# native/server-relay

Remote access of the Topics server, in Rust, as a library: the relay wire
protocol, the client that dials out, its identity files, and the phone test
tool. Translated from `shared/relay-*.ts`, `server/services/relay-client.ts`,
`server/services/relay-config.ts` and `server/phone-sim/`.

Nothing uses it yet: Bun keeps running its own code.

```sh
cargo test --release --manifest-path native/server-relay/Cargo.toml
cargo build --release --manifest-path native/server-relay/Cargo.toml
bun test ./native/server-relay/parity.test.ts
```

The dialer opens one address at a time, each under a ceiling, and keeps one that
did not open at the end of the list for ten minutes (RELAY-E2E-17). The Bun client
has no such cure.

## What the host gives

| Bun imports | here |
| --- | --- |
| `trovaLink`, `serviRisorsa`, `segnaApertura`, `listActiveShareRefs` (database) | the `client::ShareStore` trait |
| `TOPICS_RELAY_URL`, `resolveSecretsDir`, `TOPICS_TUNNEL_PORT`, TLS | parameters (`config::Dirs`, `client::ClientOptions`) |
| clock, log | `ClientOptions::now`, `ClientOptions::log`, `ClientOptions::timings` |
| `PhoneEnv` | the `phone::PhoneEnv` trait, real one in `phone::RealPhoneEnv` |
| licence switch (`boot/relay.ts`) | the host calls `start` / `stop` |

`client::RelayClient` needs a Tokio runtime. `phone` calls block.

## Bun defects reproduced

Each is marked `Bun parity` in the code; fix them on both sides together.

- With TLS on the tunnel listener, `fetch` accepts the self signed certificate
  but `new WebSocket` does not: every socket through the relay gets 502.
- A tunnel on the default port (443 with TLS, 80 without) refuses every path.
- A guest close reason over 123 bytes leaves the local socket open for good.
- Starting the client twice leaves the older thread open.
- `null` in a binary plist is encoded as an empty dictionary.

## Where it differs from Bun

- A lone surrogate in incoming JSON reads as U+FFFD (a Rust string cannot hold it).
- Local requests carry no `user-agent`; no `permessage-deflate` on either socket.
- AES share keys of 192 bits are not supported (the machine mints 256 bit ones).
- Hostile binary plists stop at a depth and size limit instead of exhausting memory.
- A state file naming pid 0 or 1 signals nothing.
- Log lines are in English.
