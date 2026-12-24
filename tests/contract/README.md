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

- `files.test.ts` + `golden-files.json`: every files and git route, on a server
  of its own because those cases write and commit (`files-cases.ts`). The same
  cases hold the Rust library: `native/server-files/parity.test.ts`.
- `golden.json`: status, headers and body (values or types) of every HTTP case.
  Headers include cookies (every attribute, without the secret), CSP, `Vary` and
  CORS (`headersOf` in `normalize.ts`). Recorded on Linux. A change of behaviour
  in Bun means recording it again and reading the diff.
- `boundary.test.ts`: who gets in. Needs a non-loopback IPv4 on the machine;
  `TOPICS_CONTRACT_NO_LAN=1` skips those cases, and then they are not measured.
- `boundary.test.ts` also pairs a device from the LAN: the server must see its
  real address, whatever is in front.
- `ws.test.ts`: the app socket and the terminal socket, binary frames included.
- `chat.test.ts`: `/api/chat` over SSE, each piece delivered before the model
  sends the next. The model is an endpoint served by the test.

The server gets an environment from an allow list and a stub for every agent CLI,
so what the machine has installed or exports does not show in an answer (Bun is
started with `--no-env-file`; the one program named by an answer, the browser
engine, is masked). It needs
`git`, `node` (PTY bridge) and `ps` on the PATH.

Not covered yet: POST/PATCH/DELETE of most routes outside files and git, routes
with a parameter in the path outside that slice, `/ws/browser`, `/ws/voice`, TLS, the tunnel listener, guests. The coverage
per slice is the "under contract" column of
`openspec/changes/server-on-rust/map.md`.

In CI it is a step of the `gates` job of `.github/workflows/ci.yml`.
