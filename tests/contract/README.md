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
- `additions.ts`: a field Bun answers and the golden does not have yet is printed,
  not failed; `TOPICS_CONTRACT_STRICT=1`, or any server but Bun, fails on it too.
- `slices/<id>.ts` + `golden/<id>.json`: the cases of one slice of the port (`s6`,
  `s7`...), run by `slices.test.ts` on a server of their own. New cases go here,
  not in `cases.ts`: slices are written in parallel and must not share a file.
  One slice alone: `TOPICS_CONTRACT_SLICE=s6 bun test ./tests/contract/slices.test.ts`,
  with `TOPICS_CONTRACT_RECORD=1` to record it. `map.ts` counts both goldens.
- `boundary.test.ts`: who gets in. Needs a non-loopback IPv4 on the machine;
  `TOPICS_CONTRACT_NO_LAN=1` skips those cases, and then they are not measured.
- `boundary.test.ts` also pairs a device from the LAN: the server must see its
  real address, whatever is in front.
- `ws.test.ts`: the app socket and the terminal socket, binary frames included.
- `roles.test.ts`: one case per role of a paired token (owner, guest, node,
  screen) and the revocation while a socket is open. The full matrix of the gate
  is not here but in `tests/gate-table`.
- `chat.test.ts`: `/api/chat` over SSE, each piece delivered before the model
  sends the next. The model is an endpoint served by the test.

The server gets an environment from an allow list and a stub for every agent CLI,
so what the machine has installed or exports does not show in an answer (Bun is
started with `--no-env-file`; the one program named by an answer, the browser
engine, is masked). It needs
`git`, `node` (PTY bridge), `ps` and `make` (slice `s7`) on the PATH.

Not covered yet: the cases each slice declares out of reach at the top of its file,
`/ws/browser`, `/ws/voice`, TLS, the tunnel listener, guests. The coverage
per slice is the "under contract" column of
`openspec/changes/server-on-rust/map.md`.

In CI it is a step of the `gates` job of `.github/workflows/ci.yml`.
