# Programs a person types

Every program under `scripts/` is named by something: package.json, a workflow,
another source file, or a row here. `bun run check:gates-orfani` turns red on a
program nothing names, and on a row whose path is gone. A program nobody would
type again is deleted, not listed: git keeps it.

Paths are from the repository root. The header of each program says how to run it.

| Program | Who types it, and when |
|---|---|
| `scripts/anti-bot/pane-bar.sh` | on the Mac, whoever changes the browser pane: the anti-bot bar on WKWebView |
| `scripts/apple-signing-setup.sh` | the owner of the Apple account, once per certificate: makes CI sign and notarize |
| `scripts/autoland-stats.ts` | the owner of the board, to judge whether the automatic land holds |
| `scripts/backfill-message-senders.ts` | the owner of a database with channel messages older than `sender`, once |
| `scripts/bench/cloud-vs-local/stop-probe.ts` | whoever changes how a cloud session is stopped (spends quota) |
| `scripts/bench/concurrency.ts` | whoever measures N agents at once on the native runtime (spends quota) |
| `scripts/bench/footprint-bounds.ts` | on the Mac with the app running, before quoting the footprint in the READMEs |
| `scripts/bench/ide-footprint.sh` | on the Mac, whoever refreshes the IDE comparison of `bench/README.md` |
| `scripts/bench/native-concurrency.sh` | whoever refreshes the Nth-session cost of `bench/README.md` (spends quota) |
| `scripts/bench/review-list.ts` | whoever changes how the board reads its cards, to time the list on 500 of them |
| `scripts/bench/session-memory.ts` | whoever refreshes the memory-per-session figures in `bench/results` (spends quota) |
| `scripts/bench/stt-prompt-bench.ts` | whoever changes the prompt sent to the speech providers |
| `scripts/bench/turn-time.ts` | whoever refreshes the turn-time figures in `bench/results` (spends quota) |
| `scripts/board-arms.ts` | the owner of the board, to compare the cost of a card with the same work in chat (spends quota) |
| `scripts/board-doctor.ts` | the owner of the board, to find the cards that need an action (`docs/board-protocol.md`) |
| `scripts/boot-audit.mjs` | whoever works on how long a refresh takes to show the first card (`docs/perf-map.md`) |
| `scripts/browser-orphan-bar.sh` | whoever changes the sweep of orphan Chromium processes, before delivering |
| `scripts/card-round-causes.ts` | the owner of the board, to see why cards go another round |
| `scripts/card-weight-replay.ts` | whoever changes the measured weight of a card, to replay the last 72 hours |
| `scripts/check-cross-shell.sh` | whoever changes the native shell: compiles the Windows and Linux branches (`CONTRIBUTING.md`) |
| `scripts/check-frames.mjs` | whoever works on dropped frames during a gesture (`docs/perf-map.md`) |
| `scripts/check-idle-writes.mjs` | whoever changes what an idle window writes (`docs/perf-map.md`) |
| `scripts/conio-licenze.ts` | the seller only, to run the license service (`docs/licenze-rilascio.md`) |
| `scripts/gen-browser-snapshot.mjs` | whoever changes the page the landing demo replays in its Browser pane |
| `scripts/gen-tray-loader-frames.ts` | whoever changes the loader engine or its action map |
| `scripts/hol-probe.mjs` | whoever works on requests queued at boot (`docs/perf-map.md`) |
| `scripts/i18n-coverage.ts` | whoever moves a surface to the dictionary, to count what is left |
| `scripts/idle-cost.sh` | on the Mac with the app running, to measure CPU and memory at rest |
| `scripts/install-askpass.sh` | once per Linux machine, with sudo: the askpass helper of the chat |
| `scripts/install-cli.sh` | a contributor who wants the `topics` command on PATH (`CONTRIBUTING.md`) |
| `scripts/landing-measure.mjs` | whoever changes the frame of the landing demo |
| `scripts/landing-shots.mjs` | whoever refreshes the product images of the landing page |
| `scripts/local-shell-swap.sh` | on the Mac, to try a native fix in the installed app (`CONTRIBUTING.md`) |
| `scripts/measure-job-quota.sh` | whoever changes the core quota of a dispatched agent, to measure its price |
| `scripts/measure-server-spawns.py` | on the Mac, to count the processes the live server starts |
| `scripts/monitor-woken-live.sh` | whoever changes how a `Monitor` answer reaches the chat: live proof, real CLI |
| `scripts/ops/repair-twin-messages.ts` | the owner of a database a Rust server wrote between 27/12/2026 and CHAT-PERSIST-04, once: puts the twin messages back in line |
| `scripts/ops/rotate-logs.sh` | a nightly job of the machine that runs the server (`scripts/ops/README.md`) |
| `scripts/primary-precopy.sh` | the operator of a primary switch, by hand or from a nightly job |
| `scripts/primary-update.sh` | the operator of the primary, to put a commit of main into production |
| `scripts/prova-ciclo-di-vita` | whoever changes the chat lifecycle, before delivering |
| `scripts/prove-live-checkout-fallback.sh` | whoever changes the production fallback tree, before delivering |
| `scripts/readme-shots.mjs` | whoever refreshes the screenshots of the README |
| `scripts/rust-port/bun-routes.ts` | whoever adds a route to the Bun server, to rewrite `server-rs/src/bun-routes.txt` |
| `scripts/set-discord-app.sh` | the owner, to point the Discord presence at another application |
| `scripts/ship.sh` | the owner of the releases, to cut again the version on main (`CONTRIBUTING.md`) |
| `scripts/start-dev-qa.sh` | a developer who wants an isolated instance that keeps its data |
| `scripts/ui-app-phone.mjs` | whoever changes the organizations preview: the walk on a phone |
| `scripts/ui-app-walk.mjs` | whoever changes the organizations preview: the whole walk |
| `scripts/ui-docs/build.mjs` | whoever changes the originals of the example cases of that preview |
| `scripts/ui-flow-canvas-mutant.mjs` | whoever changes the flow canvas walk, to see it turn red |
| `scripts/ui-gallery-shots.mjs` | whoever wants pictures of the screens of the UI gallery |
| `scripts/ui-org-bar.mjs` | whoever changes the two demos of the organizations preview, before delivering |
| `scripts/visual-known.sh` | whoever reads a red visual run, to list its defects as known |
| `scripts/window-cost.mjs` | whoever measures what one window costs (`docs/perf-map.md`) |
| `scripts/windows-ui-verify.sh` | the owner, to measure the UI checks on the Windows PC |

## Read by a test that is itself a gate

Nothing but a test imports these, on purpose: the test is the gate.

| Program | Which test, and what for |
|---|---|
| `scripts/bench/ai-latency-shape.ts` | `tests/e2e/bench-ai-latency.spec.ts`: the writer of the record that `bench/ai-latency.ts` judges |
| `scripts/ci-queue-changes.ts` | `scripts/ci-pr-jobs.test.ts`: the gate on what the merge queue runs |
| `scripts/measure-file-tree.ts` | `native/parity.test.ts` (its percentile); by hand, to time the file tree in JS and in Rust |
| `scripts/route-inventory.ts` | `tests/unit/route-access.test.ts`: the writing routes read off the code |
| `scripts/workflow-expression.ts` | the tests that evaluate the `if:` and `runs-on` of the workflows |
