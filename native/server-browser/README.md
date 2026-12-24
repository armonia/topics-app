# topics-server-browser (slice S10, engine only)

The browser pane engine over CDP. The routes and tools of the pane call it
through `BrowserEngine`; it claims no route of its own. `src/slice.rs` builds it
from the server context.

## The sockets

`src/socket/` is `/ws/browser/:contextId` for the server without Bun: viewers,
screencast, viewport, native-pane delegation, the DOM mirror of a hosted pane,
heartbeat and host liveness. `server-app/src/wire/browser.rs` builds it with the
engine; the routes of the pane are `server-browser-api`.

## Not done

- The browser on another computer (`pw-remote`) and the second local engine.
- The macOS background priority of the shared Chromium.
- Boot warm-up (`TOPICS_BROWSER_RESTORE_MAX`, 0 by default in Bun).
- Per-message compression on the socket.
- Closing at once the sockets of a revoked device: `PaneHub::close_device` has no
  caller, so each paired socket checks its device every two seconds.

## Differences from Bun

- Errors carry Playwright's first line; its multi-line call log is not copied.
- A navigation started while the error page of a failed one is still loading
  succeeds here; Playwright fails it as "interrupted by another navigation".
- Focused field and DOM mirror do not reach cross-origin iframes.
- A SIGKILLed server leaves the temporary profile folder behind (the browser
  itself exits with its pipe on unix).

## Translated from `core`, only the part used here

`browser-state-store`, `browser-nav-flight`, `browser-nav-history`,
`browser-site-data`, `browser-network-log` (recording), `browser-chromium-extensions`
(the pick), `headless-chromium-stealth`, `rrweb-recorder`, `browser-idle-reap`,
`atomic-write`.

## Checks

```
cargo test --release                       # needs a Chromium, says SKIPPED without
cargo build --release --example probe
bun native/server-browser/parity/compare.ts      # from the repository root
bun native/server-browser/page-js/generate.ts --check
```

`page-js/` is generated from the functions Bun evaluates; `vendor/` holds
Playwright 1.60.0's injected scripts (Apache-2.0).
