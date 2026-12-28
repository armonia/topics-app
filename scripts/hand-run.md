# Programs a person types

Every program under `scripts/` is named by something: package.json, a workflow,
another source file, or a row here. `bun run check:gates-orfani` turns red on a
program nothing names, and on a row whose path is gone. A program nobody would
type again is deleted, not listed: git keeps it.

Paths are from the repository root. The header of each program says how to run it.

| Program | Who types it, and when |
|---|---|
| `scripts/apple-signing-setup.sh` | the owner of the Apple account, once per certificate: makes CI sign and notarize |
| `scripts/autoland-stats.ts` | the owner of the board, to judge whether the automatic land holds |
| `scripts/bench/cloud-vs-local/stop-probe.ts` | whoever changes how a cloud session is stopped (spends quota) |
| `scripts/bench/footprint-bounds.ts` | on the Mac with the app running, before quoting the footprint in the READMEs |
| `scripts/bench/session-memory.ts` | whoever refreshes the memory-per-session figures in `bench/results` (spends quota) |
| `scripts/bench/turn-time.ts` | whoever refreshes the turn-time figures in `bench/results` (spends quota) |
| `scripts/boot-audit.mjs` | whoever works on how long a refresh takes to show the first card (`docs/perf-map.md`) |
| `scripts/browser-orphan-bar.sh` | whoever changes the sweep of orphan Chromium processes, before delivering |
| `scripts/card-round-causes.ts` | the owner of the board, to see why cards go another round |
| `scripts/card-weight-replay.ts` | whoever changes the measured weight of a card, to replay the last 72 hours |
| `scripts/check-frames.mjs` | whoever works on dropped frames during a gesture (`docs/perf-map.md`) |
| `scripts/idle-cost.sh` | on the Mac with the app running, to measure CPU and memory at rest |
| `scripts/install-cli.sh` | a contributor who wants the `topics` command on PATH (`CONTRIBUTING.md`) |
| `scripts/measure-server-spawns.py` | on the Mac, to count the processes the live server starts |
| `scripts/monitor-woken-live.sh` | whoever changes how a `Monitor` answer reaches the chat: live proof, real CLI |
| `scripts/primary-precopy.sh` | the operator of a primary switch, by hand or from a nightly job |
| `scripts/prove-live-checkout-fallback.sh` | whoever changes the production fallback tree, before delivering |
| `scripts/readme-shots.mjs` | whoever refreshes the screenshots of the README |
| `scripts/set-discord-app.sh` | the owner, to point the Discord presence at another application |
| `scripts/start-dev-qa.sh` | a developer who wants an isolated instance that keeps its data |
| `scripts/ui-gallery-shots.mjs` | whoever wants pictures of the screens of the UI gallery |
| `scripts/ui-org-bar.mjs` | whoever changes the two demos of the organizations preview, before delivering |
| `scripts/windows-ui-verify.sh` | the owner, to measure the UI checks on the Windows PC |
