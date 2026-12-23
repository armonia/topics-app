# The server contract

Black-box HTTP and WebSocket tests that run identically against any server that
serves Topics. Each file starts its own isolated server (own home, database and
port) and stops it.

```bash
bun run test:contract                                             # Bun
TOPICS_CONTRACT_SERVER_CMD='["path/to/rust-server"]' bun run test:contract
TOPICS_CONTRACT_RECORD=1 bun run test:contract                    # rewrite golden.json, against Bun only
TOPICS_CONTRACT_SERVER_CMD='["bun","tests/contract/naive-front.ts"]' bun run test:contract   # must fail on the LAN cases
```

- `golden.json`: status, headers and body (values or types) of every HTTP case.
  Recorded on Linux. A change of behaviour in Bun means recording it again and
  reading the diff.
- `boundary.test.ts`: who gets in. Needs a non-loopback IPv4 on the machine;
  `TOPICS_CONTRACT_NO_LAN=1` skips those cases, and then they are not measured.
- `ws.test.ts`: the app socket and the terminal socket.

Not covered yet: POST/PATCH/DELETE of most routes, routes with a parameter in the
path, `/ws/browser`, `/ws/voice`, SSE of `/api/chat`, TLS, the tunnel listener,
paired devices and guests. The coverage per slice is the "under contract" column
of `openspec/changes/server-on-rust/map.md`.

The suite is not in CI yet: it joins it with the first slice, when there is a
second server to hold to it.
