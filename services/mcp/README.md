# mcp

Small MCP servers that run next to Topics as separate processes. Topics does not
build or ship them: each one is installed where it is wanted and updated on its
own (the release flow never touches this folder, see
`tests/unit/release-flow-skips-modules.test.ts`).

| Folder | What it is |
|---|---|
| `distilled/` | Exposes learned workflows as tools: every directory under `DISTILLED_DIR` (default `~/.topics/mcp/distilled`) with a `manifest.json` and an executable `run` becomes one tool. `approve.sh` promotes a draft after a scan. |
| `jarvis-browser/` | Pool of parallel, isolated, persistent Chromium sessions behind one daemon (Playwright), with a CLI (`jbrowser`) and an MCP front. See its README. |
| `omega-search/` | One-tool MCP server (no dependencies) that proxies a local memory search API (`OMEGA_HTTP_URL`, default `http://127.0.0.1:3343`). |

Settings that vary per machine are environment variables: `DISTILLED_DIR`,
`JARVIS_BROWSER_STATE_DIR`, `JARVIS_VISION_CMD` (empty = screen reading off),
`OMEGA_HTTP_URL`. No path, token or account of any installation is in the code.

## Tests

`jarvis-browser` needs `npm install` (lock files are not tracked in this repo) and a Chromium (`npx playwright install
chromium`); its tests are `node test/parallel-iso.mjs` and `node test/mcp-smoke.mjs`.
The CI job runs the syntax check of every entry point and, when the
dependencies install, the isolation test. `distilled` and `omega-search` have no
test of their own.

## Left out of the import

- `edm-mail/`: a mailbox client tied to one person's account and Keychain entry.
- `supabase/`: a launcher for one project's credentials.
- `gateway/`: the child roster, secrets and launchd job of one machine, and it
  needs the gateway package that lives outside this module. Its config lists
  services of one installation.
- The launchd `.plist` files of the browser and the gateway: they carry
  absolute home paths; run `daemon.sh` under your own service manager.
