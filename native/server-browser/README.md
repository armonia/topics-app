# topics-server-browser (slice S10, engine only)

The browser pane engine over CDP. The routes and tools of the pane call it
through `BrowserEngine`; it claims no route of its own. `src/slice.rs` builds it
from the server context.

## Take the whole pane or none of it

`/ws/browser` (frames, input, navigation to the viewers) is still Bun's. Routes
moved to this engine without it would drive a browser nobody is watching.

## Still in Bun

- `/ws/browser` and its wiring (viewer counts, `viewport_request`, backpressure).
- The browser on another computer (`pw-remote`) and the second local engine.
- The macOS background priority of the shared Chromium.
- Handing a native pane's cookies to the shared session before a context opens.
- Boot warm-up (`TOPICS_BROWSER_RESTORE_MAX`, 0 by default in Bun).
- The local-file url policy and the DOM mirror url rewrite: `EngineHooks`.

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
