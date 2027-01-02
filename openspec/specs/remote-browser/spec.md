# remote-browser Specification

## Purpose
TBD - created by archiving change complete-spec-coverage. Update Purpose after archive.

## Requirements

### Requirement: BROWSER-NATIVE-HOST-STATUS-01 — Native mirror visibility and control

The native browser host SHALL report mirror viewers and relay health only to its own pane, and the host SHALL be able to pause sharing for its context. A paused mirror SHALL show a clear notice to viewers and SHALL reject all viewer input and stop frame delivery until the host resumes sharing and emits a fresh FullSnapshot.

#### Scenario: The host sees current mirror use and relay health
- **GIVEN** a native pane hosts a browser context with connected mirror viewers
- **WHEN** viewer membership or relay traffic changes
- **THEN** the host pane SHALL receive a status update at most once per second
- **AND** the update SHALL count distinct devices and include KB/s, latest-frame delay, and the latest relay error
- **AND** viewer sockets SHALL NOT receive the host status update

#### Scenario: The host stops and resumes sharing
- **GIVEN** a native pane hosts a browser context with a mirror viewer
- **WHEN** the host stops sharing
- **THEN** viewers SHALL see a notice instead of the mirror and receive no later frame
- **AND** all viewer input SHALL be rejected before it reaches the host
- **AND** a viewer that connects while sharing is paused SHALL receive no snapshot
- **WHEN** the host shares again
- **THEN** viewers SHALL receive a new FullSnapshot before mirror updates resume

#### Scenario: The native session label describes its actual location
- **GIVEN** the browser session runs in the native pane on the Mac
- **WHEN** the tab identifies the session
- **THEN** the label SHALL say it is native on the Mac and SHALL NOT describe it as private

### Requirement: BROWSER-01 — Navigation & Page Control

The system SHALL provide a remote browser panel with URL navigation, back/forward/reload controls, a URL address bar, and visual screenshot-based page rendering within a topic pane.

#### Scenario: Browser panel shows empty state when no session exists
- **GIVEN** a topic pane is configured to display the remote browser
- **WHEN** no browser context exists on the server for this pane
- **THEN** the panel SHALL display a "No browser session" placeholder with a Globe icon
- **AND** the URL bar SHALL be empty and ready for input

#### Scenario: User navigates to a URL via the address bar
- **GIVEN** the remote browser panel is visible with an empty or existing session
- **WHEN** the user types a URL into the address bar and submits
- **THEN** the system SHALL send a navigate request to POST /api/browsers/:id/interact with action "navigate"
- **AND** the panel SHALL display a loading indicator overlay

#### Scenario: A localhost address opened while a remote web client is connected
- **GIVEN** a web client reached through a host that is not this machine
- **WHEN** a pane is asked to open `http://localhost:3000`
- **THEN** the pane SHALL store, and send to whoever loads the page, `http://localhost:3000` unchanged
- **AND** only that client's own <iframe>, framing probe and external open SHALL use the address rewritten to the host it was reached through

#### Scenario: Page screenshot renders after navigation completes
- **GIVEN** the user has navigated to a valid URL
- **WHEN** the server returns a successful navigate response
- **THEN** the panel SHALL fetch a screenshot from GET /api/browsers/:id/snapshot
- **AND** the screenshot SHALL render as an image filling the panel area with object-contain scaling

#### Scenario: URL bar updates to reflect the current page URL
- **GIVEN** the browser has navigated to a page
- **WHEN** the server returns page info including the current URL
- **THEN** the URL bar SHALL update to display the current page URL
- **AND** the parent component SHALL be notified of the URL change via onUrlChange callback

#### Scenario: User navigates back in browser history
- **GIVEN** the browser has visited at least two pages
- **WHEN** the user clicks the Back button in the toolbar
- **THEN** the system SHALL send an interact request with action "back"
- **AND** the screenshot and URL SHALL update to reflect the previous page

#### Scenario: User navigates forward in browser history
- **GIVEN** the browser has navigated back from a page
- **WHEN** the user clicks the Forward button in the toolbar
- **THEN** the system SHALL send an interact request with action "forward"
- **AND** the screenshot and URL SHALL update to reflect the next page in history

#### Scenario: User reloads the current page
- **GIVEN** the browser is displaying a page
- **WHEN** the user clicks the Reload button in the toolbar
- **THEN** the system SHALL send an interact request with action "reload"
- **AND** a loading indicator SHALL appear until the new screenshot is fetched

#### Scenario: User clicks the Home button
- **GIVEN** the browser is displaying a page
- **WHEN** the user clicks the Home button in the toolbar
- **THEN** the browser SHALL navigate to about:blank
- **AND** the panel SHALL return to the "Browser ready" state

#### Scenario: External navigation via navigateUrl prop
- **GIVEN** the remote browser panel is mounted with a navigateUrl prop
- **WHEN** the navigateUrl prop changes to a new URL
- **THEN** the browser SHALL automatically navigate to that URL
- **AND** the onNavigateConsumed callback SHALL be invoked to clear the prop

#### Scenario: Loading overlay appears during page navigation
- **GIVEN** the browser has a current screenshot displayed
- **WHEN** a new navigation is in progress
- **THEN** a semi-transparent loading overlay with a spinner SHALL appear over the screenshot
- **AND** the overlay SHALL disappear once the new screenshot loads

#### Scenario: Browser ready state displays after connection with blank page
- **GIVEN** the browser context exists on the server
- **WHEN** the current URL is about:blank or empty
- **THEN** the panel SHALL display a "Browser ready" message with a Globe icon
- **AND** a hint "Enter a URL above to navigate" SHALL be visible

#### Scenario: Starting browser state displays during initial connection
- **GIVEN** the browser context is being created on the server
- **WHEN** the connection is being established but no screenshot is available yet
- **THEN** the panel SHALL display a spinning loader with "Starting browser..." text

#### Scenario: Browser context info is polled periodically
- **GIVEN** the remote browser panel is mounted
- **WHEN** the panel is idle with no user interaction
- **THEN** the system SHALL poll GET /api/browsers/:id for context info every 2 seconds
- **AND** when the user interacts, polling SHALL accelerate to every 300ms for 3 seconds

#### Scenario: Screenshot is fetched only when context exists
- **GIVEN** the polling loop checks for browser context
- **WHEN** the server returns 404 for the context info request
- **THEN** the system SHALL NOT attempt to fetch a screenshot
- **AND** the panel SHALL show the disconnected state

#### Scenario: Server lists all active browser contexts
- **GIVEN** one or more browser contexts exist on the server
- **WHEN** a client sends GET /api/browsers
- **THEN** the server SHALL return a JSON array of all active browser context details

### Requirement: BROWSER-02 — Agent Interaction

The system SHALL support agent-driven browser interactions including click, type, scroll, hover, screenshot capture, accessibility tree retrieval, JavaScript evaluation, and cookie management through a unified REST endpoint.

#### Scenario: Agent clicks at specific coordinates
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent to /api/browsers/:id/interact with action "click" and x/y coordinates
- **THEN** the server SHALL perform a click at the specified coordinates on the page
- **AND** the response SHALL return { ok: true }

#### Scenario: Agent types text into focused element
- **GIVEN** a browser context with a focused input element
- **WHEN** a POST request is sent with action "type" and a text value
- **THEN** the server SHALL type the specified text into the focused element
- **AND** the response SHALL return { ok: true }

#### Scenario: Agent presses a special key
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent with action "keypress" and a key name
- **THEN** the server SHALL press the specified key (e.g., Enter, Tab, Escape)
- **AND** the response SHALL return { ok: true }

#### Scenario: Agent scrolls at specific coordinates
- **GIVEN** a browser context with a scrollable page
- **WHEN** a POST request is sent with action "scroll" and deltaX/deltaY values
- **THEN** the server SHALL scroll the page by the specified delta at the given coordinates

#### Scenario: Agent hovers over specific coordinates
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent with action "hover" and x/y coordinates
- **THEN** the server SHALL move the cursor to the specified position without clicking

#### Scenario: Agent takes a screenshot
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent with action "screenshot"
- **THEN** the server SHALL capture and return the current page screenshot as an image
- **AND** the format (png/jpeg), quality, and fullPage options SHALL be respected

#### Scenario: Agent retrieves accessibility snapshot
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent with action "snapshot"
- **THEN** the server SHALL return the accessibility tree of the current page as JSON
- **AND** the response SHALL include the page URL, title, and ARIA snapshot

#### Scenario: Agent retrieves text-based accessibility snapshot
- **GIVEN** a browser context with a loaded page
- **WHEN** a GET request is sent to /api/browsers/:id/a11y
- **THEN** the server SHALL return a plain text representation with URL, title, and ARIA snapshot

#### Scenario: Agent evaluates JavaScript on the page
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent with action "evaluate" and a script string
- **THEN** the server SHALL execute the JavaScript in the page context
- **AND** the response SHALL include the evaluation result

#### Scenario: Agent clicks an element by CSS selector
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent with action "click_selector" and a CSS selector
- **THEN** the server SHALL locate and click the element matching the selector

#### Scenario: Agent fills an input by CSS selector
- **GIVEN** a browser context with a loaded page
- **WHEN** a POST request is sent with action "fill" and a selector plus value
- **THEN** the server SHALL fill the matched input element with the specified value

#### Scenario: Agent saves cookies for a browser context
- **GIVEN** a browser context with active cookies
- **WHEN** a POST request is sent with action "save_cookies"
- **THEN** the server SHALL persist the current cookies for later restoration

#### Scenario: Agent loads previously saved cookies
- **GIVEN** cookies have been saved for a browser context
- **WHEN** a POST request is sent with action "load_cookies"
- **THEN** the server SHALL restore the previously saved cookies into the browser context

#### Scenario: Agent resizes the browser viewport
- **GIVEN** a browser context exists
- **WHEN** a POST request is sent with action "resize" and width/height values
- **THEN** the server SHALL resize the browser viewport to the specified dimensions

#### Scenario: Agent retrieves console messages
- **GIVEN** a browser context has logged messages to the console
- **WHEN** a GET request is sent to /api/browsers/:id/console
- **THEN** the server SHALL return all captured console messages for that context

#### Scenario: User clicks on screenshot to interact with page
- **GIVEN** the browser panel is displaying a page screenshot
- **WHEN** the user clicks on the screenshot image
- **THEN** the click coordinates SHALL be mapped from the display image to the actual viewport dimensions
- **AND** an interact request with action "click" SHALL be sent with the mapped x/y coordinates

#### Scenario: User scrolls on screenshot to scroll the page
- **GIVEN** the browser panel is displaying a page screenshot
- **WHEN** the user scrolls the mouse wheel over the screenshot
- **THEN** scroll events SHALL be throttled to one per 100ms
- **AND** the deltaX/deltaY values SHALL be sent via an interact request with action "scroll"

#### Scenario: User types text via keyboard into the browser
- **GIVEN** the browser panel container is focused
- **WHEN** the user types regular characters on the keyboard
- **THEN** the characters SHALL be buffered for 50ms and sent as a single "type" action
- **AND** special keys (Enter, Tab, Escape, arrows, function keys) SHALL be sent immediately as "keypress" actions

#### Scenario: Browser context is deleted when pane closes
- **GIVEN** a browser pane is open with an active server-side context
- **WHEN** the user closes the browser pane
- **THEN** a DELETE request SHALL be sent to /api/browsers/:id
- **AND** the server SHALL destroy the browser context and broadcast a "browser-deleted" event

### Requirement: BROWSER-CHAT-01 — Per-topic browser state persists to disk and is restored on cold open

The system SHALL persist a browser context's storage state to
`<DATA_DIR>/browser-state/<sanitized-contextId>/storage.json`, flushing it synchronously
when the context is destroyed, and SHALL restore both that storage state and the last
visited URL when the context is created again from cold. The topic's `browserState.url`
SHALL reflect the last navigation.

An IndexedDB record in the saved storage state that the browser engine cannot replay
(no value, or no key in a store that has neither a key path nor a key generator) SHALL NOT
keep the context from being created: the system SHALL drop that record alone and restore
the rest of the state.

#### Scenario: Storage file is written when the context closes
- **GIVEN** a topic whose browser context has been opened and navigated to a URL via `POST /api/browsers/:id/agent/open`
- **WHEN** the context is destroyed via `DELETE /api/browsers/:id`
- **THEN** `storage.json` exists at the canonical path for that context id
- **AND** it parses to an object with a `cookies` array and an `origins` array

#### Scenario: Reopening from cold restores the URL
- **GIVEN** the context was destroyed after navigating to `https://example.com`
- **WHEN** a request re-creates it lazily (`POST /api/browsers/:id/agent/screenshot`)
- **THEN** the call succeeds and returns a file `path` plus a positive `bytes`, and no inline base64 payload
- **AND** the bytes on disk at that path match the reported size
- **AND** `GET /api/browsers/:id` reports a URL containing `example.com` — the fresh context is not sitting on `about:blank`
- **AND** the topic's `browserState.url` contains `example.com`

#### Scenario: Recording the last URL never scans the whole topics table
- **GIVEN** a navigation in a browser context owned by a topic (8-char id prefix, full id, or stored `browserState.contextId`)
- **WHEN** the navigation hook records `browserState.url`
- **THEN** the owner is found with indexed or narrow-column lookups, never by loading every topic
- **AND** a topic row with malformed `browser_state` JSON does not make the lookup fail for other contexts

#### Scenario: A saved record that lost its out-of-line key does not keep the pane from opening
- **GIVEN** a saved storage state with an IndexedDB object store that uses out-of-line keys, holding one record without a key and one with it
- **WHEN** the context is created from cold
- **THEN** the context opens without error
- **AND** the record with its key, the cookies and the localStorage are restored

### Requirement: BROWSER-CHAT-02 — Live pane transport: push frames, input latency, degradation and recovery

The system SHALL stream the remote browser pane over a per-context WebSocket
(`/ws/browser/:id`), driving the pane's rendered surface, and SHALL degrade and recover
without stranding the pane. Numeric ceilings are read from
`tests/e2e/perf-baseline.json` (`browser_ws_streaming`), not hard-coded here.

Un download che PARTE SHALL annunciarsi in una spia dentro la tab, nella corsia dei
segnali; NON SHALL aprire da sé nessuna superficie sopra la pagina. Un clic sulla spia
SHALL aprire il foglio della tab con la sezione Download già aperta. Alla rimozione
dell'ultima voce la spia SHALL sparire.

> Cosa cambia e perché. La versione precedente diceva «il bottone compare nella
> TOOLBAR e il menu si apre da sé», e quella barra non esiste più
> (`TOPIC-BROWSER-02`). Il foglio non è il suo erede per questo: copre la pagina e
> la congela, quindi un file che arriva mentre leggi fermerebbe la lettura per
> riferire una cosa che in quell'istante nessuno ha chiesto. Resta vero il
> reclamo originale che aveva prodotto lo scenario — un download non deve essere
> muto — e resta vero il suo seguito: la lista è chiudibile e riapribile.

#### Scenario: First frame arrives push-driven after the socket opens
- **GIVEN** a browser pane is mounted for a topic via the `browser:open-and-navigate` event
- **WHEN** the first `frame` message arrives on the browser WebSocket
- **THEN** the elapsed time since the socket opened is below the `first_frame_ms_ceiling` baseline

#### Scenario: Input round-trip stays under the p95 ceiling
- **GIVEN** a connected pane whose clickable surface is the WebRTC `<video>` element
- **WHEN** the user clicks it repeatedly until at least `input_latency_sample_size_min` click→frame pairs are measured
- **THEN** the p95 of those round trips is below the `input_latency_p95_ms_ceiling` baseline

#### Scenario: Sustained frame rate stays within the bandwidth ceiling
- **GIVEN** a connected pane receiving frames
- **WHEN** at least `frame_count_in_2s_floor` frames have arrived
- **THEN** the measured bandwidth is below the `bandwidth_kbps_ceiling` baseline

#### Scenario: A transient socket drop reconnects and the surface returns
- **GIVEN** a connected pane showing the WebRTC `<video>` surface
- **WHEN** the WebSocket is closed underneath it
- **THEN** the client opens a NEW socket rather than staying in polling
- **AND** the `<video>` surface returns once the transport renegotiates

#### Scenario: With no socket at all the pane reports fallback, never "connecting"
- **GIVEN** the browser WebSocket constructor throws so no socket can be opened
- **WHEN** the pane mounts
- **THEN** the connection indicator is visible and carries the `connection-fallback` class within the `fallback_http_grace_ms_ceiling` baseline
- **AND** it does not carry the `connection-connecting` class

#### Scenario: The pane streams its real size on open and on resize
- **GIVEN** a browser pane has just opened its socket
- **THEN** a `resize` message is sent carrying a positive width, a positive height and a `deviceScaleFactor` of at least 1
- **WHEN** the window is resized
- **THEN** a further `resize` message is sent

#### Scenario: A download announces itself in the tab and is dismissible
- **GIVEN** a connected pane
- **WHEN** the server pushes a completed download
- **THEN** a downloads cue appears in the tab, no address row appears over the page, and the tab sheet does not open by itself
- **WHEN** the user clicks that cue
- **THEN** the sheet opens with the downloads list already open, the address field is not focused, and the entry names the file, links to its href and shows its size
- **WHEN** the user presses Escape the list closes, and clicking the downloads row in the sheet reopens it
- **WHEN** the user dismisses the last entry, the cue disappears from the tab

### Requirement: BROWSER-CHAT-03 — Agent control of the browser over REST, including other sessions' tabs

The system SHALL expose the browser to an agent through per-context REST endpoints
(`open`, `observe`, `get-text`, `extract`, `act`, `point`), SHALL broadcast an
`agent_active` true→false pair around every locked operation even when the operation
fails, and SHALL let a session that owns no pane list and drive another topic's tab by
`contextId`.

#### Scenario: browser_open navigates and reports the landed page
- **WHEN** the agent posts a URL to `POST /api/browsers/:id/agent/open`
- **THEN** the response carries no `error`, a `url` matching the requested host and a string `title`

#### Scenario: browser_observe returns a compact ref snapshot, with the screenshot opt-in
- **GIVEN** a context sitting on a page
- **WHEN** the agent posts `{ full: true }` to `agent/observe`
- **THEN** the response carries a `snapshot` of numbered ref lines (`[1] link …`), a `count` of at least 1, `full: true` and a non-empty `url`
- **AND** `screenshot_path` is absent — the capture is opt-in
- **WHEN** the agent observes again without `full`
- **THEN** the response reports `full: false` and an incremental snapshot ("no element changes" / "same structure" / "navigated")
- **WHEN** the agent observes with `{ screenshot: true }`
- **THEN** `screenshot_path` is the absolute path of an image file on disk, of non-trivial size, and never the image bytes in the response

#### Scenario: get-text and extract read the page
- **GIVEN** a context sitting on a page
- **WHEN** the agent posts to `agent/get-text`
- **THEN** it receives non-empty `text`
- **WHEN** the agent posts `{ fields: { heading: "h1" } }` to `agent/extract`
- **THEN** it receives no `error` and a string value for `heading`

#### Scenario: agent_active pairs even when the action fails
- **GIVEN** a client listening on `/ws/browser/:id`
- **WHEN** the agent posts an `act` naming an element id that does not exist
- **THEN** the endpoint fails soft (HTTP 200 with an `error`, or 500)
- **AND** the socket has received an `agent_active: true` followed by an `agent_active: false`

#### Scenario: A pane-less session lists and drives another topic's tab
- **GIVEN** topic A has an open browser context, and a session key that owns no pane of its own
- **WHEN** that session posts to `/api/sessions/:key/browser/list-tabs`
- **THEN** topic A's tab is listed with `kind: "topic"`, the topic's name as `label`, its current URL, and `isOwn: false`
- **WHEN** that session posts `get-text` with `contextId` set to topic A
- **THEN** it receives non-empty text
- **WHEN** it posts `get-text` with an unknown `contextId`
- **THEN** the response is HTTP 404 with an error naming "unknown contextId" and listing the live ids, and no phantom context is created

#### Scenario: browser_point fails soft when the vision backend is unavailable
- **GIVEN** the Moondream backend is unreachable or unauthenticated on the test server
- **WHEN** the agent posts a description to `agent/point`
- **THEN** the response is either a structured `error` naming the cause, or a success carrying `clicked: true` and numeric point coordinates

#### Scenario: The old gateway's browser-isolation bridge is gone
- **WHEN** `server/routes/topics.ts` is read
- **THEN** it contains no occurrence of `browserTargetIdCache`, `BROWSER ISOLATION`, `isolationInstruction` or `BrowserIsolation`

### Requirement: BROWSER-CHAT-06 — The browser identifies a selected component and verifies a page after a change

The browser selector SHALL include framework component metadata when a development build
exposes it. The metadata SHALL identify React, Vue 3, or Svelte, include the source location of the
selected element when available (where its markup is written, not where its component is used), and never invent a component name when the framework metadata is absent. React owner
inspection SHALL stop after 200 fibers and list no more than five owners. `browser_verify` SHALL
reload the current pane or navigate to the supplied URL, wait for the load event (external
stylesheets included) for at most 15 seconds, save a screenshot to a file and return its path, never
the image data, return console errors and failed requests from that load, and evaluate optional CSS
selector checks for text, visibility, or exact computed-style values. It SHALL be available to
the browser agent through REST and MCP and on native panes.

#### Scenario: A selected React element names its component and source
- **GIVEN** a React development page with source metadata on the selected element
- **WHEN** the human selects an element in the browser pane
- **THEN** the chat context includes DOM, computed styles, the selected-area screenshot, and the component name, file, line, and owners

#### Scenario: Verify reports the CSS value after a page reload
- **GIVEN** a local fixture page open in a browser pane and a CSS edit that changes its background color
- **WHEN** the agent calls `browser_verify` with a check for the new color
- **THEN** the response includes a screenshot and the check passes with the new computed value
- **WHEN** the agent checks for the old color
- **THEN** the check fails and reports the new value found
- **AND** console errors and failed requests are limited to the reload performed by this call

### Requirement: BROWSER-CHAT-04 — Opening, driving and closing a browser pane from a topic

The system SHALL mount a remote browser pane inside a topic from the chat surface, SHALL
say in the tab's own icon that an agent holds the lock and what it is doing, SHALL draw
NOTHING over the page while it holds it, SHALL let the user take control back with a
single gesture on the page or on that icon, SHALL offer a select-element mode that feeds
the chat, and SHALL close the pane in live clients on a remote close.

#### Scenario: A browser pane can be opened in a topic
- **GIVEN** a topic is open
- **WHEN** the user picks Browser from the add-pane menu, or the canonical `browser:open-and-navigate` event is dispatched
- **THEN** a pane root marked `[data-browser-pane]` is visible

> Written from the test, and no wider: the E2E falls back to dispatching the event when
> the add-pane menu does not expose a Browser entry, so what is pinned is that the pane
> mounts, not that the menu path is the one taken.

#### Scenario: In a project window an existing browser pane takes the agent's next page for its context
- **GIVEN** a project window with two chats in two groups, an existing browser pane for the first chat's context in its group, and focus on the second chat's group
- **WHEN** the first chat's agent opens another page for that context
- **THEN** the existing browser pane stays in the first chat's group and shows the page
- **AND** no duplicate sheet is added to the topic's browser window

#### Scenario: An agent's first page in a project chat opens the topic's mini browser
- **GIVEN** a project window contains a chat pane for a topic with no browser window or browser pane for this context
- **WHEN** that chat's agent opens a page with `open_browser_pane`
- **THEN** the page appears as the active sheet in the topic's browser window, minimized and visible on screen
- **AND** no browser pane is added to the project layout
- **AND** the first link clicked in that chat still opens in the project layout as specified by `LINK-TAB-02`

#### Scenario: /browser <url> opens the pane and labels the tab
- **GIVEN** a topic chat is open and focused
- **WHEN** the user sends `/browser https://example.com` in the composer
- **THEN** a `[data-browser-pane]` root becomes visible
- **AND** a tab is shown naming the destination (or the generic browser/chat label while the shared session is still negotiating)

#### Scenario: @browser registers the browser tool surface with the provider
- **GIVEN** the server is running a passthrough provider (`claude` or `openai`)
- **WHEN** the user sends a message beginning with `@browser`
- **THEN** the provider request carries at least the tools `browser_open`, `browser_observe`, `browser_act`, `browser_extract`, `browser_screenshot` and `browser_point`
- **AND** on any other provider the scenario does not apply — the tool surface is upstream-managed

#### Scenario: The route dispatches a browser tool only for the providers that do not run it themselves
- **GIVEN** a topic on the native runtime, whose agent executes `browser_*` in-process and announces each call before its arguments are streamed
- **WHEN** four such calls are announced in a turn with empty arguments
- **THEN** the route dispatches none of them — the BrowserService is not touched
- **AND** the four calls are still shown in the transcript, since only the second execution is removed
- **AND** on a passthrough provider (`claude`, `openai`), whose tool surface the route itself registered, all four are dispatched

#### Scenario: A provider on a key of its own ends its turn while the browser is still at work
- **GIVEN** a chat on a passthrough provider, whose turn ends as soon as the model has asked for `browser_open`
- **WHEN** the page answers after that end
- **THEN** the answer is on that call, in the message of the turn that asked, and is still there after a reload

> Tests: `native/server-app/src/wire/chat_api/turn/own_key_tests.rs` (the provider against a stand-in of its API),
> `native/server-chat-api/src/bin/stream_driver/restart.rs` (the answer after the end).

#### Scenario: An agent at the wheel is said by the tab, not by a veil over the page
- **GIVEN** a mounted browser pane connected to its socket
- **WHEN** `agent_active: true` is broadcast with an action
- **THEN** the pane's tab shows its type icon with `data-kind="agent"`, whose title names the action in progress
- **AND** nothing is layered over the page area: the page stays readable, the only thing over it being a layer that paints no ink and exists to swallow clicks
- **WHEN** `agent_active: false` is broadcast, both the agent icon and that layer go

#### Scenario: A click on the page takes the wheel back
- **GIVEN** an agent is driving the pane
- **WHEN** the user clicks anywhere on the page
- **THEN** a `take_control` message is sent on the browser socket
- **AND** a short, non-blocking notice says the control is theirs again
- **AND** the agent state clears under the gesture, without waiting for the server's `agent_active: false`, which follows and is idempotent
- **AND** no Take control button exists anywhere: the gesture is the click

#### Scenario: The tab's agent icon is the other handle, and the only one on the native shell
- **GIVEN** an agent is driving the pane
- **WHEN** the user clicks the tab's `data-kind="agent"` icon
- **THEN** the same `take_control` message is sent, with the same notice
- **AND** on the desktop shell, whose page is a native child view that composites above the DOM and can carry no layer, this is the handle: the native pane publishes the same command and sends the same frame on its executor socket

#### Scenario: A socket that died is not reporting an agent any more
- **GIVEN** an agent is driving the pane
- **WHEN** the socket closes without an `agent_active: false` (a server restart mid-turn)
- **THEN** the agent state clears, so the tab reports the broken link instead of the agent and no invisible layer keeps swallowing clicks

#### Scenario: Cmd+Shift+E selects an element and feeds it to the chat
- **GIVEN** a mounted browser pane showing the WebRTC `<video>` surface
- **WHEN** the user presses Cmd+Shift+E
- **THEN** the select-element overlay mounts
- **WHEN** the user clicks a point on the overlay
- **THEN** a `chat:insert-text` event carries the element's identification (css path and selector), its bounding box, its markup in an HTML code block and its computed style in a CSS code block
- **AND** a separate `chat:attach-image` event carries the crop as a `data:image/png;base64,` attachment

#### Scenario: localhost is not force-framed — it follows the framable probe
- **GIVEN** a pane pointed at `http://localhost:3333` whose `/api/browsers/framable` probe reports `framable: false`
- **WHEN** the pane renders
- **THEN** no iframe is rendered — the retired localhost force-frame does not return
- **AND** the pane falls back to the streaming WebRTC surface rather than a dead pane

#### Scenario: The framable probe runs only for a same-origin JSON POST
- **WHEN** `/api/browsers/framable` is called with GET, without a JSON body, or from another origin
- **THEN** it SHALL answer with an error and probe nothing

#### Scenario: The seed never reloads a context that is already showing a page
- **GIVEN** a pane whose stored url is `X` and whose server-side context is already loaded on `X`, as happens after a web-client reload or when a second device opens the same pane
- **WHEN** the pane mounts and the seed decides whether to navigate
- **THEN** the seed SHALL ask whether the CONTEXT has already loaded, not whether two url strings are equal, which after the pane persists its url they always are
- **AND** no navigation SHALL be sent, because `page.goto` on the same url is a real reload that would discard scroll, a half-filled form and session state, and would do so for every viewer of a shared session
- **AND** when the answer cannot be obtained the seed SHALL leave the context alone, a skipped seed being recoverable from the address bar while a reload under someone's hands is not

> The url comparison is the trap this scenario exists to keep shut: it reads
> "not loaded yet" for a context that has been live for hours.

#### Scenario: A remote close removes the pane in live clients
- **GIVEN** a mounted browser pane whose context id is the topic id
- **WHEN** `POST /api/topics/:id/browser/close-pane` is called
- **THEN** the request succeeds and the pane root disappears from the live client

#### Scenario: An agent's page op on a topic with no pane opens the topic's mini browser first
- **GIVEN** a chat (non-task) topic with a persisted browser url and no attached pane (no native delegate, no viewer socket)
- **WHEN** the agent calls a page op (`screenshot`, `eval`, or any bridged op except `browser_status`) on its own topic without a `contextId` override
- **THEN** the server SHALL run the chat-branch opening sequence first (announce the mini browser, then navigate) and dispatch the op afterwards
- **AND** the announced url SHALL be the live context's own url when BrowserService already holds one for that contextId (non-empty, not `about:blank`), the persisted url only when no live context exists
- **AND** a context already on the announced url SHALL NOT be navigated again, so nothing typed in the page is lost
- **AND** when a pane is already attached, a `contextId` override is passed, the topic is a task dispatch, no url is persisted and no live context exists, or the op is `browser_status`, the server SHALL dispatch directly with no announce
- **AND** when the opening fails or no pane attaches in time, the op SHALL still dispatch (headless fallback) and never fail because the pane did not open
- **AND** the server SHALL attempt the opening at most once per contextId every 60 s: ops inside the window after a pane-less attempt SHALL dispatch headless directly

### Requirement: LINK-TAB-01 — A link opens in a TAB of the Topics browser, never in a detached window

The system SHALL route every link a user clicks inside the app (chat markdown, terminal,
tool cards, board previews) through one door, which SHALL open the URL as a tab of the
Topics browser in the current window. The system SHALL use the system browser only on an
explicit gesture (Cmd/Ctrl-click, middle click, or an "open externally" action) or for a
scheme a browser pane cannot host. The system SHALL NOT open a detached native window, and
SHALL NOT let a click end in nothing: when no surface can host a tab, the link SHALL fall
back to the system browser.

A page that asks for `window.open` / `target="_blank"` inside a browser pane SHALL get a
SECOND tab in the same strip: the pane that asked SHALL keep the page it is showing.

#### Scenario: A link in the chat opens a browser pane in the same window
- **GIVEN** an assistant message containing a markdown link to an external URL
- **WHEN** the user clicks it with no modifier
- **THEN** a pane root marked `[data-browser-pane]` becomes visible in that window
- **AND** nothing is handed to the external channel

#### Scenario: Cmd-click leaves the app on purpose
- **GIVEN** the same message
- **WHEN** the user clicks the link with Cmd/Ctrl held
- **THEN** the external channel receives that exact URL
- **AND** no browser tab is opened for it

#### Scenario: A scheme no pane can host goes out whatever the gesture
- **GIVEN** a link with a non-http(s) scheme (`mailto:`, `tel:`, an editor's custom scheme)
- **WHEN** the user clicks it
- **THEN** it is handed to the external channel, because a browser pane cannot load it

#### Scenario: Nobody can host the tab
- **GIVEN** a surface where no window claims the open-tab request (a detached pop-out)
- **WHEN** a link is clicked
- **THEN** it opens in the system browser rather than doing nothing at all

#### Scenario: An anchor of the app's own UI with `target="_blank"` opens a pane
- **GIVEN** an anchor rendered by the app itself carrying a bare `target="_blank"` (the changelog footer, a dev-server port, a fetched URL, a profile link)
- **WHEN** the user clicks it with no modifier
- **THEN** a pane root marked `[data-browser-pane]` becomes visible in that window
- **AND** no page is opened outside the app, which under the desktop shell is what made the click a silent no-op

#### Scenario: `target=_blank` inside a pane becomes a second tab
- **GIVEN** a page in a browser pane whose link carries `target="_blank"`
- **WHEN** the link is followed
- **THEN** the request is queued per pane and drained by the client, which opens a new tab
- **AND** the pane that asked keeps the page it was showing (it does NOT navigate in place)

#### Scenario: A sized `window.open` is a login popup that keeps its opener
- **GIVEN** a page in a browser pane, a cross-origin frame inside it, or a page that is itself such a popup
- **WHEN** it calls `window.open` with a width and a height (the Google Identity Services and Apple sign-in popups)
- **THEN** it gets a live window back, in the pane's session, whose `opener.postMessage` reaches it
- **AND** a `window.close()` in that popup closes its window

#### Scenario: An agent reads, types in and closes that popup
- **GIVEN** an agent driving a native pane whose page has such a popup window open
- **WHEN** it uses `browser_observe`, `browser_act`, `browser_eval` or `browser_screenshot`
- **THEN** the call runs in the popup, the newest one still open, and an object result says so in `popup`
- **AND** `browser_eval` with `window.close()` has the shell close the window, after which the calls run in the pane again
- **AND** `browser_open` and the login-state tools stay on the pane

### Requirement: LINK-TAB-02 — Where the link-opened tab lands

The system SHALL place a link-opened tab beside the browser strip the user is already
looking at rather than tiling a new cell for every link, and SHALL insert it right after
the tab it was opened from, the way a browser does. When no browser pane exists yet, the
system SHALL split one out beside the pane the click came from, keeping the source pane
visible.

A link clicked in the chat of a topic SHALL NOT follow this rule on a viewport of 768 px
or wider: it SHALL land in that topic's browser window as specified by
`TOPIC-BROWSER-04`. This rule keeps governing links from terminals, browser panes,
project windows, task drawers, and every origin on a narrower viewport.

#### Scenario: A link in a topic chat lands in the topic window
- **GIVEN** a desktop-width window whose focused group holds a topic chat and a terminal, and no browser pane
- **WHEN** a link in that chat is opened
- **THEN** no split is created and the topic's browser window shows the link as its active tab

#### Scenario: A link in a chat hosted by a project window stays in that layout
- **GIVEN** a project window whose layout holds only the chat of one of its topics, and that topic has no browser window yet
- **WHEN** a link in that chat is opened
- **THEN** a browser pane appears in the project's layout and no sheet is added to the topic's window

#### Scenario: The first link splits a browser out beside the chat
- **GIVEN** a window narrower than 768 px whose focused group holds a chat and a terminal, and no browser pane
- **WHEN** a link is opened
- **THEN** the target is that same group, split, anchored right after the pane in focus

#### Scenario: The first link from a terminal splits a browser out beside it
- **GIVEN** a window whose focused group holds a chat and a terminal, and no browser pane
- **WHEN** a link is opened from the terminal
- **THEN** the target is that same group, split, anchored right after the terminal

#### Scenario: The second link joins the strip the first one made
- **GIVEN** a window that already has a group holding a browser pane
- **WHEN** another link is opened from a non-chat origin
- **THEN** the tab joins THAT group without splitting, anchored on its browser pane

#### Scenario: The click's origin wins over the focus
- **GIVEN** a click coming from a terminal or from a browser pane that is not the focused one
- **WHEN** the link is opened
- **THEN** the tab lands beside the pane the click came from, not where focus happened to be

#### Scenario: A vanished anchor appends instead of throwing
- **GIVEN** an anchor pane id that no longer exists in the group
- **WHEN** the tab is inserted
- **THEN** it is appended at the end of the strip and no error reaches the user

### Requirement: CD-CLOSE-01 — A browser tab closed on one device disappears live on the other

> Written from `tests/e2e/browser-cross-device-close.spec.ts`. It lives here
> rather than under `tab-sync-e2e` because it is specific to BROWSER panes: the
> generic cross-device pane reconciliation (`TAB-SYNC-02`) merges as a UNION, so
> a removal there deliberately does NOT propagate, and browser closes ride a
> separate rail. The two eviction guards — a pane re-opened after the close, and
> the five-minute window — are not exercised by this test.

Closing a browser tab on one device SHALL remove it from another connected
device LIVE, without a reload. The pane-store's cross-device broadcast
reconciles with a union so that no client can wipe another's tabs, which means a
removal does not travel that way; the close therefore SHALL travel as its own
close-marker, synced over `/ws`, and the receiving device SHALL evict the
matching `browser:<context>` pane on receipt rather than merely stop resurrecting
it at the next hydrate.

The eviction SHALL be targeted: a sibling browser tab SHALL survive.

#### Scenario: Both devices show both browser tabs
- **GIVEN** two connected clients and two browser panes seeded in the shared pane store before either loads
- **WHEN** the second device finishes hydrating
- **THEN** it SHALL show a tab for each of the two browser panes

#### Scenario: The close propagates without a reload
- **GIVEN** those two devices
- **WHEN** the first device closes one browser tab through the tab's own close control
- **THEN** the second device SHALL stop showing that tab, without being reloaded

#### Scenario: The sibling tab survives
- **GIVEN** the same close
- **WHEN** the second device is inspected afterwards
- **THEN** the other browser tab SHALL still be visible

### Requirement: CD-CLOSE-02 — Closing a browser tab publishes its close-marker to the shared channel

The GLOBAL close path SHALL write the cross-device close-marker, not only the
close path of a tab inside a project. Writing it in one of the two places is
exactly the gap that left a tab closed on the desktop still standing on the
phone.

The marker SHALL be published to the shared `tombstones-browser` key of the
`ui_state` channel, listing the context id of the closed browser tab.

#### Scenario: A global browser tab's close is published
- **GIVEN** a connected client showing a global (non-project) browser tab
- **WHEN** the tab is closed through its own close control
- **THEN** the shared `tombstones-browser` value SHALL come to list that tab's context id

### Requirement: BROWSER-KBD-01 — La tastiera la sceglie il campo che hai toccato, non quello che riceve il fuoco

Toccando un campo dentro un pane browser dal telefono, la tastiera che si apre
SHALL corrispondere al TIPO di quel campo. Nel co-browse la pagina remota è uno
specchio non interattivo: il fuoco lo prende un campo di cattura NOSTRO, e il
sistema operativo sceglie la tastiera guardando quello — quindi email, numero e
password davano tutti la tastiera di testo.

Il profilo di tastiera SHALL essere copiato sul campo di cattura PRIMA di dargli
il fuoco: gli attributi vengono letti al momento del fuoco, e cambiarli dopo non
aggiorna una tastiera già aperta.

Dal nodo effettivamente toccato il sistema SHALL RISALIRE al campo che scrive
davvero — il dito atterra sull'etichetta, sulla cornice, sull'icona dentro il
bordo — seguendo le tre forme in cui i siti veri scrivono un campo: il campo che
contiene il punto, l'etichetta che punta al proprio controllo, l'etichetta che lo
avvolge. La risalita SHALL essere LIMITATA in profondità.

Un elemento che NON è un campo SHALL produrre nessun profilo, non quello di
ripiego: aprire una tastiera su un bottone è un difetto, non un default.

La DECISIONE su quali attributi producono quale tastiera SHALL stare in un punto
solo, condiviso col server: sul ramo video non esiste nessuno specchio da
interrogare e il descrittore del campo a fuoco arriva dalla rete. Una tabella
sola, due strade per riempirla.

#### Scenario: il dito sull'etichetta
- **GIVEN** un tocco sull'etichetta di un campo email
- **THEN** SHALL essere risolto il campo email, e la tastiera SHALL essere quella delle email

#### Scenario: il dito su un bottone
- **GIVEN** un tocco su un elemento che non scrive
- **THEN** NON SHALL essere applicato nessun profilo di tastiera

### Requirement: BROWSER-FORGET-01 — Si cancella ESATTAMENTE ciò che è stato mostrato

Fra il «cosa cancello» che una persona ha LETTO e il «cancella» che ha premuto NON
SHALL infilarsi un secondo confronto: la cancellazione SHALL passare al servizio
ESATTAMENTE i nomi elencati, senza ricavarli di nuovo dall'indirizzo.

L'elenco SHALL essere PRECISO: un sottodominio è un contenitore SUO e NON SHALL
finire dentro quello del dominio padre.

Un motore che NON è il nostro SHALL essere DICHIARATO tale, invece di elencare
zero contenitori — che si legge come «non c'è niente da cancellare».

Senza l'elenco la richiesta SHALL essere RIFIUTATA, e il servizio NON SHALL essere
chiamato. Le voci che non sono nomi SHALL essere SCARTATE invece di essere passate
giù. Un elenco VUOTO SHALL essere una richiesta valida che non cancella niente.

#### Scenario: un sottodominio
- **GIVEN** un contenitore di un sottodominio
- **THEN** NON SHALL essere cancellato insieme al dominio padre

#### Scenario: nessun elenco
- **GIVEN** una richiesta senza i nomi da cancellare
- **THEN** SHALL essere rifiutata senza chiamare il servizio

### Requirement: BROWSER-CHROME-01 — I toni dei segnali usano i valori MISURATI, e ogni tono nomina entrambi i temi

I toni di stato SHALL usare i valori di colore MISURATI sopra la propria tinta di
fondo, non una sfumatura grezza: misurate nel tema chiaro, due delle sfumature
usate stavano sotto la soglia di leggibilità, e solo una la superava.

NESSUN tono SHALL reintrodurre una sfumatura che quella misura ha bocciato, e il
tono attivo NON SHALL ricadere sul colore del marchio non misurato nel tema
chiaro.

OGNI valore di colore SHALL nominare una sfumatura per ENTRAMBI i temi, e nessuno
SHALL inchiodare bianco o nero. Ogni tono SHALL portare un fondo E un colore di
testo.

#### Scenario: il tema chiaro
- **GIVEN** un tono sopra la propria tinta
- **THEN** SHALL superare la soglia di leggibilità

#### Scenario: un tono nuovo
- **GIVEN** un valore che nomina una sola sfumatura
- **THEN** il banco SHALL fallire

### Requirement: BROWSER-DEV-01 — La modalità dispositivo si legge dall'IDENTIFICATIVO che la vista sta servendo

La modalità di emulazione SHALL essere DEDOTTA dall'identificativo che la vista
sta REALMENTE servendo, non da uno stato tenuto a parte: ogni volta che quello si
desincronizzava il selettore tornava a dire una cosa mentre il sito ne vedeva
un'altra.

Le due modalità che emulano SHALL portare un identificativo; quelle che NON
emulano NON SHALL portarne, né una misura.

Le due modalità che emulano NON SHALL essere confuse fra loro pur condividendo
parte del testo.

NON SHALL essere dichiarata una modalità che la pagina non può riportare.

Nessuna preimpostazione SHALL portare campi che nessuno legge.

#### Scenario: un identificativo di telefono
- **GIVEN** la vista che serve quell'identificativo
- **THEN** la modalità SHALL essere quella del telefono

#### Scenario: un identificativo qualunque
- **GIVEN** un identificativo non riconosciuto
- **THEN** SHALL valere la modalità che non emula

### Requirement: BROWSER-CONSOLE-01 — La console raggruppa le ripetizioni, e il filtro decide cosa si copia

Voci CONSECUTIVE identiche SHALL diventare UNA riga con il proprio moltiplicatore:
una scrittura dentro un ciclo di disegno riempiva la console di centinaia di copie
finché l'errore che si stava cercando usciva dal registro.

Lo stesso testo con LIVELLO diverso NON SHALL fondersi. Due identiche separate da
una TERZA SHALL restare due; separate solo da una riga FILTRATA VIA SHALL fondersi
— il raggruppamento avviene DOPO il filtro. Il gruppo SHALL portare istante,
identificativo e sorgente della PRIMA occorrenza.

I contatori per livello SHALL contare ciò che la RICERCA ha lasciato passare, e
NON SHALL restringersi quando si sceglie un livello.

La ricerca SHALL ignorare maiuscole e minuscole, SHALL guardare anche la
SORGENTE, e gli spazi agli ESTREMI NON SHALL far sparire tutto.

L'istante SHALL avere una larghezza FISSA anche quando manca: un segnaposto della
stessa misura, non una riga che si accorcia.

Il modulo NON SHALL modificare le voci che riceve.

La copia SHALL portare SOLO ciò che si vede, e niente da copiare SHALL essere una
stringa vuota, non una riga bianca.

#### Scenario: cinquecento copie della stessa riga
- **GIVEN** voci consecutive identiche
- **THEN** SHALL diventare una riga con il moltiplicatore

#### Scenario: la copia con un filtro attivo
- **GIVEN** un filtro che nasconde parte delle righe
- **THEN** SHALL essere copiato solo ciò che si vede

### Requirement: BROWSER-FIND-01 — Il contatore «n su m» non esce mai di scala, e cicla in entrambi i versi

La ricerca nella pagina non dice quante corrispondenze ci sono né su quale si è:
l'indice lo teniamo NOI, e SHALL poter sbagliare solo in modi visibili.

Da fermo il primo passo AVANTI SHALL essere la PRIMA corrispondenza, il primo
passo INDIETRO l'ULTIMA. Dopo l'ultima SHALL RICOMINCIARE, e prima della prima
SHALL andare all'ULTIMA. Con UNA sola corrispondenza SHALL restare su quella nei
due versi.

Con ZERO risultati nessun passo SHALL alzare l'indice sopra lo zero.

Un indice FUORI SCALA — il totale è cambiato sotto la barra — SHALL ripartire dal
bordo verso cui si sta andando, non restare fuori scala.

Numeri non finiti NON SHALL produrre un valore illeggibile a schermo. Un totale
che c'è senza che nessuno abbia ancora premuto SHALL leggersi come zero su quel
totale, e niente da trovare come zero su zero.

#### Scenario: il totale cambia sotto la barra
- **GIVEN** un indice oltre il nuovo totale
- **THEN** SHALL ripartire dal bordo verso cui si va

#### Scenario: dopo l'ultima
- **GIVEN** l'ultima corrispondenza e un passo avanti
- **THEN** SHALL tornare alla prima

### Requirement: BROWSER-FAVICON-01 — Il segnaposto di un sito è deterministico e leggibile

Il segnaposto dell'icona di un sito SHALL essere il MONOGRAMMA dell'ospite quando
un ospite c'è, e un simbolo generico quando non c'è: uno schema senza ospite, un
percorso locale, un indirizzo numerico.

L'ospite SHALL essere normalizzato — minuscole, senza il prefisso comune — e una
riga scritta a mano nella barra SHALL essere accettata.

La tinta SHALL essere DETERMINISTICA e derivata dall'ospite, e SHALL restare
entro una luminosità che garantisce la leggibilità su TUTTA la ruota dei colori.

#### Scenario: un indirizzo numerico
- **GIVEN** un ospite senza lettere
- **THEN** SHALL essere disegnato il simbolo generico

#### Scenario: lo stesso sito due volte
- **GIVEN** lo stesso ospite
- **THEN** la tinta SHALL essere la stessa

### Requirement: BROWSER-STATE-01 — Le schede di un task si chiudono in modo MORBIDO, e una chiusura remota arriva VIVA

Chiudere una scheda del navigatore di un task SHALL PARCHEGGIARLA — resta come
anteprima — non distruggerla, e il fuoco SHALL andare alla vicina VIVA allo stesso
posto. Chiudere una già parcheggiata SHALL essere un non-fare; riaprirla SHALL
essere un gesto proprio, distinto dall'attivazione. Una CANCELLAZIONE dura SHALL
esistere ed essere distinta.

Una riapertura decisa da un agente SHALL RISVEGLIARE la parcheggiata invece di
crearne una nuova.

Un titolo scelto dalla PERSONA NON SHALL essere sovrascritto da un titolo
automatico.

Una chiusura arrivata da un ALTRO dispositivo SHALL essere APPLICATA alla vista
viva, non solo scritta: applicarla solo in scrittura è il difetto per cui una
scheda chiusa altrove restava aperta qui.

Le chiavi per-task NON arrivano più nello snapshot iniziale, quindi alla
riconnessione i task IN CACHE SHALL essere RILETTI per applicare le chiusure perse
mentre si era via. Un task MAI aperto NON SHALL essere chiesto — lo copre la
lettura pigra all'apertura. Una scrittura ancora IN CODA SHALL VINCERE: niente
rilettura, l'edit locale resta. Un server vecchio che manda ancora la chiave nello
snapshot NON SHALL far ri-chiedere niente. Una chiave SPARITA dal server NON SHALL
svuotare la cache.

Dimenticare un task SHALL svuotare la cache, avvisare, e ANNULLARE la scrittura in
coda.

Un carico malformato NON SHALL toccare la cache, e un valore IDENTICO NON SHALL
produrre un risveglio.

#### Scenario: una chiusura arrivata da un altro dispositivo
- **GIVEN** una scheda chiusa altrove
- **THEN** SHALL sparire dalla vista viva

#### Scenario: una scrittura ancora in coda
- **GIVEN** una modifica locale non ancora consegnata
- **THEN** NON SHALL essere sovrascritta da una rilettura

### Requirement: BROWSER-STATE-02 — Chi ha aperto cosa, e da dove si riapre

Il legame fra una superficie di navigazione e ciò che l'ha aperta SHALL essere
tenuto nei DUE VERSI, e cambiarne uno SHALL togliere il reciproco vecchio: senza,
il comando che riporta all'origine resta stantio.

Un identificativo di terminale SHALL risolversi alla superficie che ha aperto; in
assenza di traccia SHALL ricadere su sé stesso.

Un navigatore fissato DENTRO un progetto SHALL poter riaprirsi in QUEL progetto
con il suo indirizzo, indipendentemente dal registro limitato delle chiusure
recenti: SHALL esistere un deposito DUREVOLE del suo punto d'origine.

Il deposito NON SHALL essere sporcato da una superficie MORTA: un indirizzo vuoto
o di pagina bianca NON SHALL sovrascrivere un'origine buona. Una scrittura di solo
indirizzo SHALL conservare il titolo precedente.

Il deposito durevole SHALL VINCERE sul registro delle chiusure; in sua assenza
SHALL essere usato il registro; un fissaggio nudo senza nessuna delle due fonti
SHALL essere dichiarato irrecuperabile. La corrispondenza SHALL essere per
identificativo ESATTO della superficie, non per collisione di contesto.

Le code di apertura differita SHALL essere ISOLATE per progetto, SHALL essere
svuotate UNA sola volta, e SHALL DEDUPLICARE — un doppio clic non accoda due
volte.

#### Scenario: un navigatore fissato in un progetto
- **GIVEN** il suo registro delle chiusure già sfrattato
- **THEN** SHALL riaprirsi comunque nel progetto giusto

#### Scenario: una superficie morta
- **GIVEN** una scrittura con un indirizzo vuoto
- **THEN** NON SHALL sovrascrivere l'origine buona

### Requirement: BROWSER-STATE-03 — La cronologia dei siti è FRECENZA, e la griglia racconta il presente

La griglia delle destinazioni SHALL essere ordinata combinando FRESCHEZZA e
FREQUENZA: un sito di ieri visitato poche volte SHALL stare davanti a uno di mesi
fa visitato molte, o la griglia racconta il passato invece del presente. A parità
di freschezza SHALL decidere il numero di visite. Un sito antico NON SHALL valere
zero: resta in coda, non sparisce.

L'ospite SHALL essere NORMALIZZATO, e ciò che non è una destinazione — pagine
interne, errori, file locali — NON SHALL entrare.

Ricaricare lo stesso indirizzo entro una finestra breve NON SHALL essere una
visita nuova; lo stesso indirizzo molto DOPO sì. Navigare DENTRO un sito SHALL
contare, e il riquadro SHALL puntare all'ULTIMA pagina.

I due tetti — pagine e siti — SHALL sfrattare il PEGGIORE, non l'ultimo arrivato.

I dati che arrivano DOPO — titolo, icona — SHALL attaccarsi alla pagina CORRENTE e
NON SHALL essere una visita; il titolo di una pagina che il sito ha GIÀ lasciato
NON SHALL essere scritto.

Dimenticare un sito SHALL portare via anche le sue pagine; svuotare la cronologia
delle pagine SHALL lasciare in piedi i siti.

Lo stato di chrome di una superficie SHALL essere pubblicato PER SUPERFICIE, e una
superficie che cambia NON SHALL toccare l'identità della vicina. Una scheda il cui
pannello non è mai stato montato SHALL leggere «niente», e non è un errore.

#### Scenario: un ricarico
- **GIVEN** lo stesso indirizzo entro la finestra
- **THEN** NON SHALL contare come visita nuova

#### Scenario: una superficie che cambia
- **GIVEN** l'aggiornamento di una sola superficie
- **THEN** l'oggetto della vicina NON SHALL essere ricreato

### Requirement: CLAIM-01 — Il battito di reclamo rivendica ciò che è vivo ADESSO

Il reclamo delle viste native SHALL dichiarare l'etichetta di QUESTA finestra e
gli identificativi delle pane VIVE al momento del battito, non la lista con cui è
stato armato: una pane aperta dopo l'armo resterebbe di nessuno.

Una finestra senza etichetta SHALL reclamare comunque verso la finestra
principale. Nessuna pane montata SHALL reclamare la lista VUOTA, non tacere: il
silenzio non è distinguibile da un battito perso.

Il battito SHALL partire SUBITO e poi ripetersi a intervallo fisso. Armarlo due
volte SHALL essere IDEMPOTENTE e NON SHALL raddoppiare i battiti.

Fuori dal guscio nativo NON SHALL essere invocato niente e NON SHALL essere armato
nessun battito.

Una chiamata nativa che rigetta NON SHALL propagare: il battito si perde, lo si
dichiara, e il giro successivo riprova.

#### Scenario: una pane aperta dopo l'armo
- **GIVEN** un battito armato e una pane montata dopo
- **THEN** il battito successivo SHALL rivendicare anche quella

#### Scenario: fuori dal guscio nativo
- **GIVEN** l'app in un browser normale
- **THEN** NON SHALL essere armato nessun battito

### Requirement: FORGET-02 — «Dimentica questo sito» cancella SOLO quel sito, ed ESATTAMENTE ciò che ha mostrato

Il piano di cancellazione SHALL comprendere il silo registrabile del sito e i
sottodomini che stanno sotto di lui, e NON SHALL comprendere un vicino di casa né
il resto dello store.

Ciò che viene cancellato SHALL essere ESATTAMENTE l'elenco che il dialogo ha
mostrato: i nomi che tornano al nativo sono i nomi elencati, MAI un secondo filtro
applicato dopo. Un dialogo che mostra una lista e ne cancella un'altra è una
promessa rotta che nessuno può vedere.

Le voci SHALL essere nominate per esteso e ordinate per GRAVITÀ, uniche. Un tipo
di dato sconosciuto SHALL finire fra i dati del sito, NON SHALL sparire in
silenzio. Senza sessione salvata NON SHALL comparire una riga che promette di
cancellarla.

La costruzione del piano SHALL LEGGERE lo store senza toccarlo.

Una pane vuota, uno store illeggibile, o un errore del server SHALL produrre un
piano VUOTO — quindi nessun tasto che promette — non una promessa a vuoto. Una
lista vuota NON SHALL chiamare il nativo.

Per lo store CONDIVISO NON SHALL comparire una riga per ciò che non è per-sito, e
il contesto SHALL finire nella URL correttamente codificato, mai concatenato a
mano. Un motore esterno SHALL essere dichiarato «non li teniamo noi», che è
diverso da «non c'è niente».

#### Scenario: un vicino di casa
- **GIVEN** un dominio che condivide un prefisso ma non il silo
- **THEN** NON SHALL entrare nel piano

#### Scenario: lo store non si legge
- **GIVEN** uno store illeggibile
- **THEN** il piano SHALL essere vuoto, e nessun tasto SHALL promettere una cancellazione

### Requirement: HISTORY-01 — La cronologia è UNA, per quante sorgenti abbia

Le righe della cronologia SHALL uscire dello STESSO tipo qualunque sia la
sorgente — tab chiuse e pagine visitate — e SHALL essere mescolate per TEMPO, dal
più recente. Se una delle due tornasse a viaggiare per conto suo, questi casi
diventano rossi prima che chi guarda la lista se ne accorga.

Una pagina senza titolo SHALL presentarsi con il proprio indirizzo, accorciato.
Una tab chiusa SHALL portare con sé il proprio indirizzo.

La ricerca SHALL richiedere TUTTE le parole, anche quando cadono in campi diversi.

Il tetto SHALL essere applicato DOPO l'ordinamento, mai prima: tagliare prima
sceglie a caso.

Senza sorgenti SHALL uscire un elenco vuoto, non un errore.

#### Scenario: due sorgenti
- **GIVEN** tab chiuse e pagine visitate con istanti intrecciati
- **THEN** SHALL uscire un solo elenco ordinato per tempo

#### Scenario: il tetto
- **GIVEN** più righe del tetto
- **THEN** SHALL essere tagliato dopo l'ordinamento

### Requirement: TINT-01 — La tinta di un'icona esce dai suoi pixel, e il contrasto si misura sul COMPOSITO

Il colore dominante di un'icona SHALL essere ricavato dai pixel, ignorando i
trasparenti e i grigi: i grigi non sono identità, e un'icona monocroma o vuota
SHALL produrre NESSUNA tinta, non una tinta sbagliata. Lo spicchio più PESANTE
SHALL vincere, non il primo incontrato, e il risultato SHALL essere
DETERMINISTICO.

La conversione da e verso la forma esadecimale SHALL annullarsi, SHALL tollerare
la forma corta e gli ingressi storti, e SHALL SATURARE invece di sbordare.

La luminanza SHALL usare la spezzata dello spazio colore standard, non una
potenza approssimata. Il contrasto SHALL essere simmetrico, con bianco e nero ai
due estremi.

**Il rapporto di contrasto SHALL essere calcolato sul colore che si VEDE**, cioè
sul composito della tinta sulla superficie, non sulla tinta pura: una tinta al
ventidue per cento non porta con sé la luminanza della tinta piena, e misurarla lì
promette una leggibilità che non c'è. L'opacità fuori scala SHALL essere
ristretta.

La scelta fra i due toni di testo SHALL restituire sempre il MIGLIORE dei due —
mai un valore predefinito — e SHALL RIPORTARE il rapporto quando nessuno dei due
basta, invece di nasconderlo.

La palette per spicchi SHALL rispecchiare DOVE il colore sta nell'icona, e uno
spicchio vuoto SHALL ereditare il vicino invece di spegnersi.

An icon drawn in black ink alone, or in white alone, on a transparent ground SHALL
be inverted on the theme that would swallow it (dark, light); any other icon SHALL
stay as it is.

#### Scenario: una tinta trasparente su una superficie
- **GIVEN** una tinta applicata a bassa opacità
- **THEN** il rapporto SHALL essere calcolato sul composito

#### Scenario: un'icona monocroma
- **GIVEN** un'icona di soli bianco e nero
- **THEN** NON SHALL essere prodotta nessuna tinta

### Requirement: OCCLUSION-01 — Una vista nativa si congela quando qualcosa la COPRE davvero

Una vista nativa SHALL essere considerata coperta quando un pannello sovrapposto
INTERSECA la sua area. Il contatto sul solo bordo, con area di sovrapposizione
nulla, NON SHALL contare; un pannello lontano NON SHALL contare; un'area nulla NON
SHALL essere mai coperta; e senza pannelli NON SHALL esserci copertura. Uno
qualunque fra più pannelli SHALL bastare.

Ogni superficie che può stare sopra — la card di un modale, un menu contestuale, i
contenitori dei menu — SHALL portare il marcatore di copertura. **Il velo di
sfondo NON SHALL essere la superficie**: conta la card, non il velo.

Un pannello che sta ENTRANDO SHALL contare anche se la sua opacità è ancora zero,
perché un fotogramma dopo copre già. Un elemento fermo a zero — un comando di riga
in attesa del passaggio del mouse — NON SHALL contare. Un elemento non disegnato o
nascosto NON SHALL contare, nemmeno mentre un'animazione gira.

Senza un rettangolo noto e con un pannello aperto la vista SHALL congelarsi lo
stesso: nel dubbio si congela. Senza rettangolo e senza pannelli NON SHALL
congelarsi niente.

Chi si iscrive SHALL ricevere SUBITO lo stato corrente. Una pane che si APRE, e
una che TORNA visibile, SHALL chiedersi subito se il proprio posto è già coperto.

#### Scenario: due rettangoli che si toccano sul bordo
- **GIVEN** un pannello adiacente alla vista, senza sovrapposizione
- **THEN** NON SHALL contare come copertura

#### Scenario: un modale che sta entrando
- **GIVEN** un pannello in animazione di ingresso, opacità ancora nulla
- **THEN** SHALL contare come copertura

### Requirement: NATIVEOPS-01 — Le operazioni del browser nativo o si mappano, o dicono perché no

Ogni operazione del browser SHALL avere una mappatura nativa dichiarata, e quelle
prive di mappatura SHALL restituire un suggerimento STRUTTURATO — che quella
operazione vive in modalità flusso — SENZA invocare niente. Un'operazione che
tace è indistinguibile da una che ha fallito.

La lettura del testo SHALL rispettare un tetto e, con un riferimento, SHALL
restringersi all'elemento osservato. L'osservazione SHALL serializzare nel formato
condiviso, e la forma incrementale SHALL confrontarsi con l'istantanea
precedente.

L'azione SHALL restituire la differenza successiva all'azione, e SHALL RIFIUTARE —
senza invocare — un'azione per riferimento priva di riferimento e un'azione
sconosciuta. Un risultato nativo fallito SHALL emergere come ERRORE, non come
successo silenzioso.

L'estrazione SHALL richiedere i campi. Lo scatto di schermo SHALL tornare nella
forma compatibile con il flusso.

Il salvataggio dello stato di accesso SHALL leggere il barattolo dei cookie della
pane e la memoria locale dell'origine corrente, e SHALL TOLLERARE un barattolo
malformato: nessun cookie, ma la memoria locale esce lo stesso. Il caricamento
SHALL applicare cookie e memoria per origine e SHALL tornare alla pagina di
partenza, con un ripiego cookie-per-cookie quando il blocco viene rifiutato. Senza
uno stato risolto dal server SHALL essere un errore STRUTTURATO.

Una chiamata nativa che solleva SHALL essere catturata e riportata come errore
strutturato.

#### Scenario: un'operazione senza mappatura nativa
- **GIVEN** un'operazione che il guscio non implementa
- **THEN** SHALL tornare un suggerimento strutturato, senza invocare niente

#### Scenario: un barattolo di cookie malformato
- **GIVEN** un dump illeggibile
- **THEN** i cookie SHALL mancare, e la memoria locale SHALL uscire lo stesso

#### Scenario: la valutazione di uno script rende lo stesso valore del motore headless
- **GIVEN** un'espressione che vale un oggetto, un booleano o un numero
- **THEN** il pane nativo SHALL rendere il valore stesso, nella stessa forma del motore headless e con lo stesso tetto di lunghezza, non una sua descrizione testuale

### Requirement: NATIVEOPS-02 — I due motori non-Apple portano lo STESSO insieme di operazioni

`NATIVEOPS-01` chiede che ogni operazione abbia una mappatura dichiarata, ma lo
chiede PER OPERAZIONE. Un'operazione che funziona su un motore e tace sull'altro
lo soddisfa alla lettera: il buco non è nell'operazione, è fra i motori, e nessuno
lo guardava. Questo requisito guarda lì.

Il pane nativo gira su tre motori. Due vivono in moduli gemelli — WebView2 in
`browser_win.rs`, WebKitGTK in `browser_linux.rs` — e la loro simmetria è un
FATTO SUL SORGENTE, leggibile da qualunque macchina, non un comportamento che
serva Windows o Linux per misurare. Il terzo, WKWebView, è in linea nel guscio e
resta fuori da questo requisito: il suo confine non si legge per moduli.

I due moduli SHALL esportare lo stesso insieme di operazioni. Ogni operazione
esportata da entrambi SHALL essere smistata dal guscio per ENTRAMBI i motori, e
ogni operazione esportata SHALL essere smistata da qualcuno: un'operazione che
nessuno chiama è un motore che ha smesso di ricevere quella capacità.

Un buco SHALL essere DICHIARATO, sul modulo che ne è privo, in una forma leggibile
a macchina che nomini l'operazione e ne dia il motivo. La differenza che conta è
fra «quel motore non può» e «nessuno se n'è accorto»: la prima è una decisione e
si scrive, la seconda è la perdita, e senza il marcatore le due sono lo stesso
silenzio.

#### Scenario: un'operazione aggiunta a un motore solo
- **GIVEN** una nuova operazione esportata da un modulo e non dal gemello
- **THEN** SHALL essere respinta, a meno che il gemello non la dichiari come buco

#### Scenario: un buco dichiarato
- **GIVEN** un'operazione che quel motore non può portare, col motivo scritto
- **THEN** SHALL essere accettata, e il motivo SHALL restare leggibile

### Requirement: NATIVEOPS-03 — Ogni operazione risponde per TUTTI E TRE i motori

`NATIVEOPS-02` tiene simmetrici i due moduli gemelli, e in quel modo non vede due
cose: WKWebView, che sta in linea nel guscio e non ha un confine di modulo, e
un'asimmetria che vive FUORI da quei moduli. Le due cecità sono la stessa forma
di operazione, e il guscio ne ha due: uno svuotamento di coda identico sui tre
motori, riempito da un aggancio che esiste solo su macOS. Altrove torna una lista
vuota, e chi chiama la legge come «non è successo niente». Una navigazione
fallita su Windows non è un errore, è un silenzio, e nessuna differenza fra i due
moduli gemelli se ne accorgerebbe mai.

Il REGISTRO delle operazioni è l'elenco che il guscio espone al client: ciò che il
client ha il permesso di chiamare. Ogni operazione del registro SHALL portare una
dichiarazione, leggibile a macchina, che nomini i motori che la portano; e per
OGNI motore che non la porta SHALL esserci un buco dichiarato col suo motivo.
L'unione dei due insiemi SHALL essere i tre motori: un'operazione può essere
indisponibile, non può essere non discussa. Un motore NON SHALL comparire insieme
fra i portati e fra i buchi, e una dichiarazione NON SHALL sopravvivere
all'operazione che descriveva.

Un motore che non ce la fa SHALL dirlo. Il caso che `NATIVEOPS-01` copre — nessuna
mappatura nativa — vale per l'operazione ovunque; questo è il caso «su QUESTA
piattaforma no», e la risposta SHALL nominare l'operazione, il motore e il motivo.
Una risposta indistinguibile dal successo — una lista vuota, un esito positivo che
non ha fatto niente — NON SHALL valere come risposta.

Questo requisito parla della DICHIARAZIONE, non del comportamento a runtime:
WebView2 si misura su Windows e WebKitGTK su Linux, e da un Mac un `SHALL` su quei
due sarebbe una promessa che nessuno verifica. La simmetria del sorgente invece si
legge da qualunque macchina, ed è tutto quello che questo requisito pretende.

#### Scenario: un'operazione registrata senza dichiarazione
- **GIVEN** un comando del browser che il guscio espone al client, senza la riga che nomina i motori
- **THEN** SHALL essere respinto

#### Scenario: un motore che non compare né fra i portati né fra i buchi
- **GIVEN** un'operazione che dichiara due motori su tre, e sul terzo tace
- **THEN** SHALL essere respinta

#### Scenario: un buco dichiarato col suo motivo
- **GIVEN** un motore che non può portare quell'operazione, e il motivo scritto accanto
- **THEN** SHALL essere accettato, e il motivo SHALL restare leggibile

### Requirement: NATIVEOPS-04 — Chi costruisce una webview non gira dentro la callback IPC

Un `#[tauri::command]` sincrono viene eseguito DENTRO la callback IPC della
webview che l'ha chiamato: su Windows è una callback COM di WebView2. Costruire
lì una webview è il blocco che tauri documenta sul proprio `WebviewBuilder::new`
(«on Windows, this function deadlocks when used in a synchronous command or
event handlers»): wry aspetta la creazione dell'ambiente e del controller con un
ciclo di messaggi ANNIDATO, che continua a pompare — la finestra resta viva, le
scorciatoie rispondono — mentre la callback di completamento non può essere
consegnata finché la chiamata COM esterna è sullo stack. L'attesa non finisce
mai, il comando non risponde, e il client resta sullo spinner: misurato sulla
2.2.281 installata dalla release, con la barra degli indirizzi che accettava
l'URL e la vista che non partiva.

Un comando che può raggiungere la costruzione di una webview NON SHALL essere
sincrono. SHALL uscire dalla callback IPC prima di costruire: un comando `async`
(o `#[tauri::command(async)]`, che è il pool bloccante) oppure un thread proprio.
Chi deve poi lavorare sul main thread SHALL arrivarci con `run_on_main_thread`,
dove un pump annidato è ordinario.

Il requisito parla della FORMA del comando, non del comportamento a runtime: il
motore che si blocca è WebView2, che da un Mac non si misura. La forma invece si
legge da qualunque macchina, e la forma è ciò che ha permesso il guasto.

#### Scenario: un comando sincrono che costruisce una webview
- **GIVEN** un `#[tauri::command]` senza `async` che raggiunge `WebviewBuilder::new`, `WebviewWindowBuilder::new` o `add_child`
- **THEN** SHALL essere respinto

#### Scenario: lo stesso comando, fuori dalla callback IPC
- **GIVEN** lo stesso comando dichiarato `async`, che passa al main thread con `run_on_main_thread` e aspetta l'esito
- **THEN** SHALL essere accettato

#### Scenario: un salto di thread rompe la catena
- **GIVEN** una funzione che costruisce la webview su un thread proprio (`std::thread::spawn`)
- **THEN** chi la chiama NON SHALL essere considerato in violazione

### Requirement: ZOOM-01 — Lo zoom vive su una SCALA, e sopravvive a una navigazione

I livelli di zoom SHALL formare una scala di percentuali INTERE, strettamente
crescente, con il valore predefinito SULLA scala.

Il movimento SHALL essere di UNO scatto per gesto, e SHALL dipendere solo dal
SEGNO dell'incremento: la tastiera e i bottoni SHALL muoversi allo stesso modo.
Agli estremi SHALL essere ristretto. Un valore FUORI scala — ereditato o
persistito — SHALL essere agganciato al più vicino PRIMA di muoversi, e il
risultato NON SHALL MAI uscire dalla scala, qualunque cosa arrivi in ingresso.

**Lo zoom SHALL sopravvivere a una navigazione.** Un documento appena caricato che
non dichiara zoom vale cento per cento; un documento che ha PERSO lo zoom è
DERIVATO, ed è tutto il difetto. Entrambe le grafie della proprietà SHALL essere
rilette; un valore illeggibile SHALL valere neutro, non un numero. Il rumore di
virgola del giro attraverso una stringa NON SHALL essere scambiato per deriva, e
il caso comune — cento per cento su un documento fresco — NON SHALL costare
niente.

Il codice applicato SHALL fare il giro attraverso il proprio lettore per OGNI
passo, e NON SHALL poter sollevare verso il chiamante.

#### Scenario: una pagina che ha perso lo zoom
- **GIVEN** una navigazione dopo la quale il documento non porta più lo zoom
- **THEN** SHALL essere riconosciuta come deriva

#### Scenario: un valore fuori scala
- **GIVEN** un valore persistito che non sta sulla scala
- **THEN** SHALL essere agganciato al più vicino prima di muoversi

### Requirement: KBDFIELD-01 — La tastiera si decide sul descrittore che arriva DAL FILO

Sul ramo remoto l'unica strada è il descrittore: il server legge il campo a fuoco
nella pagina vera e ne manda gli attributi. Le due strade — quella dallo specchio
e quella dal filo — SHALL arrivare alla STESSA tastiera.

Un campo senza tipo SHALL essere testo; ogni tipo noto SHALL portare la propria
tastiera; un tipo SCONOSCIUTO NON SHALL inventare niente e SHALL restare testo.
Un'area di testo e un elemento modificabile SHALL essere testo.

NESSUNA tastiera SHALL salire dove non ne serve: nessun campo, comandi e caselle,
i campi data che aprono un rullo, un elenco a discesa che apre la propria lista, e
un campo disabilitato o in sola lettura — dove il sistema non la apre comunque.

Una modalità di inserimento DICHIARATA SHALL vincere sul tipo, e una fuori
specifica SHALL essere IGNORATA, non inoltrata. Il suggerimento sul tasto di
invio dichiarato SHALL essere rispettato; dentro un modulo, senza dichiarazioni,
l'invio SHALL mandare; FUORI da un modulo NON SHALL essere promesso niente.

Le dichiarazioni del sito su maiuscole e correttore SHALL essere seguite, ma su
indirizzo di posta, indirizzo web e password il correttore SHALL restare zitto
comunque.

Ciò che arriva dal filo è GREZZO: maiuscole e spazi negli attributi NON SHALL
cambiare la risposta, e un descrittore vuoto di tutto SHALL restare la tastiera di
testo.

#### Scenario: una modalità di inserimento dichiarata
- **GIVEN** un campo che dichiara la propria modalità
- **THEN** SHALL vincere sul tipo

#### Scenario: un campo in sola lettura
- **GIVEN** un campo che non accetta scrittura
- **THEN** NON SHALL salire nessuna tastiera

### Requirement: CDPPORT-01 — Ogni server ha la SUA porta di controllo, o due si ammazzano

La porta di controllo del browser era una costante per OGNI server della
macchina. Con il server di produzione che la tiene, un server di prova che
accende il proprio browser moriva su «indirizzo già in uso», e il difetto usciva
come una spec rossa che non c'entrava niente.

La produzione SHALL mantenere la porta storica, e un server che non dichiara la
propria porta SHALL mantenerla anch'esso: la sonda del profilo esterno la cerca
lì.

OGNI porta di server di prova SHALL derivare la PROPRIA porta di controllo, e le
porte degli shard di una corsa locale NON SHALL collidere né fra loro né con la
produzione.

Una dichiarazione ESPLICITA SHALL vincere, per il caso che la regola non può
prevedere.

#### Scenario: quattro shard e la produzione
- **GIVEN** una corsa a quattro shard con la produzione accesa
- **THEN** le cinque porte di controllo SHALL essere tutte diverse

#### Scenario: un server senza porta dichiarata
- **GIVEN** nessuna porta di server
- **THEN** SHALL restare la porta storica

### Requirement: EXTDISC-01 — Le estensioni si scoprono per versione più alta, e una cartella illeggibile non solleva

Per ogni identificativo SHALL essere scelta la cartella con la VERSIONE PIÙ ALTA
che porta un manifesto.

Le cartelle che non sono identificativi SHALL essere ignorate, e così gli
identificativi che non hanno nessuna versione con manifesto.

Una cartella ASSENTE o ILLEGGIBILE SHALL dare un elenco VUOTO e NON SHALL
sollevare mai.

La scoperta SHALL deduplicare per identificativo attraverso i profili, con
precedenza dichiarata, e le cartelle candidate SHALL coprire i browser noti della
piattaforma.

#### Scenario: due versioni della stessa estensione
- **GIVEN** più cartelle di versione con manifesto
- **THEN** SHALL essere scelta la più alta

#### Scenario: una cartella illeggibile
- **GIVEN** un profilo non accessibile
- **THEN** SHALL uscire un elenco vuoto, senza sollevare

### Requirement: SIDECAR-01 — Un motore esterno si accende UNA volta, e si spegne dopo la grazia

La scoperta SHALL trovare i browser installati della piattaforma, il PRIMO
percorso esistente per ciascun candidato, e SHALL restituire VUOTO quando non c'è
niente installato. La scelta SHALL onorare una preferenza dichiarata, altrimenti
il primo.

L'acquisizione SHALL accendere UNA volta sola ed essere CONDIVISA — le chiamate
concorrenti SHALL collassare in un volo solo — e il rilascio SHALL spegnere dopo
una finestra di GRAZIA. Una nuova acquisizione DENTRO la grazia SHALL annullare
lo spegnimento.

Un'acquisizione senza nessun browser installato SHALL essere RIFIUTATA e NON
SHALL lasciare un riferimento fantasma: un riferimento a un motore che non esiste
tiene in vita un conteggio che nessuno azzererà mai.

Lo smaltimento SHALL spegnere SUBITO, qualunque sia il conteggio.

Il carico delle estensioni SHALL essere valutato all'ACCENSIONE e non alla
costruzione — o si carica l'elenco di ieri — e la forma statica SHALL continuare
a funzionare.

#### Scenario: due acquisizioni concorrenti
- **GIVEN** due richieste simultanee
- **THEN** SHALL essere acceso un solo motore

#### Scenario: nessun browser installato
- **GIVEN** una macchina senza browser
- **THEN** SHALL essere rifiutata, senza lasciare riferimenti

### Requirement: DOMCO-01 — La navigazione condivisa parte da un'ISTANTANEA, e si riarma dopo una navigazione

L'accensione della modalità DOM SHALL restituire un avvio che porta
un'ISTANTANEA COMPLETA con il testo VERO della pagina, e le mutazioni successive
SHALL essere trasmesse come incrementi. Spegnendo l'emissione SHALL fermarsi.

Una SECONDA accensione mentre il registratore è vivo SHALL comunque produrre
l'istantanea: è chi arriva tardi, o si riconnette, e senza istantanea vedrebbe
una pagina fatta di soli incrementi.

Una corsa fra la creazione del contesto e l'accensione SHALL condividere UN solo
contesto.

Un'accensione che corre contro una PRIMA navigazione LENTA SHALL comunque
produrre l'istantanea, senza ricadere sul video.

Dopo una navigazione SHALL RIARMARSI: una nuova istantanea completa SHALL essere
trasmessa.

L'istantanea SHALL essere prodotta anche quando la politica di sicurezza della
pagina vieta gli script in linea.

OGNI battuta digitata SHALL essere trasmessa: un campionamento che ne perde
qualcuna trasforma la copia in una pagina diversa.

#### Scenario: chi si connette dopo
- **GIVEN** un registratore già vivo
- **THEN** SHALL ricevere comunque un'istantanea completa

#### Scenario: una politica che vieta gli script in linea
- **GIVEN** una pagina con quella politica
- **THEN** l'istantanea SHALL essere prodotta lo stesso

### Requirement: ENGREG-01 — Il conteggio dei motori non va MAI sotto zero

Un contesto sconosciuto SHALL valere il motore NATIVO.

Passare al motore esterno SHALL acquisire ESATTAMENTE un riferimento e restituire
il punto di connessione. Impostare lo STESSO motore due volte SHALL essere
IDEMPOTENTE, senza movimento di riferimenti.

Tornare al nativo SHALL rilasciare l'UNICO riferimento che quella pane teneva, e
un passaggio nativo→nativo RIDONDANTE NON SHALL rilasciare: è così che un
conteggio va sotto zero e un motore resta acceso per sempre.

Il rilascio SHALL far cadere una pane esterna. Due pane sul motore esterno SHALL
tenere DUE riferimenti indipendenti.

Un'accensione a freddo FALLITA SHALL lasciare la pane NATIVA e NON SHALL tenere
nessun riferimento.

#### Scenario: due passaggi nativo→nativo
- **GIVEN** una pane già nativa
- **THEN** NON SHALL essere rilasciato niente

#### Scenario: un'accensione a freddo fallita
- **GIVEN** nessun motore esterno disponibile
- **THEN** la pane SHALL restare nativa senza riferimenti

### Requirement: ENGSW-01 — Il suggerimento si scrive PRIMA di distruggere

Il passaggio dal nativo all'esterno SHALL acquisire il motore, scrivere il
suggerimento con il punto di connessione, distruggere e annunciare il numero di
estensioni. Il passaggio inverso SHALL scrivere il suggerimento predefinito,
senza punto di connessione e senza numero di estensioni.

**Il suggerimento SHALL essere scritto PRIMA della distruzione**, o la
ricostruzione lo legge quando non c'è ancora e rinasce sul motore sbagliato.

Il registro SHALL essere creduto: un fallimento del registro — nessun motore
esterno installato — SHALL essere PROPAGATO senza scrivere il suggerimento e
senza distruggere niente. Distruggere una pane per un motore che non arriverà
mai la lascia morta.

#### Scenario: nessun motore esterno installato
- **GIVEN** un fallimento del registro
- **THEN** NON SHALL essere distrutta nessuna pane

#### Scenario: l'ordine delle due operazioni
- **GIVEN** un passaggio di motore
- **THEN** il suggerimento SHALL essere già scritto quando la distruzione avviene

### Requirement: FOCFIELD-01 — Chi ha il fuoco lo dice la PAGINA, e senza contesto non si inventa

Sul ramo video la pane vede PIXEL e non ha nessuno specchio da interrogare:
l'unica risposta possibile alla domanda «che campo ho toccato» la dà la pagina
vera. Se questa risposta mente, il telefono apre la tastiera sbagliata e NESSUNA
prova lato client se ne accorge.

SHALL essere riportato il campo che il gesto ha messo a fuoco, e SHALL essere
TACIUTO ciò su cui non si scrive.

Senza contesto NON SHALL essere inventato niente, e NON SHALL nascere un browser
per rispondere: una domanda diagnostica non accende un motore.

#### Scenario: un click su un elemento non scrivibile
- **GIVEN** il fuoco su qualcosa che non accetta testo
- **THEN** NON SHALL essere riportato un campo

#### Scenario: nessun contesto
- **GIVEN** nessuna pane viva
- **THEN** NON SHALL nascere nessun browser

### Requirement: LOGINST-01 — Lo stato di accesso vive in DUE store, e il nome non può uscire dal recinto

Il nome dello stato SHALL essere ripulito dalla traversata e dai caratteri non
sicuri: raggiunge un percorso su disco, quindi non può essere testo libero.

Quando lo store esterno è attivo SHALL essere scritto in ENTRAMBI, e la lettura
SHALL prendere da quello esterno quando la riga lo dichiara. Il giro completo
SHALL funzionare per uno stato salvato qui.

Una memoria locale MANCANTE SHALL essere SEGNALATA, non taciuta: uno stato di
accesso senza di essa somiglia a uno completo e non lo è.

Il ripristino SHALL finire anche quando una pagina del sito tiene aperto il suo
database, nella pane o in un'altra finestra, e la pane SHALL tornare sul sito già
autenticata.

Un nome sconosciuto SHALL valere NIENTE.

La memoria locale salvata da una pane nativa SHALL appartenere solo all'origine
che la vista nativa riporta. Senza quel dato lo stato SHALL partire coi soli cookie.

La regola di pulizia dello store esterno SHALL rispecchiare quella del programma
compagno, e un nome che contiene punti SHALL fare il giro completo conservandoli
qui e togliendoli là.

#### Scenario: un nome con una traversata dentro
- **GIVEN** un nome che tenta di uscire dalla cartella
- **THEN** SHALL essere ripulito

#### Scenario: memoria locale assente
- **GIVEN** uno stato salvato senza memoria locale
- **THEN** SHALL essere segnalato

#### Scenario: lo stato salvato da una pane nativa
- **GIVEN** una pane nativa la cui vista riporta `https://pane.example`
- **WHEN** si salva lo stato di accesso
- **THEN** la memoria locale salvata SHALL essere solo quella di `https://pane.example`

### Requirement: NATDEL-01 — Il giro completo di un'operazione delegata torna SEMPRE, anche quando fallisce

Un'operazione di browser chiesta da un agente SHALL fare il giro completo fino
alla pane nativa e tornare come risultato atteso.

Un'operazione NON SUPPORTATA SHALL tornare un suggerimento STRUTTURATO, senza
invocare niente sul nativo. Un comando nativo che CADE SHALL tornare come errore
strutturato e NON SHALL MAI restare appeso: un'operazione appesa tiene un turno
per sempre.

La consegna per contesto SHALL delegare un contesto REGISTRATO, e NON SHALL
delegare un contesto non registrato — la guardia è un non-fare per i gusci che
non usano questa strada.

L'elenco dei delegati SHALL enumerare i contesti registrati, farli cadere alla
cancellazione, e riflettere una RI-registrazione da un nuovo proprietario come
UNA voce sola.

#### Scenario: un comando nativo che cade
- **GIVEN** un errore sul lato nativo
- **THEN** SHALL tornare un errore strutturato, senza restare appeso

#### Scenario: un contesto non registrato
- **GIVEN** una consegna verso un contesto ignoto
- **THEN** NON SHALL essere delegato niente

### Requirement: NATDEL-03 — La proprietà di un contesto si difende, ma la RICONNESSIONE deve passare

La delega SHALL inoltrare l'operazione e risolversi sul risultato
CORRISPONDENTE. Un risultato di errore SHALL emergere strutturato. Una delega su
un contesto NON registrato SHALL risolversi con un errore e NON SHALL MAI restare
appesa. La scadenza SHALL risolversi con un errore strutturato.

La cancellazione SHALL far fallire le operazioni IN VOLO di quel contesto.

Una cancellazione con un proprietario STANTÌO SHALL essere un non-fare — un
socket più nuovo si è già registrato — mentre una cancellazione senza
proprietario SHALL restare incondizionata, per chi chiama alla vecchia maniera.

Un risultato stantìo o sconosciuto SHALL essere IGNORATO, senza sollevare.

Un SECONDO socket su un contesto servito da un esecutore VIVO SHALL essere
RIFIUTATO. Ma la RICONNESSIONE SHALL continuare a funzionare: quando il socket
vecchio è chiuso, il nuovo SHALL subentrare. Lo STESSO socket SHALL potersi
ri-registrare anche da vivo. Un contesto LIBERO SHALL registrarsi sempre, e dopo
la cancellazione SHALL tornare libero per chiunque. Senza una prova di vitalità
SHALL essere consentito — è il comportamento storico — ma il valore restituito
SHALL DIRLO.

Registrazioni su contesti DIVERSI NON SHALL disturbarsi.

#### Scenario: una riconnessione
- **GIVEN** un socket chiuso e uno nuovo sullo stesso contesto
- **THEN** il nuovo SHALL subentrare

#### Scenario: nessuna prova di vitalità
- **GIVEN** impossibile stabilire se il proprietario è vivo
- **THEN** SHALL essere consentito, dichiarandolo

### Requirement: NATDEL-04 — Il socket dell'esecutore accetta solo i suoi tipi

Un socket registrato come esecutore nativo di un contesto SHALL vedere accettati
solo i tipi del delegato: la registrazione, i risultati delle operazioni,
`take_control` e i frame dell'host del mirror. Ogni altro tipo SHALL essere
scartato con una riga di log, senza sollevare.

Un risultato di operazione SHALL valere solo se arriva dal socket registrato per
il contesto di quell'operazione. Gli id delle operazioni SHALL essere casuali.

La coda di eventi che l'host consegna SHALL essere riletta e ricostruita evento
per evento prima di partire, e NON SHALL MAI essere inoltrata come testo.

#### Scenario: un tipo da viewer sul socket dell'esecutore
- **GIVEN** un socket registrato come esecutore nativo
- **WHEN** manda `nav`, `input` o `set_engine`
- **THEN** il server SHALL scartarli senza eseguirli

#### Scenario: un risultato da un altro socket
- **GIVEN** un'operazione aperta sul contesto A
- **WHEN** un socket diverso da quello registrato per A ne manda il risultato
- **THEN** l'operazione SHALL restare aperta

### Requirement: NATSTATE-01 — Il segreto resta sul SERVER: al nativo va solo la gamba che serve

Le operazioni di stato di accesso SHALL essere esattamente quelle dichiarate, e
nient'altro.

Il salvataggio SHALL delegare la gamba di ESPORTAZIONE e persistere in ENTRAMBI
gli store; senza memoria locale SHALL portare l'avviso che dice di salvare mentre
si è sul sito; e un nome non valido SHALL essere rifiutato SOLLEVANDO, che è il
contratto con chi consegna.

Il caricamento SHALL risolvere il nome SUL SERVER e delegare SOLO la gamba di
applicazione. Un nome mancante SHALL essere un errore strutturato, senza delegare
niente.

L'importazione da un browser esterno in prova SHALL elencare gli host SUL SERVER
senza delegare e senza decifrare; l'importazione vera SHALL DECIFRARE SUL SERVER
e delegare SOLO la gamba di iniezione. Il browser scelto SHALL essere inoltrato a
entrambe le gambe, e senza scelta SHALL restare il predefinito. Un'importazione
senza domini, e non in prova, SHALL sollevare.

Un errore delegato SHALL passare in modo MORBIDO: l'agente vede il guasto della
pane, non un turno interrotto.

#### Scenario: l'importazione in prova
- **GIVEN** una richiesta di sola elencazione
- **THEN** NON SHALL essere decifrato niente e NON SHALL essere delegato niente

#### Scenario: il caricamento di un nome che non esiste
- **GIVEN** un nome sconosciuto
- **THEN** SHALL essere un errore strutturato, senza delega

### Requirement: NETLOG-01 — Il registro di rete non nasconde una chiamata FALLITA sotto trecento immagini

Il difetto che questo registro può avere non è «non registra»: è restituire la
cosa SBAGLIATA a chi sta indagando. Due modi di sbagliare, e sono quelli
presidiati.

Oltre il tetto SHALL essere buttato via il PIÙ VECCHIO, mai il nuovo.

La chiusura di una richiesta SHALL portare stato e durata; con lo stesso
indirizzo due volte SHALL chiudere quella ANCORA APERTA; una richiesta FALLITA
SHALL portare il MOTIVO e non solo l'esito; e un esito per un indirizzo che non
c'è NON SHALL inventare una riga.

Il filtro SHALL tenere per difetto SOLO ciò che porta dati — è così che una
chiamata fallita non finisce sepolta sotto le immagini — e i tipi SHALL potersi
chiedere esplicitamente. Il filtro dei soli FALLIMENTI SHALL prendere sia gli
errori di risposta sia le richieste MAI risposte: una richiesta senza risposta è
il fallimento peggiore, perché non ha un codice.

Il limite SHALL tenere le PIÙ RECENTI. Nessuna corrispondenza SHALL dare un
elenco VUOTO, mai tutto.

Il riassunto SHALL dire quante ne sono state registrate IN TUTTO: una risposta
corta resta onesta solo se dichiara quante ne ha lasciate fuori.

#### Scenario: una richiesta mai risposta
- **GIVEN** una richiesta senza esito
- **THEN** SHALL comparire fra i soli fallimenti

#### Scenario: oltre il tetto
- **GIVEN** più richieste del tetto
- **THEN** SHALL essere buttata la più vecchia

### Requirement: NETLOG-02 — Una risposta corta dice quante ne ha lasciate fuori

Chi chiede il registro di rete SHALL ricevere per difetto niente immagini, e il
conto TOTALE SHALL restare VISIBILE: senza, una risposta corta si legge come
«non è successo niente».

Il filtro dei soli fallimenti SHALL tenere sia gli errori di risposta sia le
richieste mai risposte.

Un servizio che ESPLODE SHALL diventare un errore LEGGIBILE, non una risposta
vuota che somiglia a un elenco.

Nessuna richiesta registrata SHALL dare elenco vuoto e zero, non un errore: «non
ho visto niente» è una risposta valida.

#### Scenario: nessuna richiesta registrata
- **GIVEN** un registro vuoto
- **THEN** SHALL uscire elenco vuoto e zero, non un errore

#### Scenario: il servizio esplode
- **GIVEN** un guasto interno
- **THEN** SHALL uscire un errore leggibile

### Requirement: ENGSVC-01 — Il motore esterno si connette, e la sua sessione NON è nostra

Un contesto sul motore esterno SHALL CONNETTERSI al programma compagno invece di
accendere il proprio browser, SHALL riusare il contesto condiviso e SHALL
catturare l'identificativo del bersaglio.

Il motore esterno SHALL RICHIEDERE il punto di connessione: senza, non c'è niente
a cui connettersi.

La distruzione SHALL chiudere la pagina e disconnettersi, ma NON SHALL MAI
chiudere il contesto CONDIVISO: è di un altro processo.

Il suggerimento di motore SHALL guidare una ricostruzione SENZA opzioni verso il
motore esterno — è il percorso del passaggio.

Lo svuotamento dello stato di memorizzazione SHALL essere un non-fare quando non
c'è niente da svuotare, e NON SHALL toccare il motore esterno: quel profilo
persistente è del programma compagno.

#### Scenario: distruggere una pane sul motore esterno
- **GIVEN** un contesto condiviso con altre pane
- **THEN** il contesto condiviso NON SHALL essere chiuso

#### Scenario: motore esterno senza punto di connessione
- **GIVEN** nessun endpoint dichiarato
- **THEN** SHALL essere rifiutato

### Requirement: SITEDATA-01 — Un sottodominio è un silo SUO, e si cancella per NOME

Il punto iniziale di un dominio NON SHALL produrre due barattoli distinti. Di
un'origine SHALL contare l'host. Cookie e origine dello STESSO host SHALL essere
UNA riga con due tipi.

Il deposito indicizzato SHALL comparire come tipo PROPRIO, con i nomi in ordine.

Un'origine visitata ma VUOTA NON SHALL essere un sito da dimenticare: non c'è
niente da promettere.

Uno stato ASSENTE o ILLEGGIBILE SHALL dare nessun record e NESSUN errore.

**Un sottodominio SHALL essere un silo SUO**: dimenticare il padre NON SHALL
toccarlo.

La cancellazione SHALL avvenire per NOME — i nomi MOSTRATI, e SOLO quelli — e un
nome che nel barattolo non c'è NON SHALL far fallire il resto. Le origini di un
silo SHALL tornare con TUTTI i loro schemi.

#### Scenario: un sottodominio
- **GIVEN** la cancellazione del dominio padre
- **THEN** il silo del sottodominio NON SHALL essere toccato

#### Scenario: un'origine visitata ma vuota
- **GIVEN** nessun dato memorizzato per quell'origine
- **THEN** NON SHALL comparire fra i siti da dimenticare

### Requirement: SITEDATA-02 — «Dimenticato» si verifica su un browser VERO, non sulle regole

Le regole — come si nomina un silo, cosa resta dopo un filtro — restano una
PROMESSA finché nessuno verifica che quel filtro slogghi davvero: potrebbe non
arrivare al contesto acceso, e la chiamata di cancellazione potrebbe volere
un'altra forma.

Dopo la cancellazione il contesto VIVO NON SHALL più riconoscere chi era entrato,
e il DISCO nemmeno: sono due verifiche diverse e servono entrambe, perché un
contesto ancora caldo può far sembrare cancellato ciò che è solo nascosto.

Il VICINO DI CASA SHALL essere rimasto dov'era.

#### Scenario: dopo la cancellazione, sul contesto vivo
- **GIVEN** una sessione attiva su quel sito
- **THEN** il sito NON SHALL più riconoscere l'accesso

#### Scenario: un dominio vicino
- **GIVEN** un sito con un nome simile
- **THEN** SHALL restare intatto

### Requirement: KEEPLIST-01 — Uno store si protegge da chi lo NOMINA, e una riga corrotta protegge comunque

Una pane browser presente nel riquadro SHALL proteggere il proprio store, e così
la tab consegnata da un task — insieme al suo gemello di sessione.

Un contesto che è un PERCORSO SHALL tornare con le barre VERE, non con quelle
codificate: un percorso codificato non corrisponde a niente, e lo store che
doveva proteggere viene cancellato.

Le righe SHALL SOMMARSI, e i duplicati SHALL collassare.

**Una riga CORROTTA SHALL proteggere comunque ciò che NOMINA**: buttare via
l'intera riga perché una parte non si legge cancella dati che qualcuno stava
usando.

Nessuna riga SHALL significare nessun permesso, e NESSUN errore.

Le espressioni di ricerca NON SHALL tenere stato fra due chiamate: uno stato
residuo fa saltare la seconda corrispondenza, e la protezione salta a giro
alterno.

#### Scenario: una riga corrotta
- **GIVEN** una riga parzialmente illeggibile
- **THEN** SHALL proteggere comunque ciò che nomina

#### Scenario: due chiamate consecutive
- **GIVEN** la stessa espressione usata due volte
- **THEN** SHALL dare lo stesso risultato

### Requirement: CHROMECK-01 — L'identificativo del browser è un REGISTRO CHIUSO, non testo libero

L'identificativo del browser raggiunge SIA un percorso su disco SIA gli argomenti
di un comando che legge il portachiavi: NON SHALL MAI essere testo libero
controllato da chi chiama.

Il registro SHALL essere CHIUSO: solo gli identificativi noti SHALL passare la
guardia. Le proprietà EREDITATE NON SHALL passare — è la via per cui una stringa
qualunque diventa una chiave.

Ogni voce SHALL portare una radice di profilo DISTINTA e un servizio di
portachiavi DISTINTO.

Un browser sconosciuto SHALL degradare al predefinito, invece di far trapelare il
percorso tentato.

#### Scenario: una proprietà ereditata come identificativo
- **GIVEN** un nome che esiste solo sulla catena dei prototipi
- **THEN** NON SHALL passare la guardia

#### Scenario: un identificativo sconosciuto
- **GIVEN** un browser non nel registro
- **THEN** SHALL degradare al predefinito senza rivelare il percorso tentato

### Requirement: VISION-01 — Un ciclo di decodifica non allaga il contesto dell'agente

Un testo breve e normale SHALL passare INVARIATO.

Una parola ripetuta all'infinito, una FRASE ripetuta, e le RIGHE ripetute SHALL
essere collassate: sono le tre forme del ciclo degenere, e ognuna riempie il
contesto di un agente con la stessa informazione.

Un testo molto lungo ma NON ripetitivo SHALL essere comunque limitato da un tetto
duro.

Un ingresso vuoto o di soli spazi SHALL essere gestito senza sollevare.

#### Scenario: una frase ripetuta
- **GIVEN** un testo che ripete lo stesso gruppo di parole
- **THEN** SHALL essere collassato

#### Scenario: un testo lungo non ripetitivo
- **GIVEN** un testo che non si ripete ma supera il tetto
- **THEN** SHALL essere tagliato

### Requirement: WEBRTC-01 — Si adotta un compagno della NOSTRA build, e l'orfano si miete

Il broker adotta un programma compagno già in ascolto sul socket: è così che
sopravvive a un ricaricamento del server. Ma se quel compagno è di una BUILD
VECCHIA è un ORFANO, e l'adozione è il motivo per cui la mietitura non scattava
mai — gira solo dopo un fallimento di connessione, e un orfano il socket lo tiene
e risponde. Osservato: un compagno difettoso al 42% di CPU sopravvissuto a sei
giorni di riavvii.

Un compagno di una build ESTRANEA SHALL essere MIETUTO all'avvio, prima di
qualunque tentativo di adozione.

Un compagno della NOSTRA build SHALL essere lasciato in vita.

#### Scenario: un compagno di una build vecchia
- **GIVEN** un processo in ascolto sul socket, di build diversa
- **THEN** SHALL essere mietuto

#### Scenario: un compagno della build corrente
- **GIVEN** un processo in ascolto della stessa build
- **THEN** SHALL essere adottato

### Requirement: WEBRTC-02 — The video transport leaves a trace of its steps

The server SHALL log one line for every WebRTC offer it receives, with the context
and whether the bridge is available. The viewer SHALL log one line at the offer,
one when the connection is up and one when its retries end in the fallback to the
JPEG stream.

#### Scenario: an offer reaches the server
- **WHEN** a viewer in video mode sends an offer
- **THEN** the server log SHALL have a `webrtc offer` line with the context and the bridge state

#### Scenario: the viewer gives up
- **GIVEN** the WebRTC retries exhausted
- **THEN** the viewer console SHALL have the `webrtc fallback` line

### Requirement: BROWSER-DOM-RECORDER-01 — Recorder and Replayer use the same rrweb build

The Chromium pages and the route that serves the recorder to native panes SHALL
use one vendored bundle, read once by the server. The bundle SHALL be byte for
byte the build of the rrweb version installed for the client's Replayer, and
that version SHALL be the one the client lockfile pins.

#### Scenario: aligned build
- **GIVEN** the rrweb dependency pinned in the client manifest
- **THEN** the shared bundle SHALL equal the installed build byte for byte

#### Scenario: a different client version
- **GIVEN** a client manifest whose rrweb version differs from the lockfile
- **THEN** the recorder test SHALL fail

### Requirement: ENGSW-02 — L'interruttore del motore si vede solo se il motore c'è

L'interruttore fra il motore nativo e quello esterno SHALL essere NASCOSTO quando
il server dichiara la capacità SPENTA: un interruttore che non può funzionare è
peggio di un interruttore assente.

Quando la capacità è accesa SHALL mostrare lo stato NATIVO, e il gesto SHALL
passare al motore esterno — con il distintivo e il rimontaggio del canale — e
tornare indietro.

#### Scenario: capacità dichiarata spenta
- **GIVEN** il server senza motore esterno
- **THEN** l'interruttore NON SHALL comparire

#### Scenario: andata e ritorno
- **GIVEN** la capacità accesa
- **THEN** il passaggio SHALL funzionare in entrambi i versi

### Requirement: FORGET-03 — Dalla pane si ARRIVA a «dimentica questo sito», non solo dal server

Il patto del comando è che si ELENCA prima e si cancella dopo esattamente quello
che è stato elencato. Le prove sulle due rotte lo verificano a metà: dicono che
il server sa farlo, non che dalla PANE ci si arrivi.

Dalla pane condivisa SHALL essere possibile elencare il silo, premere, e dopo il
sito NON SHALL più riconoscere chi era entrato.

#### Scenario: il giro completo dalla pane
- **GIVEN** una sessione attiva su un sito
- **THEN** dal comando nella pane il sito NON SHALL più riconoscerla

### Requirement: BROWSER-CHROME-HYDRATE-01 — «Non lo so ancora» NON è «non è reale»

La barra dell'indirizzo di una pane browser compare quando la si chiede, oppure
quando non c'è NESSUN posto dove andare. La seconda metà guardava due valori —
l'indirizzo VIVO del browser e quello che il negozio delle pane già conosce — e
concludeva «nessuno dei due è reale, quindi mostrala».

Ma il negozio si legge in modo SINCRONO, e prima che l'idratazione dal server
arrivi non sa niente: risponde «non ho un indirizzo», che è indistinguibile da
«questa pane è vuota». Sulla pane RIPRISTINATA la barra tornava e restava.

Misurato il 25/08/2026 su una corsa a quattro shard: il campo dell'indirizzo ha
risolto a UN elemento per TRENTAQUATTRO letture consecutive su trenta secondi di
scadenza. Non arrivava tardi: non arrivava. Sotto carico l'idratazione atterra
DOPO il montaggio, e quell'ordine invertito è tutto il difetto — motivo per cui
il caso era verde da solo e rosso circa una volta su tre in parallelo.

La decisione SHALL essere SOSPESA finché il negozio non ha parlato: la barra NON
SHALL comparire sulla base di un valore che non è ancora stato chiesto. Una pane
GENUINAMENTE vuota SHALL continuare ad avere la sua barra — è l'unica via
d'uscita — perché il segnale di idratazione arriva comunque dentro un avvio, e da
lì in poi «nessuno dei due è reale» vuol dire quello che dice.

La richiesta esplicita della barra SHALL continuare a mostrarla sempre, che il
negozio abbia parlato o no.

Il rosso SHALL essere DETERMINISTICO — l'idratazione si RITARDA invece di
aspettare che il carico lo produca — e il ritardo SHALL essere dimostrato SUL
PERCORSO CRITICO, contando le richieste intercettate: senza quel conteggio la
prova sarebbe verde anche su una pagina che l'idratazione non l'ha mai chiesta.

#### Scenario: idratazione in ritardo su una pane ripristinata
- **GIVEN** il negozio delle pane che risponde dopo il montaggio
- **THEN** la barra NON SHALL comparire

#### Scenario: una pane genuinamente vuota
- **GIVEN** il negozio che ha parlato e nessun indirizzo reale
- **THEN** la barra SHALL comparire

### Requirement: BROWSER-CHROME-HYDRATE-01b — La pane browser di una finestra di progetto conosce il suo indirizzo

Una pane browser aperta DENTRO una finestra di progetto non sta nel negozio delle
pane: vive nel layout del progetto, e il suo indirizzo persistito arriva al
pannello come `initialUrl`. L'indirizzo «noto» che decide la barra SHALL leggere
anche quello: letto dal solo negozio era sempre assente, e la barra tornava sotto
la tab su una pagina che la tab già nominava (misurato il 03/09/2026: campo
visibile e vuoto, tab con l'indirizzo). Il negozio SHALL prevalere quando sa:
una navigazione supera il seme.

#### Scenario: pane browser ripristinata in una finestra di progetto
- **GIVEN** un progetto con una pane browser persistita su un indirizzo reale
- **WHEN** la finestra del progetto va a schermo e il negozio ha parlato
- **THEN** la tab porta l'indirizzo e il campo dell'indirizzo NON SHALL comparire

### Requirement: BROWSER-CHROME-INLINE-01 — L'indirizzo si modifica NELLA tab, e la riga sotto non compare da sola

La riga di navigazione sotto la tab (indietro, avanti, ricarica, campo
indirizzo) NON SHALL comparire da sola: né su una pane vuota (ha la sua pagina
iniziale e una tab modificabile), né su una pagina fallita (ha il suo «Riprova»),
né quando parte un download (la voce sta nel menu della tab, col conteggio).
SHALL comparire solo su richiesta esplicita: la console o l'elenco dei download,
che vi si agganciano.

Il clic sulla tab browser attiva e ⌘L SHALL rendere modificabile l'indirizzo
dov'è scritto, sulla tab (`TABSHEET-01`): Invio va all'indirizzo, Esc o l'uscita
restituiscono il testo di prima. Segnalato il
03/09/2026: «la riga sotto compare quando faccio focus, ma non dovrebbe proprio
esserci» — il clic che porta il fuoco sulla pane apriva l'editor nella riga.

#### Scenario: clic sulla tab attiva
- **GIVEN** una pane browser su una pagina caricata, la sua tab attiva
- **WHEN** si clicca l'etichetta della tab
- **THEN** l'indirizzo diventa un campo sulla tab, e nessuna riga compare sotto

#### Scenario: Invio nell'editor della tab
- **GIVEN** l'editor aperto nella tab
- **WHEN** si scrive un indirizzo e si preme Invio
- **THEN** la pane va a quell'indirizzo e la tab lo scrive, senza riga sotto

### Requirement: BROWSER-TAB-LABEL-01: A browser tab SHALL write the page title, and its address SHALL be edited on the tab

A browser tab SHALL be labelled with the name of the page, the way every other
browser labels one: a name somebody DECIDED first (a manual rename, or the name
an agent gave the tab it opened for a task), then the live page title, then the
address as a FALLBACK for a page that declares no title, then "New tab" for a
pane that has neither. The label SHALL NOT depend on whether the tab is the
active one: until 06/09/2026 the active tab wrote the address instead, so the
one tab being worked in was the only one that did not name its page, and the
label changed under the user every time focus moved.

The address SHALL stay reachable from the tab: in the hover card (name on the
first line, whole address on the second), beside the name where there is room
(BROWSER-TAB-ADDRESS-01), and as the FIELD the tab becomes when it is edited
(TABSHEET-01). While the field is open the name SHALL still be written beside
it wherever it fits.

The field SHALL open on a click on the tab already active and on Cmd/Ctrl+L,
SHALL be seeded with the address of the page with its text selected, SHALL
navigate on Enter and SHALL close on Escape, on blur or on a click outside. It
SHALL be drawn on the shared popover surface, which is what keeps it visible
over a native browser view on the desktop app.

A pane SHALL carry EXACTLY ONE address field: the navigation row under the tab
appears only on an explicit console or downloads reveal (see
BROWSER-CHROME-INLINE-01), so editing on the tab SHALL never produce a second
one.

The first click on a browser tab that is NOT the active one SHALL only activate
it: reaching a tab is not asking for its address.

#### Scenario: a page that declares a title
- **GIVEN** a browser pane on a page whose document has a `<title>`, its tab active
- **THEN** the tab SHALL show that title and SHALL NOT show the host

#### Scenario: the click on the tab already active
- **GIVEN** a browser pane on a loaded page, its tab active
- **WHEN** the tab label is clicked
- **THEN** the address SHALL become a field on the tab, seeded and selected, and the pane SHALL have no second address field
- **AND** Enter SHALL navigate to what was typed, Escape SHALL close the field and give the tab back as it was

#### Scenario: a page with no title
- **GIVEN** a browser pane on a page whose document declares no `<title>`
- **THEN** the tab SHALL fall back to the address

### Requirement: BROWSER-TAB-LABEL-02 — Reaching a browser tab SHALL NOT open its address

The first click on a browser tab that is not active SHALL only make it active:
it SHALL NOT open the address field. A click on the tab once it is active opens
it, like Cmd/Ctrl+L.

#### Scenario: the first click on another tab
- **GIVEN** two panes in one tab bar, the browser one NOT active
- **WHEN** its tab is clicked once
- **THEN** the tab SHALL become active and no address field SHALL open
- **AND** a second click, on the tab now active, SHALL open it

### Requirement: BROWSER-TAB-LABEL-03 — A blank pane SHALL offer one field, its own

A pane with no address shows the new tab's field with the caret in it
(NEWTAB-ARC-01): the way out of a blank pane, and the only one drawn. The tab's
sheet SHALL NOT open by itself beside it, and no row SHALL come back under the
tab: either would be a second field for the same thing.

#### Scenario: a pane with nowhere to go
- **GIVEN** a browser pane with no address
- **WHEN** it becomes visible
- **THEN** the new tab's field SHALL hold the focus, the tab's sheet SHALL stay closed, and the toolbar SHALL NOT render a second address field
- **AND** the tab SHALL read "New tab"

### Requirement: BROWSER-PORT-01 — A localhost pane SHALL say when the port belongs to another project

Opening `http://localhost:<port>` in a pane is the most ordinary thing an agent
does, and it is also where it silently looks at the WRONG app: another project's
dev server answers on the same port, the page renders fine, and the agent reads
somebody else's UI as if it were its own. The system SHALL warn instead of
letting that pass.

When the URL is loopback with an explicit port, the system SHALL resolve who is
listening and SHALL compare that process's working directory with the calling
session's project. A port served from ANOTHER project SHALL produce a warning
naming the port, the pid, the command and the owner's directory, carried in the
tool result the agent actually reads.

A port that NOTHING answers on SHALL produce its own distinct warning: a blank
pane whose dev server is simply not running is a different problem from looking
at the wrong app, and telling them apart is the point.

The system SHALL NEVER accuse on a guess. When the owner's working directory
cannot be established, when the calling session is not bound to a project, or
when the URL is not loopback-with-port, the answer SHALL be silence rather than
a warning built on a missing fact.

#### Scenario: the port is served by another project
- **GIVEN** a session working in project A opens `http://localhost:5173`
- **WHEN** the listener on 5173 has its working directory inside project B
- **THEN** the tool result SHALL carry a warning naming port, pid, command and directory

#### Scenario: nothing is listening
- **GIVEN** a loopback URL with a port
- **WHEN** no process listens there
- **THEN** the warning SHALL say the page is likely blank, not that it belongs elsewhere

#### Scenario: the owner cannot be established
- **GIVEN** a listener whose working directory cannot be read
- **THEN** no warning SHALL be produced

### Requirement: BROWSER-AGENT-PILL-01 — Un socket morto NON sta riferendo niente

La pillola sulla tab e la rotella sulla riga in sidebar leggono un booleano solo,
«l'agente sta guidando questa pane». Aveva un ingresso solo — il frame
`agent_active` — e quindi un solo modo di spegnersi: il `false` mandato dal
server. Quel `false` esce dal `try/finally` del lock di delega, percio' su un
socket sano arriva sempre.

Su un socket MORTO non arriva mai, e non c'era nient'altro a spegnere la
pillola: `setAgentActive` aveva esattamente due siti in tutto il repo, lo
`useState(false)` iniziale e quel frame. Il socket non aveva `close`, non aveva
`error` e non aveva riconnessione, quindi la rotella continuava a girare su una
pagina ferma da ore.

Le due cause vere chiudono entrambe il socket invece di perdere un singolo
frame: il riavvio del server (il watcher manda SIGTERM a ogni salvataggio sotto
`server/`, cioe' molte volte al giorno mentre si lavora) e il reaper a 90 secondi
su sonno o caduta di rete.

La disconnessione SHALL quindi essere un INGRESSO di quello stato, non
un'assenza di ingresso: alla chiusura o all'errore del socket la pane SHALL
smettere di dichiarare che l'agente sta guidando. La regola SHALL essere pura e
misurabile: dentro un effetto non poteva fallire in un test.

I due ingressi SHALL essere ASSOLUTI, cioe' la regola NON SHALL tenere conto del
valore precedente: una regola che lo impastasse lascerebbe un frame perduto
sopravvivere al proprio socket, che e' il guasto stesso.

Questo NON copre la riconnessione, che il ramo streaming ha (backoff, piu' il
tasto «prendi il controllo») e questa pane no: quello e' lavoro a parte. Qui si
chiede solo di non MENTIRE mentre manca.

#### Scenario: il server si riavvia mentre una tool-call e' in volo
- **GIVEN** una pane browser con la pillola accesa
- **WHEN** il socket si chiude prima che arrivi il `false`
- **THEN** la pillola SHALL spegnersi

#### Scenario: il socket va in errore
- **GIVEN** la stessa pane
- **WHEN** il socket emette un errore
- **THEN** la pillola SHALL spegnersi allo stesso modo

### Requirement: BROWSER-NATIVE-RECONNECT-01 — La delega deve ripartire da sola

Una pane NATIVA e' guidabile da un agente solo finche' e' REGISTRATA come
esecutore del proprio contesto su `/ws/browser/:contextId`: il server non agisce
su quella pane, le DELEGA ogni tool-call su quel socket. Nessun socket, nessun
controllo dell'agente.

Quel socket veniva aperto una volta sola al montaggio e non veniva mai riaperto.
Muore per motivi ordinari: il riavvio del server (il watcher manda SIGTERM a
ogni salvataggio sotto `server/`, molte volte al giorno), il sonno della
macchina, un buco di rete. Dopo, la pane restava montata e dall'aspetto normale,
e non rispondeva piu' a nessuna tool-call finche' qualcuno non la chiudeva e
riapriva. Niente lo diceva.

Il socket dell'esecutore nativo SHALL quindi RICONNETTERSI da solo, con backoff
esponenziale limitato da un tetto, e a ogni apertura SHALL rimandare
`register_native_executor`: e' quella riregistrazione a rendere la pane di nuovo
raggiungibile su un server appena riavviato, che ha il registro vuoto. Una
riconnessione riuscita SHALL riazzerare la scala del backoff.

La pane NON SHALL doversi rimontare per riconnettersi: rimontare e' esattamente
la cura manuale che il difetto imponeva, e un test che riapre la pane prova il
montaggio, non la riconnessione.

Se il server risponde `register_native_executor_rejected` — un esecutore vivo
serve gia' quel contesto, cioe' siamo la seconda pane — la pane SHALL smettere di
riprovare invece di bussare in ciclo su un contesto altrui.

#### Scenario: il server si riavvia mentre la pane resta aperta
- **GIVEN** una pane nativa registrata come esecutore
- **WHEN** il server si riavvia e il socket muore, senza toccare la pane
- **THEN** la pane SHALL riaprire il socket da sola e rimandare `register_native_executor`
- **AND** una tool-call delegata SUCCESSIVA SHALL essere eseguita e risposta

#### Scenario: il server resta giu'
- **GIVEN** un socket che muore e un server che non torna
- **THEN** i tentativi SHALL allargarsi (1s, 2s, 4s, 8s) fino a un tetto di 10s

#### Scenario: la pane si smonta con una riconnessione in attesa
- **GIVEN** un socket morto e un tentativo gia' armato
- **WHEN** la pane si smonta
- **THEN** nessun socket nuovo SHALL essere aperto

### Requirement: NATIVEOPS-05 — Aprire una pane non porta via la tastiera al client

Su Windows la webview della pane nasce figlia della finestra e si prende la
tastiera nell'istante in cui esiste. La barra degli indirizzi che il client
aveva appena messo a fuoco la perde (`document.activeElement` torna su BODY) e
da quel momento ogni tasto viene consegnato a una pagina parcheggiata fuori
schermo: dal di fuori e' indistinguibile da una pane morta, perche' apri, scrivi
l'indirizzo e non succede niente. Misurato sulla 2.2.287 installata dalla
release: la stessa build naviga e dipinge (73,6% della finestra) quando
l'indirizzo arriva per una via che non dipende dal fuoco della finestra, e
l'indirizzo digitato non raggiunge mai il client.

Il fuoco di una WebView2 vive dentro il controller e SOLO l'applicazione puo'
spostarlo: una `SetFocus` sull'HWND figlio, provata dall'esterno sulla macchina
vera, non ha fatto arrivare niente al client. La leva e'
`MoveFocus(PROGRAMMATIC)`, il gemello del `makeFirstResponder:` del ramo macOS.

La CREAZIONE di una pane SHALL restituire la tastiera alla webview di interfaccia
della finestra che la ospita (la finestra ospite, non sempre `main`: un pop-out
riprende la propria). `browser_release_focus` SHALL avere un corpo su Windows:
la striscia delle tab lo chiama sul pointer-down e fino alla 2.2.287 non faceva
nulla, perche' tutto cio' che non era macOS finiva in un `let _`.

#### Scenario: si apre una pane e si scrive subito l'indirizzo
- **GIVEN** una pane browser appena creata su Windows
- **THEN** la tastiera SHALL tornare alla webview di interfaccia della finestra ospite

#### Scenario: la striscia delle tab chiede il rilascio
- **GIVEN** una pane che tiene la tastiera e un click sulla striscia delle tab
- **THEN** `browser_release_focus` SHALL spostare il fuoco con `MoveFocus`, non SHALL essere un no-op

#### Scenario: una pane aperta in un pop-out
- **GIVEN** una pane creata in una finestra pop-out
- **THEN** la tastiera SHALL tornare alla webview del pop-out, non a quella di `main`

### Requirement: NATIVEOPS-06 — Chiudere una pane restituisce la tastiera, non la lascia a nessuno

`NATIVEOPS-05` tiene il caso della nascita; questo tiene l'altro capo della vita
della pane, ed e' peggiore. Su Windows la webview della pane e' una finestra
figlia nativa che tiene il fuoco finche' vive: quando muore il fuoco non passa a
nessuno — `GetGUIThreadInfo().hwndFocus` legge `0x0` — e niente nel sistema lo
rimette a posto. Da li' in avanti i listener `keydown` del client non partono
piu' e ogni scorciatoia e' inerte finche' chi usa l'app non clicca sulla
finestra.

Misurato sulla 2.2.287 installata (card cd040754, due run identiche): Ctrl+K
cambiava il 55,3% della finestra nel giro dove non c'era nessuna pane
ripristinata da chiudere, e lo 0% nel giro dove la run ne aveva appena chiusa
una. Stessa build, stessa finestra, a minuti di distanza.

La chiusura esplicita di una pane SHALL restituire la tastiera alla webview di
interfaccia della finestra che la ospitava, e la finestra ospite SHALL essere
letta PRIMA dello sgombero: dopo, l'etichetta della pane non e' piu' registrata
e non c'e' piu' nessuno a cui chiedere di che finestra fosse.

Lo smontaggio della finestra ospite (`evict_panes_of_window`) SHALL restare
fuori: li' non c'e' piu' un'interfaccia a cui consegnare niente.

#### Scenario: si chiude una pane e si preme una scorciatoia
- **GIVEN** una pane browser chiusa su richiesta su Windows
- **THEN** la tastiera SHALL tornare alla webview di interfaccia della finestra ospite

#### Scenario: se ne va la finestra che ospitava le pane
- **GIVEN** una finestra in chiusura con le sue pane
- **THEN** lo sgombero NON SHALL spostare il fuoco

### Requirement: NATIVEOPS-07 — Una pagina che rifiuta gli script e caricata lo stesso

L'apertura di una pagina in una pane nativa SHALL giudicare il caricamento anche
quando il documento rifiuta ogni script (un HTML servito con
`content-security-policy: sandbox`): in quel caso indirizzo e fine del
caricamento SHALL essere letti dalla webview. `sandbox` NON SHALL essere tolto.

#### Scenario: si apre un file HTML in sandbox
- **GIVEN** una pagina caricata che rifiuta ogni `eval`
- **WHEN** un agente la apre con `browser_open`
- **THEN** la risposta SHALL essere ok, con l'indirizzo della pagina e `ready` vero

### Requirement: BROWSER-SIDECAR-EXT-01 — Il sidecar parte, anche quando l'utente ha quaranta estensioni

Il numero di estensioni caricate nel sidecar SHALL avere un TETTO, e il tetto
SHALL essere un numero assoluto piccolo, non una frazione delle installate.

La ragione è il costo di avvio misurato il 18/09/2026
(`spike/browser-engine-alt/sidecar-extension-cost.mjs`), con gli args veri di
`defaultLauncher()`:

    headless  ext= 0   CDP pronto in    1,5 s
    headful   ext= 0   CDP pronto in    1,8 s
    headful   ext= 1   CDP pronto in    2,4 s
    headful   ext= 5   CDP pronto in   28,8 s
    headful   ext=42   CDP pronto in  288,0 s

`waitForCdpEndpoint` aspetta DIECI secondi. La crescita non è lineare: a cinque
estensioni l'avvio ne prende già 28. Su una macchina con 42 estensioni
installate il lancio NON falliva ogni tanto, non poteva mai riuscire, e ogni
tentativo finiva nel ramo d'errore che uccide l'albero.

Le estensioni escluse dal tetto NON SHALL sparire in silenzio: chi carica SHALL
poter sapere quali sono rimaste fuori, e il registro SHALL nominarle invece di
dire solo quante.

Il contatore mostrato all'utente (`GET /api/browsers/engines`) SHALL riportare
le estensioni che verranno CARICATE, non quelle installate: prima del tetto i
due numeri coincidevano, ora no, e mostrare quello sbagliato prometterebbe
estensioni che il sidecar non porta.

#### Scenario: più estensioni del tetto
- **WHEN** sulla macchina ce ne sono 42 e il tetto è 4
- **THEN** ne SHALL essere caricate 4, e le altre 38 SHALL essere riportate come escluse

#### Scenario: meno estensioni del tetto
- **WHEN** ce ne sono 2 e il tetto è 4
- **THEN** SHALL essere caricate tutte e 2, e nessuna SHALL risultare esclusa

#### Scenario: tetto a zero
- **WHEN** il tetto è 0
- **THEN** NON SHALL essere caricata nessuna estensione, e il sidecar SHALL comunque poter partire

#### Scenario: il badge non promette ciò che non arriva
- **WHEN** 42 sono installate e 4 caricate
- **THEN** il contatore dell'API SHALL dire 4

### Requirement: HISTORY-02 — La lista della cronologia si filtra per tipo e per giorno, prima di ogni tetto

`buildHistoryRows` (`client/src/lib/historyRows.ts:57`) SHALL accettare, oltre a
`query` e `limit`:

- `kind?: HistoryRowKind` (`historyRows.ts:22`). Assente = le due sorgenti;
  `'tab'` = solo tab chiuse; `'page'` = solo pagine visitate.
- `range?: HistoryRange`, con
  `type HistoryRange = 'all' | 'today' | 'yesterday' | 'older'`. Assente o
  `'all'` = nessun filtro sul giorno.
- `now?: number` (epoch ms), default `Date.now()`: il riferimento dei giorni,
  iniettabile dai test.

Una funzione pura esportata `historyRangeOf(at: number, now: number)` SHALL
dire in che giorno cade una riga: `'today'` dalla mezzanotte locale di `now` in
poi, `'yesterday'` dalla mezzanotte locale del giorno prima, `'older'` prima
ancora. `buildHistoryRows` SHALL usare questa funzione, non una copia.

- Le mezzanotti SHALL venire dal calendario locale (`new Date(y, m, d)` e
  `new Date(y, m, d - 1)`), mai da `now - 86_400_000`: in Europe/Rome il
  25/10/2026 dura 25 ore, e la sottrazione sposta di un'ora il confine di ieri.
- Un `at` più avanti di `now` SHALL contare come `'today'`, mai sparire:
  `closedStack` si sincronizza fra dispositivi (CMD-05) e `closedAt` può venire
  dall'orologio di un altro.
- Ordine dei passi: tipo, giorno, ricerca (la regola di HISTORY-01, invariata),
  ordinamento, tetto. Il tetto resta l'ultimo: un filtro applicato dopo
  lavorerebbe solo sulle righe che il tetto ha lasciato passare.

Dove cambiarla: scelta 1 (i valori di `kind`), scelta 2 (i valori di
`HistoryRange` e i confini dei giorni).

#### Scenario: solo le pagine
- **GIVEN** 2 tab chiuse e 3 pagine visitate
- **WHEN** si chiama `buildHistoryRows({ closedTabs, pages, kind: 'page' })`
- **THEN** escono 3 righe, tutte con `kind === 'page'`, dalla più recente

#### Scenario: ieri, a cavallo della mezzanotte
- **GIVEN** `now` = 28/09/2026 00:10 locale e due pagine, alle 23:50 del 27/09 e alle 00:05 del 28/09
- **WHEN** si filtra con `range: 'yesterday'`
- **THEN** esce solo la pagina delle 23:50
- **AND** con `range: 'today'` esce solo quella delle 00:05

#### Scenario: il filtro lavora prima del tetto
- **GIVEN** 50 pagine di oggi e 1 pagina di ieri
- **WHEN** si chiama con `range: 'yesterday'` e `limit: 40`
- **THEN** esce 1 riga, la pagina di ieri

#### Scenario: un istante nel futuro è oggi
- **GIVEN** una tab chiusa con `closedAt` = `now` + 5 minuti
- **WHEN** si filtra con `range: 'today'`
- **THEN** la tab c'è

#### Scenario: il giorno del cambio d'ora
- **GIVEN** `TZ=Europe/Rome`, `now` = 26/10/2026 00:30 locale, e una pagina del 25/10/2026 alle 00:30 locale (25 ore prima)
- **WHEN** si chiede `historyRangeOf(at, now)`
- **THEN** la risposta è `'yesterday'`
- **AND** per una pagina del 24/10/2026 alle 23:30 locale è `'older'`

### Requirement: HISTORY-03 — Il pannello «Vedi tutta la cronologia» ha i filtri in cima

Nel pannello che «Vedi tutta la cronologia» apre
(`client/src/components/Sidebar/TopicsMenuItems.tsx:239-247`, poi
`setSearchScope('history')` in `client/src/App.tsx:1933` e `:2227`, poi
`CommandPalette` con `scope="history"`, `App.tsx:2342-2344`), SHALL comparire
una barra `data-testid="history-filters"` fra il campo di ricerca
(`client/src/components/Shared/CommandPalette.tsx:606-636`) e la lista
(`CommandPalette.tsx:642-656`). La barra vive in un componente suo,
`client/src/components/Shared/HistoryFilters.tsx`, controllato: valori e
`onChange` arrivano da `CommandPalette`, dentro non c'è stato. Negli scope `all`
(⌘K) e `projects` (⌘⇧P, `hooks/useKeyboardShortcuts.ts:293`) la barra NON SHALL
esserci.

Due gruppi, ognuno `role="group"` con un'etichetta i18n:

- **tipo**: `history-filter-kind-all`, `history-filter-kind-tab`,
  `history-filter-kind-page`, cioè «Tutto · Tab chiuse · Pagine».
- **giorno**: `history-filter-range-all`, `history-filter-range-today`,
  `history-filter-range-yesterday`, `history-filter-range-older`, cioè
  «Sempre · Oggi · Ieri · Prima».

- Ogni bottone SHALL portare `aria-pressed`, ed esattamente uno per gruppo è
  premuto. La forma è quella del selettore di modo di
  `client/src/components/Project/FileSearch.tsx:260-281` (gruppo bordato,
  attivo `text-primary bg-primary/10`): nessun colore e nessun token nuovi.
- Da desktop i due gruppi SHALL stare su una riga. Sotto i 768 px
  (`useMobile().isMobile`, `CommandPalette.tsx:172`) SHALL stare un gruppo per
  riga, bottoni `flex-1` alti 44 px, senza scorrimento orizzontale.
- Lo stato dei filtri SHALL vivere in `CommandPalette` e tornare a Tutto e
  Sempre a ogni apertura, nello stesso effetto che azzera la query
  (`CommandPalette.tsx:518-525`).
- Dopo la scelta di un filtro il fuoco SHALL tornare al campo di ricerca: ↑↓ e
  ↵ vivono lì (`CommandPalette.tsx:533-549` e `:623`), e un fuoco rimasto sul
  bottone li spegnerebbe. Sotto i 768 px NON SHALL spostarsi: sul telefono ↑↓
  non ci sono, e un `focus()` dentro il tocco è ciò che fa aprire a iOS la
  tastiera sopra la lista appena filtrata. È lo stesso cancello dei
  suggerimenti da tastiera della palette. La selezione SHALL ripartire dalla prima riga, come
  già fa un cambio di query (`CommandPalette.tsx:510-513`).
- Il numero accanto al titolo «Cronologia» (`CommandPalette.tsx:649`) SHALL
  contare le righe rimaste dopo filtri e ricerca.
- Le etichette SHALL passare dall'i18n, accanto alle chiavi della cronologia
  (`client/src/lib/i18n-it.ts:2278-2282`, `client/src/lib/i18n-en.ts:2000-2004`).
  «Tutto» e «Sempre» sono due parole diverse di proposito: due «Tutto» sulla
  stessa riga non dicono quale gruppo azzerano.

Dove cambiarla: scelta 1 (bottoni del tipo), scelta 2 (bottoni del giorno),
scelta 3 (azzeramento a ogni apertura; con «no» lo stato si ricorda per
dispositivo e cade lo scenario «i filtri non sopravvivono alla chiusura»).

#### Scenario: solo le pagine
- **GIVEN** la app su `:13334` con 2 tab chiuse (seminate in `closedStack`) e 3 pagine visitate (seminate in `localStorage['topics:browser-pages:v1']`)
- **WHEN** si apre «Vedi tutta la cronologia» dal menu utente e si preme `history-filter-kind-page`
- **THEN** la lista ha 3 righe, tutte `history-row-page`, e il numero accanto a «Cronologia» è 3
- **AND** `history-filter-kind-page` ha `aria-pressed="true"` e `history-filter-kind-all` `"false"`

#### Scenario: ieri
- **GIVEN** l'orologio della pagina fissato al 28/09/2026 10:00 (`page.clock`), 2 pagine di oggi e 1 del 27/09 alle 18:00
- **WHEN** si preme `history-filter-range-yesterday`
- **THEN** la lista ha 1 riga, la pagina del 27/09

#### Scenario: i filtri non sopravvivono alla chiusura
- **GIVEN** il pannello con Pagine e Ieri premuti
- **WHEN** si chiude con Esc e si riapre da «Vedi tutta la cronologia»
- **THEN** sono premuti `history-filter-kind-all` e `history-filter-range-all`, e la lista ha tutte le righe

#### Scenario: la tastiera continua dopo un clic
- **GIVEN** il pannello aperto con righe di entrambi i tipi
- **WHEN** si preme col puntatore `history-filter-kind-page`
- **THEN** il fuoco è sul campo di ricerca
- **AND** ↵ apre la prima pagina della lista filtrata in una pane browser, e il pannello si chiude

#### Scenario: sul telefono
- **GIVEN** un viewport di 375 × 812
- **WHEN** si apre il pannello
- **THEN** ogni bottone dei filtri è alto almeno 44 px, i due gruppi stanno su due righe, e `history-filters` non ha scorrimento orizzontale (`scrollWidth <= clientWidth`)

#### Scenario: sul telefono un filtro non riapre la tastiera
- **GIVEN** un viewport di 375 × 812 col tocco, il pannello aperto e il campo senza fuoco (la tastiera chiusa)
- **WHEN** si tocca `history-filter-kind-tab` e poi `history-filter-reset`
- **THEN** dopo ciascun tocco il campo di ricerca non ha il fuoco

#### Scenario: nel cerca-progetti la barra non c'è
- **GIVEN** la app aperta
- **WHEN** si apre la palette con ⌘⇧P
- **THEN** la palette ha `data-scope="projects"` e `history-filters` non c'è

### Requirement: HISTORY-04 — Una sola ricerca nella cronologia, su tutta la lista

Le righe della cronologia in `CommandPalette` (`recentItems`,
`client/src/components/Shared/CommandPalette.tsx:306-346`) SHALL uscire da
`buildHistoryRows` con la query corrente, in entrambi gli scope che le mostrano
(`history` e `all`). La regola è quella di HISTORY-01: tutte le parole, anche in
campi diversi, su nome, dettaglio e indirizzo.

- `filterByQuery` (`CommandPalette.tsx:464-471`) NON SHALL più applicarsi alle
  righe della cronologia. Resta per progetti, topic, azioni e «Crea».
- Nello scope `history` NON SHALL esserci tetto: le sorgenti sono già limitate
  da `CLOSED_STACK_MAX` = 50 (`client/src/state/pane/types.ts:425`) e da
  `MAX_PAGES` = 200 (`client/src/state/browserSiteHistory.ts:72`). Nello scope
  `all` il tetto di 40 (`CommandPalette.tsx:310`) resta, applicato dopo la
  ricerca.
- L'età della riga («Chiusa 5m fa», `CommandPalette.tsx:324-325`) resta nella
  descrizione ma NON SHALL essere cercata.
- L'evidenziazione (`highlightQuery`, `CommandPalette.tsx:923-932`) SHALL
  segnare ogni parola della query, non solo la frase intera: con la ricerca a
  parole una frase intera spesso non c'è.
- Ogni riga della cronologia SHALL portare `data-testid="history-row-tab"` o
  `"history-row-page"` (`CommandAction.testId`, `CommandPalette.tsx:53-55`).

#### Scenario: la riga numero 45 si vede e si trova
- **GIVEN** 45 pagine visitate, la più vecchia su `https://quarantacinque.example/`
- **WHEN** si apre «Vedi tutta la cronologia» senza query
- **THEN** la lista ha 45 righe e il numero accanto a «Cronologia» è 45
- **AND** scrivendo `quarantacinque` resta 1 riga, quella pagina

#### Scenario: parole in campi diversi
- **GIVEN** una pagina «Pull request» su `https://github.com/armonia/topics/3`: `pull` sta solo nel titolo, `github` solo nell'indirizzo
- **WHEN** si scrive `github pull`
- **THEN** la pagina c'è

#### Scenario: l'età non si cerca
- **GIVEN** 3 tab chiuse fra 2 e 10 minuti fa (sotto il minuto l'età è «ora», `CommandPalette.tsx:913`, e «fa» non comparirebbe), nessuna delle quali ha «fa» o «chiusa» nel titolo, nel progetto, nella cartella o nell'indirizzo
- **WHEN** si scrive `fa`
- **THEN** la lista è vuota

#### Scenario: una tab browser chiusa si trova dal suo indirizzo
- **GIVEN** una tab browser chiusa con titolo «Guida» su `https://esempio.dev/guida`
- **WHEN** si scrive `esempio.dev`
- **THEN** la tab c'è, come `history-row-tab`

#### Scenario: anche ⌘K cerca su tutta la cronologia
- **GIVEN** le stesse 45 pagine del primo scenario
- **WHEN** si apre ⌘K
- **THEN** senza query la sezione «Cronologia» ha 40 righe
- **AND** scrivendo `quarantacinque` la sezione «Cronologia» dei risultati contiene quella pagina

### Requirement: HISTORY-05 — Sotto i filtri, il vuoto si spiega e ⇧⌘T resta sulla tab giusta

Nello scope `history`:

- Senza nessuna riga nelle sorgenti resta il messaggio di oggi,
  `palette.noHistory` (`CommandPalette.tsx:654`).
- Con righe nelle sorgenti ma nessuna dopo filtri e ricerca, SHALL comparire
  `EmptyState` (`client/src/components/Shared/EmptyState.tsx:21-49`) col titolo
  «Niente con questi filtri» e, solo se almeno un filtro non è su Tutto o
  Sempre, un bottone «Mostra tutto» (`data-testid="history-filter-reset"`,
  nella prop `action`). Il bottone SHALL riportare i due filtri a Tutto e
  Sempre, lasciare la query com'è e ridare il fuoco al campo (sopra i 768 px,
  come per i filtri). Con la sola query attiva il titolo SHALL essere
  `palette.noResults`, senza bottone.

In entrambi gli scope, il suggerimento ⇧⌘T (`CommandPalette.tsx:334-337`) SHALL
stare sulla riga il cui `record.id` è quello di `closedTabs[0]`, la tab che
⇧⌘T riapre davvero (CMD-03, `client/src/hooks/useKeyboardShortcuts.ts:387`), e
su nessun'altra. Se quella riga è filtrata via, il suggerimento non compare.

#### Scenario: filtri che svuotano la lista
- **GIVEN** la cronologia con sole pagine di oggi, due delle quali su `github.com`, `github` scritto nel campo e `history-filter-range-today` premuto
- **WHEN** si preme `history-filter-kind-tab`
- **THEN** compare «Niente con questi filtri» con `history-filter-reset`
- **AND** premendolo torna la lista delle pagine che contengono `github`, `history-filter-kind-all` e `history-filter-range-all` sono premuti e il campo contiene ancora `github`

#### Scenario: il solo filtro del giorno svuota la lista
- **GIVEN** la cronologia con sole pagine di oggi
- **WHEN** si preme `history-filter-range-older`
- **THEN** compare «Niente con questi filtri» con `history-filter-reset`
- **AND** premendolo tornano tutte le righe e `history-filter-range-all` è premuto

#### Scenario: ⇧⌘T sulla tab giusta
- **GIVEN** una pagina visitata 1 minuto fa, la tab A chiusa 5 minuti fa e la tab B chiusa ieri
- **WHEN** si apre il pannello senza filtri
- **THEN** il suggerimento ⇧⌘T sta sulla riga di A, che non è la prima della lista
- **AND** con `history-filter-range-yesterday` premuto la riga di B non ha il suggerimento

### Requirement: BROWSER-CHAT-05 — Un'apertura dell'agente dice su quale contesto è avvenuta, e «focalizza» la trova ovunque viva

`POST /api/topics/:id/browser/open-pane` e `POST /api/sessions/:sessionKey/browser/open-pane`
SHALL restituire, oltre a `url`, `title` e `visible`, il `contextId` su cui la pagina è
stata aperta, in tutti e tre i rami (chat, task, terminale). Il risultato testuale del
tool MCP `open_browser_pane` SHALL terminare con `[contextId: <id>]`, lasciando
invariato l'inizio della frase (`Opened browser pane at …` o `Browser context ready at …`).
Il risultato di `browser_open` sul percorso SDK SHALL portare la stessa chiave
`contextId`.

Il gestore client di `browser:focus-pane` (il `browser_focus_tab` dell'agente) SHALL
raggiungere il contesto in ogni superficie in cui vive: tab del layout, finestra di
progetto, tab di un task e **scheda della finestra della topic** (che torna ridotta se
era nascosta, con quella scheda attiva). Un contesto che non vive in nessuna superficie
NON SHALL essere riaperto da questo gestore.

#### Scenario: il ramo chat restituisce il suo contesto
- **GIVEN** una topic senza `browserState`
- **WHEN** l'agente chiama `open_browser_pane({ url: "https://example.com" })` e una pane si aggancia
- **THEN** la risposta della rotta contiene `contextId` uguale all'id della topic
- **AND** il risultato del tool comincia con `Opened browser pane at https://example.com` e termina con `[contextId: <id della topic>]`

#### Scenario: il ramo task restituisce il contesto della sua tab
- **GIVEN** un agente che lavora un task col browser del task attivo
- **WHEN** chiama `open_browser_pane({ url, name: "App" })`
- **THEN** la risposta contiene il `contextId` `task-<id8>-<seq>` della tab «App»

#### Scenario: focalizzare una scheda della finestra della topic
- **GIVEN** una pagina che vive come scheda nella finestra della topic, con la finestra nascosta
- **WHEN** arriva `browser:focus-pane` con il suo `contextId`
- **THEN** la finestra torna ridotta con quella scheda attiva
- **AND** nessuna pane nuova compare nel layout

#### Scenario: focalizzare un contesto chiuso non lo riapre
- **GIVEN** un `contextId` che non vive in nessuna superficie
- **WHEN** arriva `browser:focus-pane` con quel `contextId`
- **THEN** nessuna finestra, scheda o pane si apre

### Requirement: TOPIC-BROWSER-01 — Il browser di una topic è una finestra con tre stati

Ogni topic SHALL avere al più UNA finestra browser, con le schede aperte da quella
topic. La finestra SHALL stare in uno di questi stati:

- **minimizzato**: flottante sopra l'area della topic, con dimensione predefinita,
  trascinabile e ridimensionabile da ogni bordo e angolo; la chat SHALL restare
  larga. Se la persona non l'ha aperta adesso (ricarico, pagina aperta da un agente) NON SHALL
  coprire il testo: va accanto, si stringe, o dove non c'è posto si riduce alla riga delle sue
  pagine, che un clic riapre. Aperta o spostata a mano può coprire il testo finché non si chiude.
  Una domanda che arriva dopo NON SHALL mai starle sotto (CHAT-WORK-01);
- **espanso**: agganciata al lato destro dell'area della topic; la chat SHALL
  cedere lo spazio che la finestra occupa, e la larghezza SHALL regolarsi
  trascinando il bordo sinistro;
- **nascosto**: chiusa, con le schede conservate e un comando in alto a destra
  dell'area della topic per riaprirla (non nella barra: una topic autonoma non
  ne ha una).

La barra della finestra SHALL elencare le schede della topic, con la scheda attiva
che mostra la pagina viva; le schede aperte da altre superfici del progetto SHALL
essere raggiungibili dal «+», non elencate. Con più schede di quante ne stanno, la
barra SHALL scorrere di lato invece di stringerle: ogni scheda SHALL restare larga
almeno 88 px, il titolo leggibile accanto alla sua X; una scheda tagliata dal bordo SHALL
essere sbiadita e senza X, che da sola chiuderebbe una pagina che non si legge; un file di
questa macchina SHALL avere il nome del file, mai quello del trasporto («media …»); la scheda attiva SHALL essere
in vista, anche quando la barra si stringe sotto di lei (la finestra minimizzata); il
«+» SHALL restare intero (24 px) e visibile fuori dalla parte che scorre.

Una scheda SHALL poter diventare **tab**: una pane browser nel layout, con lo stesso
`contextId`, quindi la stessa pagina, cronologia e agente che la guida. Da tab SHALL
poter tornare nella finestra senza ricaricare. Una scheda NON SHALL essere nella
finestra e nel layout nello stesso momento.

Ogni ridimensionamento SHALL essere dal vivo: la finestra, la pagina che contiene
e, da espansa, la chat che cede lo spazio SHALL seguire il puntatore a ogni frame,
senza nascondere la pagina durante il gesto. Le maniglie SHALL stare sul bordo
esterno della finestra, dove la pagina nativa non le copre.

Stato, posizione, dimensione e larghezza SHALL persistere per topic e SHALL sincronizzarsi tra i
dispositivi con la stessa semantica LWW delle altre chiavi ui-state. La finestra e
le sue schede NON SHALL entrare in `pane-store-v2` finché restano nella finestra.

Sotto i 768 px di larghezza la finestra NON SHALL esistere: le schede SHALL aprirsi
come tab.

La finestra SHALL stare dov'è l'area della topic anche quando l'origine dei box
`fixed` non coincide con quella dei rettangoli della pagina. Su un iPad con la
tastiera aperta Safari accorcia il viewport e scorre tutta la pagina per mostrare il
campo: i rettangoli seguono lo scroll, l'origine dei `fixed` no (337 px in
verticale, 422 in orizzontale su un 11 pollici). Posizionata col rettangolo dell'area,
la finestra saliva di altrettanto oltre la chat, e in orizzontale usciva dallo schermo.

#### Scenario: iPad, la tastiera della chat lascia la finestra accanto alla chat
- **GIVEN** un iPad in orizzontale, 1180 × 734 e touch, con la finestra espansa accanto alla chat
- **WHEN** sale la tastiera e Safari scorre la pagina di 422 px per mostrare il composer
- **THEN** la finestra si sposta con la chat: stesso bordo in alto e in basso, al pixel

#### Scenario: minimizzata, la chat non cambia larghezza
- **GIVEN** una topic con la finestra browser minimizzata su una scheda
- **WHEN** si misura la larghezza della lista dei messaggi
- **THEN** è la stessa di quando la finestra è nascosta
- **AND** la finestra mostra la pagina della scheda attiva, non un'immagine

#### Scenario: espansa, la chat cede lo spazio
- **GIVEN** la stessa topic
- **WHEN** l'utente espande la finestra
- **THEN** la finestra occupa il lato destro dell'area della topic
- **AND** il bordo destro della lista dei messaggi non supera il bordo sinistro della finestra

#### Scenario: la posizione resta per topic
- **GIVEN** una finestra minimizzata trascinata nell'angolo in basso a sinistra
- **WHEN** l'utente cambia topic e torna, oppure ricarica l'app
- **THEN** la finestra è di nuovo in quell'angolo

#### Scenario: minimizzata, si ridimensiona dall'angolo dal vivo
- **GIVEN** una finestra minimizzata
- **WHEN** l'utente trascina l'angolo in alto a sinistra verso l'alto e a sinistra
- **THEN** la finestra si allarga già durante il trascinamento, con l'angolo in basso a destra fermo
- **AND** dopo una ricarica la finestra ha la stessa dimensione

#### Scenario: espansa, la chat segue il bordo dal vivo
- **GIVEN** una finestra espansa
- **WHEN** l'utente trascina il bordo sinistro verso sinistra, senza ancora rilasciare
- **THEN** la finestra è già più larga e il bordo destro del composer non supera il bordo sinistro della finestra

#### Scenario: espansa, la pagina remota cambia larghezza durante il trascinamento
- **GIVEN** una finestra espansa con una pagina aperta
- **WHEN** l'utente trascina il bordo sinistro senza fermarsi e senza rilasciare
- **THEN** la pagina remota ha già cambiato `window.innerWidth` almeno due volte prima del rilascio
  (la misura parte al massimo ogni 50 ms, non dopo una pausa del puntatore)
- **AND** dopo il rilascio la pagina ha l'ultima larghezza della finestra

#### Scenario: una scheda diventa tab e torna indietro
- **GIVEN** una finestra con due schede, attiva la prima
- **WHEN** l'utente sceglie «Apri come tab»
- **THEN** compare una pane `[data-browser-pane]` nel layout con lo stesso `contextId` e lo stesso URL
- **AND** la finestra elenca solo la seconda scheda
- **WHEN** dalla tab l'utente sceglie «Riporta nella chat»
- **THEN** la pane sparisce dal layout e la scheda torna attiva nella finestra, sulla stessa pagina senza ricaricarla

#### Scenario: telefono
- **GIVEN** un viewport largo 390 px
- **WHEN** un link della chat apre un sito
- **THEN** non c'è nessuna finestra flottante e il sito si apre come tab

#### Scenario: quindici pagine, la barra scorre
- **GIVEN** una finestra minimizzata con quindici schede, attiva l'ultima
- **WHEN** si misura la barra
- **THEN** ogni scheda è larga almeno 88 px e la barra scorre, aperta sulla scheda attiva
- **AND** il «+» è largo 24 px, dentro la finestra, e raggiungibile
- **WHEN** l'utente scorre la barra fino alla prima scheda e la clicca
- **THEN** la prima scheda è attiva e in vista

#### Scenario: minimizzata, la scheda attiva resta in vista
- **GIVEN** una finestra espansa con quindici schede, attiva l'ultima e in vista
- **WHEN** l'utente minimizza la finestra, e poi la riapre
- **THEN** in tutti e due gli stati la scheda attiva è in vista


#### Scenario: un ricarico nasconde le pagine native che tiene
- **GIVEN** una finestra desktop con pane browser native aperte
- **WHEN** la pagina si ricarica senza un nuovo bundle (⌘R, ⟳ della barra laterale, `location.reload()`)
- **THEN** ogni vista nativa tenuta da una pane di questo documento SHALL essere nascosta alla `pagehide`, e NON chiusa
- **AND** al rimontaggio la pane SHALL riusare la stessa vista, con la sua pagina, e riaccenderla
- **AND** una vista in mezzo a un trasloco verso un'altra finestra NON SHALL essere toccata
### Requirement: TOPIC-BROWSER-02 — La tab è l'unica chrome, e si apre in un foglio

Una scheda browser SHALL avere una sola superficie di chrome: la sua tab. NON SHALL
esistere una riga dell'indirizzo separata, un menu a tendina dei comandi, né un
portale separato per modificare l'indirizzo. Il tasto destro sulla tab NON SHALL
aprire un menu a tendina: apre lo stesso foglio (`TABSHEET-01`).

Un clic sulla tab attiva oppure ⌘L SHALL rendere modificabile l'indirizzo sulla tab
stessa, con i suggerimenti sotto; i suoi tre puntini, il tasto destro, la pressione
lunga, Shift+F10 e il tasto menu SHALL aprire il **foglio della tab**
(`TABSHEET-01`). I due NON SHALL mai essere aperti insieme. Il foglio nasce dalla
tab, che si espande in lui, e contiene, in quest'ordine, i comandi di navigazione e
tutti i comandi della scheda raggiungibili senza un altro menu a tendina: al primo
livello o in un livello del foglio stesso (`TABSHEET-02`, `TABSHEET-03`):
strumenti, zoom, dispositivo, sessione, dimentica sito, e lo spostamento tra
finestra e tab.

Il foglio SHALL vivere nel sottoalbero React della sua tab e SHALL sparire quando
quella tab sparisce. Il nodo DOM che lo ospita NON è vincolato: il vincolo è la
VITA del pannello, non il suo indirizzo nell'albero.

> Precisazione del 13/09, dopo una misura. La prima stesura diceva «il foglio NON
> SHALL essere un portale fuori dal contenitore della tab», e quella frase
> descriveva il rimedio invece del male. Il male era il vecchio
> `browser-address-dropdown`: un pannello che SOPRAVVIVEVA al proprio ancoraggio,
> perché una pane si chiude, cambia gruppo o torna tab mentre il suo pannello è
> aperto. Stare nel sottoalbero della tab è ciò che lo cura.
>
> Ma il nodo DOM non può stare lì: la striscia delle tab ha un antenato
> TRASFORMATO, e un antenato trasformato diventa il blocco contenitore di ogni
> `position: fixed` dentro di sé. Misurato sull'E2E di `BROWSER-CHROME-INLINE-01`:
> col pannello posato a `top: 8` il suo bordo superiore stava a **y = -3**,
> contro una tab il cui bordo inferiore è a 34 — un'altezza di striscia sopra il
> punto in cui era stato messo, cioè fuori dallo schermo. `createPortal` sul
> `body` tiene la vita React (muore con la tab) e restituisce al `fixed` la
> finestra come riferimento.

> Cosa cambia e perché (04/10). La versione precedente chiedeva «tutti i comandi
> della scheda disposti in chiaro», e lo scenario controllava che console, zoom e
> dispositivo fossero visibili senza aprire niente. Insieme alle voci del tasto
> destro, che ora entrano nello stesso foglio, una colonna in chiaro arriva a 39
> voci. I comandi restano nel foglio, a un livello di distanza; quello che resta
> vietato è un SECONDO menu a tendina.

Mentre il foglio o i suggerimenti coprono la pagina, la pagina SHALL essere un
fermo immagine. Nel campo Invio SHALL navigare e chiudere; Esc e un clic fuori
SHALL chiudere senza navigare. Alla chiusura la pagina SHALL tornare viva.

La stessa regola SHALL valere per la finestra della topic (`TABSHEET-04`) e per una
scheda in stato tab.

#### Scenario: un clic sulla tab dà l'indirizzo pronto da riscrivere
- **GIVEN** una scheda attiva su `https://example.com/a`
- **WHEN** l'utente fa clic sulla tab
- **THEN** l'indirizzo sulla tab è un campo a fuoco con tutto il testo selezionato, e nessun foglio è aperto

#### Scenario: i tre puntini e il tasto destro aprono lo stesso foglio
- **GIVEN** una scheda su `https://example.com/a`
- **WHEN** l'utente fa clic sui tre puntini, oppure tasto destro sulla tab
- **THEN** è aperto il foglio della tab, senza nessun campo dell'indirizzo, e nessun altro pannello di comandi
- **AND** console, zoom e dispositivo stanno nei livelli Strumenti e Pagina dello stesso foglio, e aprirli non apre nessun menu a tendina

#### Scenario: nessuna riga dell'indirizzo, mai
- **GIVEN** una scheda su una pagina caricata, nei rami nativo, iframe e streaming
- **WHEN** l'utente apre la console dal foglio, oppure parte un download
- **THEN** non compare nessuna riga dell'indirizzo sopra la pagina

#### Scenario: Esc non naviga
- **GIVEN** il campo aperto con l'indirizzo modificato ma non confermato
- **WHEN** l'utente preme Esc
- **THEN** il campo si chiude, la scheda resta sull'URL di prima e la pagina è di nuovo viva

### Requirement: TOPIC-BROWSER-03 — Niente sopra la pagina: il tipo della scheda è un segno sulla favicon

Nessun elemento DOM permanente SHALL stare sopra l'area della pagina di una scheda
browser. Lo stato di connessione, il motore e la modalità di condivisione SHALL
comparire come un segno d'angolo sulla favicon della tab (TABSLOT-03), largo zero,
solo quando differiscono dal tipo predefinito (vista nativa, non condivisa, connessa).
Quando la pagina dà errori l'angolo SHALL mostrare gli errori, salvo un collegamento
che non è vivo, e il tipo SHALL restare detto nel nome accessibile e nel tooltip della tab. I commutatori di motore e di resa
SHALL stare nella sezione Sessione del foglio della tab.

Il motore Playwright del server NON SHALL essere etichettato «Nativo».

Uno stato temporaneo attivato dall'utente sopra la pagina, come la modalità di
selezione dell'elemento, resta ammesso finché la modalità è attiva.

#### Scenario: una scheda condivisa
- **GIVEN** una scheda in modalità condivisa, connessa, su motore Playwright
- **THEN** `browser-engine-toggle`, `browser-render-toggle` e `browser-connection-indicator` non esistono dentro l'area della pagina
- **AND** l'angolo della favicon della tab porta il segno della condivisione
- **AND** il foglio della tab contiene i commutatori di motore e di resa

#### Scenario: una scheda normale
- **GIVEN** una scheda sulla vista nativa, non condivisa
- **THEN** la tab non porta nessuna icona di tipo

### Requirement: TOPIC-BROWSER-04 — Un sito aperto senza il gesto dell'utente non cambia il layout

Un link cliccato in una chat di topic SHALL aprire il sito come scheda della finestra
della topic, e lo stesso SHALL fare un `open_browser_pane` dell'agente di quella topic,
nello stato in cui la finestra si trova (una finestra nascosta SHALL diventare
minimizzata). Se una scheda con quel contesto è già una tab, SHALL navigare quella
tab. Nessuna delle due aperture SHALL creare uno split o spostare una pane del layout.

`/browser <url>` nel composer SHALL aprire la scheda nella finestra espansa, perché è
una richiesta esplicita di guardare.

#### Scenario: l'agente apre un sito mentre l'utente scrive
- **GIVEN** una topic con chat e terminale nel layout, e nessuna finestra browser
- **WHEN** l'agente chiama `open_browser_pane` con un URL
- **THEN** il layout ha le stesse pane con le stesse dimensioni
- **AND** la finestra della topic è minimizzata con una scheda su quell'URL

#### Scenario: un link con la scheda già in tab
- **GIVEN** una scheda della topic già aperta come tab
- **WHEN** l'agente apre un altro URL sullo stesso contesto
- **THEN** la tab naviga e nessuna finestra compare

### Requirement: TOPIC-BROWSER-05 — In condivisione il viewport lo decide chi usa la pagina

Quando più client mostrano lo stesso contesto browser, il server SHALL applicare le
dimensioni del viewport solo dal client che ha mandato l'ultimo input alla pagina
(puntatore, tastiera o rotella). In assenza di input, SHALL valere il primo client
connesso. Un client che si connette senza interagire NON SHALL cambiare il viewport.

Usare il dispositivo è usare la pagina che mostra. Su un client web (iPad,
telefono, un altro browser) un tocco, un tasto o la rotella ovunque in Topics
SHALL rivendicare il viewport per le pane di quel contesto che sono sullo
schermo, una sola volta per contesto e per gesto. Una pane aperta o riportata
sullo schermo entro 5 s da un gesto su quel dispositivo SHALL rivendicarlo appena
il suo socket è aperto. Una pane che si (ri)connette senza un gesto recente su
quel dispositivo NON SHALL cambiarlo. Il guscio desktop, che ospita le sue pagine
nativamente, se le riprende solo con un input alla sua pagina (NATIVE-HOST-04).

Una pagina che il Mac ospita fa eccezione dal 14/10: ogni dispositivo la impagina
alla sua misura e il Mac tiene la sua (BROWSER-DOM-LAYOUT-01). Questo requisito
vale lì solo per il dispositivo che sceglie «Misura: del Mac» (BROWSER-DOM-LAYOUT-04),
e resta com'è per la sessione del Chromium del server.

Un client il cui contenitore ha dimensioni diverse dal viewport SHALL mostrare la
pagina in scala, centrata, su un fondo del tema, e NON SHALL lasciarla in alto a
sinistra su bianco. La resa DOM SHALL applicare anche i cambi di viewport a sessione
avviata (rrweb ViewportResize), non solo quello iniziale.

#### Scenario: un telefono che guarda non rimpicciolisce il Mac
- **GIVEN** un contesto condiviso usato dal Mac a 1280×800
- **WHEN** un telefono si connette allo stesso contesto con un contenitore da 390×700 e non tocca la pagina
- **THEN** il viewport del contesto resta 1280×800
- **AND** il telefono vede la pagina in scala, centrata

#### Scenario: chi tocca guida
- **GIVEN** lo stesso contesto
- **WHEN** l'utente del telefono fa scorrere la pagina
- **THEN** il viewport passa alle dimensioni del telefono
- **AND** il Mac vede la pagina in scala e centrata, e non su bianco in alto a sinistra

#### Scenario: aprire la pagina sull'iPad la impagina sull'iPad
- **GIVEN** una pagina ospitata dal Mac, impaginata al suo pannello
- **WHEN** l'utente apre quella pagina sull'iPad con un tocco, o tocca Topics sull'iPad con la pagina sullo schermo, senza toccare la pagina
- **THEN** il viewport passa alle dimensioni della pane dell'iPad
- **AND** una pane dell'iPad che si riconnette più di 5 s dopo l'ultimo gesto non lo cambia

### Requirement: BROWSER-BACK-01 — A framed page SHALL follow the pane's address, so ‹ and › move the page

On the web, a browser pane whose site can be framed shows the page in a hosted
`<iframe>` that is never moved in the DOM. Every address the pane reaches after
the first one (an address typed in the tab's sheet, the sheet's ‹ and ›) SHALL
reach that frame as a navigation of the frame itself, and SHALL NOT add an entry
to the app's session history (the browser's Back and the app's /task/ permalinks
live there). A remount that hands back the address the frame already shows (a
cross-group move) SHALL NOT reload it.

A link clicked inside the framed page is history the server-side browser never
sees. The tab's ‹ SHALL first undo those in-page steps, showing the page the link
left, and › SHALL redo them; only past them SHALL ‹ and › move the server's
history.

Until 04/10/2026 the frame's address was written only when the frame was
created: the tab's label followed every navigation and the frame kept showing
the first page, so ‹ looked dead.

#### Scenario: back and forward on a framed page
- **GIVEN** a web browser pane on a framable site, showing page one, then page two typed in the tab's sheet
- **THEN** the frame SHALL show page two
- **WHEN** ‹ is pressed in the tab's sheet
- **THEN** the frame SHALL show page one, and › SHALL bring page two back, in the same frame
- **AND** the app's `history.length` SHALL be the same as before page two was typed

#### Scenario: back after a link inside the framed page
- **GIVEN** a framed page two, reached by an address typed in the tab's sheet
- **WHEN** a link inside the page takes the frame to page three, and ‹ is pressed in the tab's sheet
- **THEN** the frame SHALL show page two and the server's history SHALL NOT be asked to move
- **AND** › SHALL show page three again, and ‹ pressed past page two SHALL move the server's history

### Requirement: BROWSER-BACK-02 — The ‹ of a native pane SHALL be enabled whenever there is history behind the page

On the desktop app the ‹ and › of a browser pane (tab sheet and context menu)
SHALL be enabled exactly when the view's history has an entry behind, and ahead
of, the current one. Their state SHALL be refreshed when a load settles AND
whenever the pane's address changes: a link that loads within one drain of the
shell's coalesced state, or a same-document navigation, makes no loading edge.

On Windows, where WebView2 exposes no history list, the shell SHALL send
WebView2's own `CanGoBack` / `CanGoForward` with the empty list, and the client
SHALL read the arrows from them.

#### Scenario: a link that loads at once
- **GIVEN** a native pane on page A with nothing behind it, ‹ disabled
- **WHEN** a link inside the page takes it to page B and the shell reports B already loaded
- **THEN** ‹ SHALL be enabled

#### Scenario: Windows
- **GIVEN** a native pane on Windows with history behind the page
- **THEN** the shell SHALL report `canGoBack: true` and ‹ SHALL be enabled

### Requirement: BROWSER-DOM-NAV-EDGE-01 — An edge swipe SHALL move the hosted page's history

In the DOM mirror, a touch that starts within 20 px of the viewer's left or
right edge and moves horizontally by more than 8 px and at least twice its vertical distance SHALL
be treated as a history gesture. Once a vertical-dominant movement exceeds 8 px,
the gesture SHALL remain a scroll even if later movement becomes horizontal-dominant.
The left edge goes back and the right edge
goes forward. The threshold is the smaller of 30% of the viewer width and
120 px. Before release, the mirror SHALL not scroll and the host SHALL receive
no scroll input; the arrow follows the finger and fills at the threshold. On
release at or above the threshold, the matching history action SHALL reach the
host once. Below the threshold, no action is sent. A gesture from the center,
a vertical gesture, element selection, or an active agent SHALL not navigate.

#### Scenario: swipe back and forward from the viewer edges
- **WHEN** a horizontal swipe from the left edge passes the threshold and is released
- **THEN** the host receives one `back` action
- **WHEN** the same gesture starts at the right edge
- **THEN** the host receives one `forward` action

#### Scenario: a center swipe still scrolls the page
- **WHEN** the viewer swipes horizontally from the center
- **THEN** the page scrolls as before, and the host receives no history action

#### Scenario: vertical movement commits an edge gesture to scrolling
- **WHEN** an edge touch moves vertically by more than 8 px before moving horizontally
- **THEN** the host receives scroll input, and no history action is sent

### Requirement: BROWSER-STREAM-HISTORY-01 — In streaming ‹ e › si accendono solo se c'è dove andare

La pane browser in streaming (pagina nel Chromium del server) SHALL abilitare la freccia
indietro solo quando la cronologia della pagina ha una voce prima di quella corrente, e la
freccia avanti solo quando ne ha una dopo. Il server SHALL leggerlo dalla cronologia della
scheda (CDP `Page.getNavigationHistory`: indietro se `currentIndex > 0`, avanti se
`currentIndex < entries.length - 1`) e SHALL pubblicarlo nel messaggio `nav` che già manda
alla pane: con `phase: 'response'` a ogni caricamento, con `phase: 'history'` a ogni
navigazione senza caricamento (stesso documento: pushState, frammento), e nella risposta
di `GET /api/browsers/:id` per una pane che si ricollega. Su una pagina che la pane non mostra
(`about:blank`, la pagina d'errore di Chromium) il server SHALL pubblicare i due valori con
l'indirizzo vuoto, che la pane legge come «tieni il tuo».

Un messaggio senza i due valori (server di versione precedente, lettura fallita) NON SHALL
spegnere una freccia: la pane SHALL tenere ciò che sapeva, e una pane che non li ha mai
ricevuti SHALL lasciare entrambe le frecce abilitate, come prima.

#### Scenario: la prima pagina non ha un indietro
- **GIVEN** una pane in streaming appena aperta su una pagina
- **WHEN** il server annuncia il caricamento con `canGoBack: false` e `canGoForward: false`
- **THEN** nel foglio della tab ‹ e › sono disabilitati

#### Scenario: una navigazione nello stesso documento accende l'indietro
- **GIVEN** la stessa pane, con ‹ disabilitato
- **WHEN** il server manda `nav` con `phase: 'history'`, un nuovo indirizzo e `canGoBack: true`
- **THEN** ‹ si abilita e › resta disabilitato
- **AND** l'indirizzo della pane è quello nuovo

#### Scenario: una navigazione fallita accende l'indietro anche sulla pagina d'errore
- **GIVEN** una pane in streaming su una pagina con una voce avanti
- **WHEN** la pagina del server finisce su un indirizzo che la pane non mostra (la pagina
  d'errore di Chromium dopo una navigazione fallita, `about:blank`)
- **THEN** il server manda comunque `nav` con `phase: 'history'`, l'indirizzo vuoto e i due valori
- **AND** ‹ si abilita, › si spegne, e la pane tiene il proprio indirizzo

#### Scenario: un server che non manda i valori lascia le frecce come oggi
- **GIVEN** una pane in streaming collegata a un server che non conosce i due valori
- **WHEN** arriva il caricamento senza `canGoBack` né `canGoForward`
- **THEN** ‹ e › restano abilitati

### Requirement: BROWSER-REAP-01 — The idle reaper SHALL NOT close a browser that is launching or building a context

The headless browser is reaped once it has no context and has been idle past its
timeout. A browser that is still launching, or that a context is being created on,
is in use: reaping it leaves the pane on "Target page, context or browser has been
closed" at every retry. Measured 13/10 on the live server under memory pressure:
launched 12:32:17, reaped 12:32:35 as "idle 21min".

#### Scenario: a slow context creation survives the reaper
- **GIVEN** the browser was last used 21 minutes ago
- **WHEN** a pane asks for its context and the creation is still running at the reaper's tick
- **THEN** the browser stays up and the pane gets its page

#### Scenario: an idle browser with nothing on it is still reaped
- **GIVEN** no context, no creation and no launch in progress, idle past the timeout
- **THEN** the reaper closes it, and the next use relaunches it

### Requirement: BROWSER-DOM-RES-01 — The DOM mirror SHALL show resources the viewer cannot reach

The mirror rebuilds the page in the viewer's browser, so the viewer fetches its
images. A resource on a host only the Mac resolves (loopback, private ranges,
`.local`) SHALL be served through `/api/browser/resource`, fetched by the page's
own context with its cookies. Public resources SHALL load directly. Measured 13/10
from the iPad on `http://localhost:3535`: no image in the mirror.

A routed resource URL SHALL carry a token bound to its context, and the route
SHALL answer 404, fetching nothing, to a missing token or one minted for another
context.

#### Scenario: a local page's images on another device
- **GIVEN** the shared pane shows a page at `http://localhost:3535` with protected images
- **WHEN** the iPad watches it through the DOM mirror
- **THEN** every image arrives through the proxy with the page's session, and none is fetched from the iPad's own `localhost`

#### Scenario: a public image is not routed through the Mac
- **GIVEN** an `<img>` on `https://cdn.example.com`
- **THEN** the mirror keeps its URL as it is

#### Scenario: a resource URL works only for its own context
- **GIVEN** a resource URL minted for context A
- **WHEN** it is requested for context B, or without its token
- **THEN** the route SHALL answer 404 and fetch nothing

### Requirement: BROWSER-DOM-TAP-01 — One tap on the DOM mirror SHALL be one click on the page

On a touch screen the engine follows `touchend` with a synthesized mousedown and
click for the same tap. The mirror SHALL relay that gesture once. Measured 13/10
from the iPad: every tap reached the shared page twice, so a menu opened and
closed at once and actions on the shared browser "did not work".

#### Scenario: a tap on the iPad
- **WHEN** the user taps the mirror once
- **THEN** the remote page receives exactly one click at that point

### Requirement: NATIVE-HOST-01 — A live native pane SHALL be the source of its context's mirror

When the Mac's native pane of a context declares itself host, a viewer on another
device SHALL mirror that pane's own page, rebuilt from its DOM (rrweb), and the
server SHALL NOT create a Chromium context for it. Before, a second device pulled
the Mac off its WKWebView onto the server's Chromium, and the Mac was slow while
the iPad watched (13/10).

#### Scenario: the iPad opens a context the Mac has open
- **GIVEN** the Mac's native pane hosts the context
- **WHEN** the iPad opens it
- **THEN** it shows the Mac's page and address, and no Chromium context exists for it

#### Scenario: the Mac's pane goes away
- **WHEN** the host's socket closes and no host is back within 8 seconds
- **THEN** the server's Chromium takes over at the page the host was on

### Requirement: NATIVE-HOST-02 — A viewer's input SHALL reach the host once

#### Scenario: a click on the mirror
- **WHEN** the viewer clicks or taps the mirror once
- **THEN** the Mac's pane receives one `host_input` click at the page coordinates
- **AND** it runs in the page without taking the Mac's key focus

### Requirement: NATIVE-HOST-03 — The Mac SHALL stay native while another device watches

#### Scenario: auto mode with a viewer
- **GIVEN** a pane in 'auto' on a server that accepted its host declaration
- **WHEN** another device starts watching the context
- **THEN** the pane stays on its native WKWebView instead of joining the shared session

### Requirement: NATIVE-HOST-04 — A hosted page SHALL take the size of the device using it

TOPIC-BROWSER-05 on a page the Mac hosts: the viewport belongs to whoever uses
the page. Before, an iPad that used a page hosted by the Mac got the Mac's
layout scaled down and letterboxed, and its own `resize` was dropped (13/10).
The Mac's pane lays the page out at the iPad's size in CSS px, scaled into its
slot with WKWebView's page zoom when it does not fit, and the iPad's mirror shows
it 1:1.

Since 14/10 this holds for a device that chose «Size: the Mac» in its tab's
sheet (BROWSER-DOM-LAYOUT-04), and for the desktop shell's own mirror. Every
other device lays the page out on its own and never resizes the Mac
(BROWSER-DOM-LAYOUT-01).

#### Scenario: the iPad uses a page the Mac hosts
- **GIVEN** the Mac's pane hosts the context and the iPad watches it, with «Size: the Mac»
- **WHEN** the iPad taps the mirror
- **THEN** the host receives the tap, then `host_viewport` with the iPad pane's size
- **AND** the size counts even if the iPad sent it before the Mac hosted the page, or while the host was away
- **AND** once the page is laid out at that size, give or take 2 px or a few px shorter, the iPad's mirror shows it at scale 1 from the top

#### Scenario: a Mac slot smaller than the iPad
- **WHEN** the Mac's slot for the page is smaller than the iPad's pane, down to a tenth of the window
- **THEN** the page is laid out exactly as wide as the iPad's pane, and never taller than it

#### Scenario: watching is not using
- **WHEN** a device only watches, or resizes while only watching
- **THEN** the host receives no `host_viewport`

#### Scenario: the Mac takes the page back
- **WHEN** the Mac's user uses the page in its own pane (a trusted pointer, key or wheel event, or the zoom), the device using it leaves, or no pane of that device shows the page any more
- **THEN** the host receives `host_viewport` without a size and lays the page out at its own slot again
- **AND** the server hears of every use of the Mac, so a size still on its way does not land after it
- **AND** a device whose pane comes back on screen has the page at its size again, if nobody used the page meanwhile
- **AND** input in a frame of the same origin is a use of the page too (an editor in an iframe), a frame added or navigated after the page loaded included; input in a frame of another origin is not seen by the page, which is the known limit

#### Scenario: the Mac's socket blips
- **WHEN** the host comes back after its socket dropped
- **THEN** it is told the current size of the device that was using the page
- **AND** not if the Mac's user used the page while the socket was down

#### Scenario: the on-screen keyboard
- **WHEN** the on-screen keyboard takes height from the pane of the device using the page
- **THEN** the device does not report the shorter height, and the page is not laid out again

### Requirement: NATIVE-HOST-05 — A page of any size SHALL reach the viewer in pieces, and the socket SHALL stay open

A hosted page's first snapshot often weighs 2 to 5 MB, and the socket that
carries it also carries the agent's operations: a single frame over the server's
ceiling closed it with 1006, and the viewer never saw the page. The host SHALL
drain its queue in pieces of at most 192 KiB of UTF-8 text, the server SHALL put
them back together and relay the full snapshot to each viewer in frames under
512 KiB, and every mirror frame over 1 KiB SHALL leave compressed. The ceiling
on what the server accepts SHALL be explicit, 1 MiB, in one module that the
server and its tests both import; a socket closed for going past it SHALL leave
a readable line in the log.

#### Scenario: a 4.8 MB first snapshot
- **GIVEN** a host whose first drain is 4.8 MB
- **WHEN** it reaches the server and a viewer is attached
- **THEN** after 2 seconds both sockets are still open
- **AND** the viewer rebuilds the same full snapshot, from frames each under 512 KiB and compressed

### Requirement: NATIVE-HOST-06 — A viewer reconnecting after server restart SHALL wait for its native host

A viewer whose last `render_mode` named a native host SHALL identify that fact
when it reconnects. On a fresh server process, the server SHALL wait at most 10
seconds for the host before allowing that viewer to start Chromium. During the
wait it SHALL retain the last `set_render`, `resize`, and navigation request,
and SHALL drop input and focus queries aimed at the stale page. Stream and
watching state still apply, but resuming the stream SHALL not start Chromium.
After a host declaration, the retained frames SHALL use the host mirror route.
If no host returns, they SHALL be applied once on the ordinary server path.
Clients without the host hint and contexts hosted earlier in the same process
keep their existing behavior.

#### Scenario: the host returns during the boot wait
- **GIVEN** a viewer reconnects with the native host hint to a context unseen by the new server process
- **WHEN** it sends render mode, size, and navigation frames, then the host declares within 10 seconds
- **THEN** no screencast, DOM injection, viewport resize, or Chromium navigation starts during the wait
- **AND** the viewer is attached to the mirror and the retained size and navigation reach the host

#### Scenario: the host does not return
- **GIVEN** a viewer reconnects with the native host hint and no host declares within 10 seconds
- **THEN** its stream starts once when active and its latest render mode, size, and navigation request are applied once
- **AND** input and focus queries sent during the wait are not replayed

### Requirement: NATIVE-HOST-07 — A registered native host SHALL prove its JavaScript is alive

While at least one native executor is registered, the server SHALL send an
application `host_ping` every 5 seconds. The native pane SHALL answer
`host_pong`. After a socket has answered at least once, 15 seconds without a
further answer SHALL withdraw the host, notify its viewers, and close the socket
with code 1001 so the pane reconnects. Executors that never answered remain on
the existing 90-second WebSocket protocol timeout for compatibility. The
90-second browser-socket reaper SHALL also withdraw a registered host.

#### Scenario: the native pane's JavaScript stops responding
- **GIVEN** a registered executor has answered a `host_ping`
- **WHEN** it sends no `host_pong` for 15 seconds
- **THEN** viewers receive `host_away` and see that the Mac is not responding
- **AND** the host is withdrawn and its socket closes with code 1001
- **AND** the server fallback takes over after the existing grace period

#### Scenario: a pane running older client code
- **GIVEN** a registered executor that never answers application pings
- **WHEN** 15 seconds pass
- **THEN** it remains registered until the existing 90-second protocol timeout

### Requirement: NATIVE-HOST-08 — A returning host SHALL keep a navigation made during fallback

When the server's Chromium has taken over after the host fallback grace period,
the server SHALL capture its current URL before destroying that context when the
host returns. If the URL is HTTP or HTTPS and differs from the returning host's
reported page, the server SHALL send `host_nav` to the host and a navigation
message to viewers. Other schemes and equal URLs SHALL not be forwarded.

#### Scenario: a viewer navigates while the host is away
- **GIVEN** Chromium has taken over the context and a viewer navigates to a new HTTP or HTTPS URL
- **WHEN** the native host returns on a different URL
- **THEN** the host receives `host_nav` for the URL Chromium was on, read before Chromium is destroyed
- **AND** viewers receive that navigation

### Requirement: BROWSER-DOM-LAYOUT-01 — Each device SHALL lay a page the Mac hosts out at its own size, and the Mac SHALL keep its own

Il 14/10, dopo #313: «l'ultimo browser che attivo fa ridimensionare alla sua
dimensione l'altro». Usare la pagina dall'iPad la reimpaginava sul Mac alla
misura dell'iPad (NATIVE-HOST-04), e il Mac la vedeva rimpicciolita. Attilio ha
scelto «ognuno la sua misura»: la pagina vera resta del Mac, e l'iPad ne
impagina la copia DOM alla sua misura, media query comprese. Tra i due passa il
contenuto, non i pixel.

#### Scenario: the iPad uses a page the Mac hosts
- **GIVEN** the Mac's pane hosts the page at 1200 px, with a breakpoint at 1100 px, and the iPad's pane is narrower
- **WHEN** the iPad taps and swipes its mirror
- **THEN** the host receives no `host_viewport` with a size, and the Mac's page stays 1200 px wide
- **AND** the mirror is laid out as wide as the iPad's pane, at scale 1, and shows the narrow variant of the page's CSS while the Mac shows the wide one

#### Scenario: the desktop shell
- **WHEN** the desktop shell shows a page another device hosts
- **THEN** it shows that page's own layout (TOPIC-BROWSER-05): its mirror cannot always be read, and a mirror with its own layout has to be

### Requirement: BROWSER-DOM-LAYOUT-02 — A tap on a mirror with its own layout SHALL reach the element it landed on

#### Scenario: an element the two layouts put in different places
- **WHEN** the iPad taps a card that sits in another column on the Mac
- **THEN** the Mac's card gets the click, at the same point of its box
- **AND** what the Mac has at the tap's coordinates does not

#### Scenario: a control only the narrow layout shows
- **GIVEN** a menu button the Mac's layout hides
- **WHEN** the iPad taps it
- **THEN** its handler runs on the Mac, and what it changed comes back to the iPad's mirror

### Requirement: BROWSER-DOM-LAYOUT-03 — A scroll SHALL keep the same content at the reading line on both sides

The reading line is a quarter down what scrolled (half when that axis does not
scroll), past fixed and sticky boxes. A scroll names the element there, by the
recorder's id, and the point of it on the line; the other side scrolls to put
that point on its own line.

#### Scenario: a swipe on the iPad
- **WHEN** the iPad swipes its mirror past content the two layouts lay out at different heights
- **THEN** the same row is at the reading line of the Mac, give or take 2 px, though the two scroll positions are hundreds of pixels apart
- **AND** the mirror does not move once the gesture and its fling have ended

#### Scenario: a scroll on the Mac
- **WHEN** the Mac's page scrolls a row to its reading line
- **THEN** the iPad's mirror brings the same row to its own, give or take 2 px

#### Scenario: the start and the end of the page
- **WHEN** one side is at the top of what scrolls
- **THEN** the other side is at its top, whatever each has at its reading line
- **WHEN** one side reaches the end of what scrolls
- **THEN** the other side shows the same row at its reading line, not its own end: a page twice as long there would jump to its end and back as this one reached the end of a short range and left it

#### Scenario: a box that scrolls on its own
- **GIVEN** a strip that scrolls sideways on both sides, and a side panel only one side's layout shows
- **WHEN** one side scrolls the side panel, then the strip
- **THEN** the other side's page does not move at all
- **AND** its strip scrolls sideways to the same thumbnail at its reading line
- **AND** only the page, or the box under the middle of the window, hands its place to another box when it cannot scroll on the other side: along the reading axis, vertical first, to the nearest box around the element that scrolls that way, or else the page; never across a fixed or sticky box, never to a box or a page whose overflow is hidden; and then by content alone

### Requirement: BROWSER-DOM-LAYOUT-04 — Each device SHALL be able to go back to the Mac's page at its size

Some pages lay themselves out with scripts, for one width, and a copy laid out
at another can look wrong: for those the old behaviour is a switch away.

#### Scenario: the switch
- **GIVEN** a pane showing a page the Mac hosts
- **WHEN** the user picks «Size: the Mac» in the Session level of the tab's sheet
- **THEN** the mirror shows the Mac's page scaled, and using it lays the Mac's page out at this pane's size (NATIVE-HOST-04)
- **WHEN** the user picks «Size: this screen» again
- **THEN** the Mac's page goes back to its own size at once, and the mirror to its own layout
- **AND** the choice belongs to the device and survives a reload

### Requirement: BROWSER-DOM-LIVE-01 — A change SHALL reach the DOM mirror on the frame after it arrives

The live replayer used to schedule every event against the first one it was
given, so whatever that first event took to arrive was added to every event
after it. Measured 13/10: a tap on the iPad answered seconds late on Darkroom,
and a viewer rebuilt from a buffered snapshot would trail by as long as the
recording had been running.

#### Scenario: a mirror rebuilt from an old snapshot
- **GIVEN** a viewer whose mirror was rebuilt from a snapshot recorded long ago
- **WHEN** the source records a change now
- **THEN** the viewer shows it within a second and a half

### Requirement: BROWSER-DOM-SCROLL-01 — A scroll SHALL move the DOM mirror on the device that makes it

#### Scenario: wheel or swipe on the mirror
- **WHEN** the user scrolls the mirror with a wheel or a finger
- **THEN** the mirror scrolls at once on that device, before the source answers
- **AND** the source is asked to follow: to the place the mirror reached when the mirror moved (BROWSER-DOM-SCROLL-02), by the same distance in its own CSS pixels when it could not
- **AND** a released swipe carries on and slows down, as a native scroll does
- **AND** once the gesture ends, the mirror settles where the source ended up

### Requirement: BROWSER-DOM-SCROLL-02 — A scroll on the mirror SHALL land on the same pixel of the source, and the mirror SHALL NOT jump when it ends

Misurato il 14/10 dopo «durante gli scroll da iPad li faccio e poi si
riposiziona da solo», con l'host vero del Mac in WebKit. Mirror e Mac
rifacevano ciascuno la distanza, e WebKit tiene i pixel interi: 2,7 px a
fotogramma diventavano 2 sul mirror e 10 su 10,8 sul Mac, che somma a lotti di
60 ms. 600 ms dopo il gesto il mirror saltava dov'era arrivato il Mac: 31 px su
162. Una pagina con `scroll-behavior: smooth` faceva ripartire l'animazione a
ogni lotto (50 px di scarto), e un Mac più lento dell'inoltro rigiocava lo swipe
lotto per lotto: il mirror tornava indietro e lo rifaceva per 1,4 s.

#### Scenario: a swipe in fractions of a pixel
- **WHEN** the user swipes the mirror by fractions of a pixel a frame
- **THEN** the mirror moves the whole distance
- **AND** the source ends on the same pixel as the mirror, for the page and for an element scrolling inside it
- **AND** the mirror does not move once the gesture and its fling have ended

#### Scenario: a source that scrolls smoothly, or answers late
- **GIVEN** a source page with `scroll-behavior: smooth`, hosted by a Mac whose every call to the page takes 150 ms
- **WHEN** the user swipes the mirror with a finger and lets it fling
- **THEN** the source ends where the mirror ended
- **AND** the mirror does not go back to follow the source

#### Scenario: a source that keeps the wheel
- **GIVEN** a source page that takes the wheel for itself and does not scroll
- **WHEN** the user scrolls the mirror
- **THEN** the mirror goes back to where the source is

### Requirement: BROWSER-DOM-LAZY-01 — A lazy image SHALL load in the DOM mirror only as it nears the view

The mirror is a sandboxed document without scripts, and HTML turns lazy loading
off where scripting is off, so a viewer fetched every image a page marked lazy
as soon as it opened it. Measured 13/10 on Darkroom: 1049 of its 1056 images
lazy, 568 requests from the iPad through the Mac in a minute.

#### Scenario: a long page of lazy images
- **GIVEN** a source page with a lazy image in view and one far below it
- **WHEN** a viewer rebuilds the page
- **THEN** it fetches the image in view and not the one below
- **AND** it fetches the one below once its own mirror scrolls near it

### Requirement: BROWSER-DOM-IDLE-01 — An idle DOM mirror SHALL ask for no animation frames

rrweb's live replayer asks for a frame on every frame, and every frame asked
for makes the renderer update. Its own pause does nothing once live, so the
mirror's park never stopped it, and a closed mirror kept it running. Measured
13/10 in WebKit: 60 frames a second from a mirror idle for over a second.

#### Scenario: a source page that stopped changing
- **GIVEN** a viewer whose mirror has received nothing for a while
- **THEN** the viewer asks for no animation frames for it
- **WHEN** the source records a change
- **THEN** the viewer shows it within a second and a half

### Requirement: BROWSER-LOAD-01 — A page that does not come SHALL say where it was going and why

Every viewer of a context hears that its page is on its way, with the
destination, a viewer that connects in the middle of the wait included, and
hears the failure in words with a Retry. A second request for the url already
being loaded joins that load instead of starting it over. A pane whose page is
still blank never waits on a generic "starting" spinner. Reported 13/10 from
the iPad: a tab on a dev server of the Mac that took the connection and never
answered sat on "Avvio sessione condivisa…" for as long as anybody looked.

#### Scenario: a restored tab on a local port that takes the connection and never answers
- **GIVEN** a browser tab restored on a loopback url whose server accepts connections and never answers
- **WHEN** a device without the page open natively opens the tab
- **THEN** the pane names the destination while it waits, and counts the seconds once they pass five
- **AND** when the server gives up, the pane says that the port takes the connection but does not answer, with a Retry
- **AND** the pane is no longer on the "starting the shared session" spinner

#### Scenario: the device reloads in the middle of the wait
- **GIVEN** a pane waiting on such a page
- **WHEN** the device reloads the app before the server gives up
- **THEN** the reloaded pane is told the same wait, counted from the first request
- **AND** the failure comes when the first request runs out of time, not a full timeout after the reload

### Requirement: BROWSER-DOM-MASK-01 — Il mirror SHALL mascherare i campi di pagamento e i codici monouso

La copia DOM inviata ai dispositivi SHALL sostituire il valore dei campi il cui
`autocomplete` contiene fra le sue parole `cc-number`, `cc-csc`, `cc-exp`,
`cc-exp-month`, `cc-exp-year` o `one-time-code`, anche dopo un prefisso come
`section-*` o `billing`: nello snapshot iniziale, nei campi aggiunti
alla pagina dopo lo snapshot, nei valori impostati come attributo e in ogni
digitazione. Gli altri campi di testo SHALL conservare il proprio valore.

#### Scenario: il mirror non mostra numeri di carta né codici monouso
- **GIVEN** una pane Mac con campi di testo per il numero carta, il codice CVV e un codice monouso
- **WHEN** il mirror riceve lo snapshot e poi le modifiche a quei campi
- **THEN** i valori di tutti e tre i campi sono mascherati nello snapshot e dopo la digitazione
- **AND** un campo carta montato dopo lo snapshot arriva mascherato anche lui
- **AND** un campo con `autocomplete="billing cc-number"` arriva mascherato come `cc-number`
- **AND** il valore di un campo testo normale resta leggibile nel mirror

### Requirement: NATIVE-HOST-09 — A viewer SHALL identify an unrecorded cross-origin frame

When rrweb cannot read a frame from a different HTTP origin, the viewer SHALL
show a placeholder containing only that frame's host and explain that its
content is used on the Mac. Same-origin frames and frames with absent, invalid,
`about:blank`, or `data:` sources SHALL not receive a placeholder. Activating a
placeholder SHALL show a brief notice and SHALL NOT relay input to the host;
input elsewhere on the page SHALL continue to reach the host.

#### Scenario: the viewer identifies a cross-origin frame without exposing its URL
- **GIVEN** a native host page with a same-origin frame and an unrecorded frame from another origin
- **WHEN** a viewer reconstructs the page
- **THEN** only the unrecorded frame has a placeholder naming its host and saying to use it on the Mac
- **AND** the placeholder does not expose query parameters or tokens
- **WHEN** the viewer activates the placeholder
- **THEN** the viewer shows a brief notice and the host receives no input for that activation
- **AND** a click outside the placeholder still reaches the host

### Requirement: ANTIBOT-01 — Una pane non si presenta mai con una finestra di misura zero

A browser pane SHALL expose `window.outerWidth` and `window.outerHeight` that
are never smaller than the page's own `innerWidth` and `innerHeight`. A child
native web view has no window of its own and reports 0; a page that reads 0
there is told it runs without a window, and the Heray anti-bot of Hetzner
rejects its proof of work in a loop. A plausible value the engine already
reports SHALL be kept as it is.

#### Scenario: a child web view reports a zero window
- **GIVEN** a native pane whose engine answers 0 and 0 to `outerWidth` and `outerHeight`
- **WHEN** a page reads them
- **THEN** it reads the size of the pane's visible area
- **AND** when the pane is resized the values follow

#### Scenario: Hetzner sign-in reaches the login page
- **GIVEN** a pane that opens `https://console.hetzner.com/projects`
- **WHEN** the page redirects to the security check
- **THEN** the pane reaches `accounts.hetzner.com/login` in under 60 s, three times out of three

### Requirement: ANTIBOT-02 — Il Chromium headless del server non si dichiara automatizzato

The server's headless Chromium SHALL start with `navigator.webdriver` false and
a user agent without `HeadlessChrome`, consistent with its `Sec-CH-UA` hints.

#### Scenario: the launch carries the switch and the UA is reduced
- **GIVEN** a Chromium whose version is `156.0.8078.4`
- **WHEN** the server launches it and opens a context
- **THEN** the launch carries `--disable-blink-features=AutomationControlled`
- **AND** the context UA ends in `Chrome/156.0.0.0 Safari/537.36`

### Requirement: BROWSER-CHAT-AGENT-01 — An agent's browser stays in the agent's section

The system SHALL NOT mount a browser pane in the project layout, nor force open a window,
when `open_browser_pane` or a page op comes from a chat an agent opened (sub-agent,
Jarvis channel or scheduled-job chat, dispatched card). The page SHALL load on its own
context, reachable from the agent's chat marker and filed, minimized, in the window of
that chat or of a sub-agent's parent (TOPIC-BROWSER-06). A chat a person opened SHALL keep
mounting its pane as before. Agent browser panes already in a layout SHALL leave the bar
once, without closing the page.

#### Scenario: agent's open puts nothing on Attilio's screen
- **WHEN** a Jarvis channel chat calls open-pane
- **THEN** the answer is `visible:false`, no browser pane appears and no `browser:force-open` is sent
- **AND** a later open-pane from Attilio's chat mounts its pane

### Requirement: POLL-CANCEL-01 — The HTTP fallback poll stops for good after unmount

The HTTP polling loop SHALL NOT schedule another tick once its effect has been cleaned up, even when a `fetchInfo()` call was still in flight at that moment (for example because the WebSocket came back).

#### Scenario: unmount while fetchInfo is in flight
- **GIVEN** a pane in `fallback-http` with a `fetchInfo()` request pending
- **WHEN** the pane unmounts and the request then resolves
- **THEN** no timer is armed and no further fetch starts

### Requirement: SNAPSHOT-URL-01 — The REST screenshot fallback uses the data server origin

The REST screenshot fallback SHALL load the image from `serverHttpBase()` followed by `/api/browsers/...`, never from a relative path, so the pane is not blank under the desktop shell where relative URLs resolve to `tauri://localhost`.

#### Scenario: snapshot src is absolute
- **WHEN** the fallback fetches a screenshot
- **THEN** the image `src` starts with `serverHttpBase()`

### Requirement: BROWSER-STORE-REAP-01 — Level 1 switched off, the reaper removes nothing and asks nothing

When `browserStoreCacheReapEnabled` is `false`, the store reaper SHALL NOT call
`browser_reap_store_caches` nor `browser_reap_data_stores`, and SHALL NOT request
`/api/browsers/data-store-keep-list`, whatever `browserStoreReapEnabled` holds.

#### Scenario: level 1 is off
- **GIVEN** `GET /api/app-settings` answers `browserStoreCacheReapEnabled: false`
- **WHEN** the reaper runs at the start of the desktop app
- **THEN** no Tauri command is invoked and the keep list is never requested

#### Scenario: level 2 left on under a level 1 turned off
- **GIVEN** `browserStoreCacheReapEnabled: false` and `browserStoreReapEnabled: true`
- **WHEN** the reaper runs
- **THEN** nothing is invoked and nothing is requested beyond the settings

### Requirement: BROWSER-STORE-REAP-02 — The age threshold is the setting, inside 7..365 days

The threshold handed to the Tauri command (`maxAgeDays`) SHALL be the stored
`browserStoreReapAfterDays`, the same for both levels. A value outside 7..365
SHALL be brought to the nearest limit, both by `PUT /api/app-settings` when it
is saved and by the reaper before it calls Tauri, and SHALL be rounded to a
whole day (the Tauri commands take an unsigned integer). A value that is not a
number SHALL be refused with a 400.

#### Scenario: the days follow the setting
- **GIVEN** `browserStoreReapAfterDays: 90`
- **WHEN** the reaper runs, at level 1 or at level 2
- **THEN** Tauri receives `maxAgeDays: 90`

#### Scenario: out of range on save
- **WHEN** a PUT writes `browserStoreReapAfterDays: 3`, or `1000`
- **THEN** the stored value is 7, or 365

#### Scenario: a fraction of a day
- **WHEN** a PUT writes `browserStoreReapAfterDays: 14.4`, or the row holds 30.6
- **THEN** the stored value is 14, and Tauri receives `maxAgeDays: 31`

### Requirement: BROWSER-STORE-REAP-03 — Never touched means level 1 on, level 2 off, 60 days

With the three columns NULL (the state every database is in right after the
migration), the reaper SHALL run at level 1 and SHALL hand Tauri
`maxAgeDays: 60`. Level 2 SHALL be on only for an explicit `true`: NULL, a
missing field, `false` and any value that is not the boolean `true` SHALL leave
it off. The reaper SHALL read the setting before it requests the keep list.

#### Scenario: first start after the update
- **GIVEN** `browserStoreCacheReapEnabled`, `browserStoreReapEnabled` and `browserStoreReapAfterDays` are null
- **WHEN** the reaper runs
- **THEN** it requests `/api/app-settings`, then the keep list, then invokes `browser_reap_store_caches` with 60, and never `browser_reap_data_stores`

#### Scenario: a server that does not know the fields
- **GIVEN** the settings object carries none of the three fields
- **WHEN** the reaper runs
- **THEN** it behaves as on first start

### Requirement: BROWSER-STORE-REAP-04 — A setting that did not arrive is not a permission

When `GET /api/app-settings` fails, cannot be reached, or carries no settings
object, the reaper SHALL remove nothing: no keep list request, no Tauri command.
A non-2xx answer SHALL count as a failure even when its body carries settings.

#### Scenario: the server answers 500
- **WHEN** the settings request answers 500
- **THEN** the reaper returns -1 and nothing else is called

#### Scenario: an error status with settings inside
- **WHEN** the settings request answers 500 with `browserStoreReapEnabled: true` in its body
- **THEN** the reaper returns -1 and nothing else is called

### Requirement: BROWSER-STORE-REAP-05 — A read that failed on the server is a failure on the wire

When the server cannot read the settings row (database not open, a busy or
failing SELECT), `GET /api/app-settings` SHALL answer 503 with no `settings`,
never 200 with every field null: null means never touched, which the reaper
reads as level 1 on. `PUT /api/app-settings` SHALL follow the same rule when
its write lands and the read back fails: 503, because the settings panel draws
the PUT answer. The server's own resolvers keep their all-null fallback.

#### Scenario: the SELECT is busy
- **GIVEN** `browserStoreCacheReapEnabled: false` is stored
- **WHEN** the SELECT of `app_settings` throws `SQLITE_BUSY`
- **THEN** the GET answers 503 and the reaper removes nothing

#### Scenario: the write lands, the read back fails
- **GIVEN** `browserStoreReapEnabled: true` and 30 days are stored
- **WHEN** a PUT writes `browserStoreReapEnabled: false` and the SELECT that follows throws
- **THEN** the PUT answers 503 with no `settings`, and the disk holds false and 30

### Requirement: BROWSER-STORE-REAP-06 — The switches show what the reaper reads, and save what was pressed

The panel SHALL draw two switches, the second indented under the first. The
first ("Svuota la cache dei browser chiusi") SHALL be on exactly when level 1
is on (null or `true`) and pressing it SHALL save only
`browserStoreCacheReapEnabled`. The second ("Cancella anche accessi e
cronologia") SHALL be on exactly when `browserStoreReapEnabled` is `true`,
SHALL be disabled while the first is off (still showing what was chosen), and
pressing it SHALL save only `browserStoreReapEnabled`. The days field SHALL show
the resolved days and be disabled while the first is off, and a committed number
of days SHALL be saved clamped to 7..365 and rounded, and not saved when it
equals the stored one. Nothing SHALL be drawn before the stored values are
read. After a save the switches and the field SHALL show the PUT answer, and a
save that failed SHALL show its error line.

#### Scenario: first start
- **GIVEN** the three fields are null
- **WHEN** the rows are drawn
- **THEN** the first switch is on, the second is off and usable, the field shows 60

#### Scenario: level 1 switched off
- **GIVEN** `browserStoreCacheReapEnabled: false`, `browserStoreReapAfterDays: 90`
- **WHEN** the rows are drawn
- **THEN** the first switch is off, the second and the field are disabled, the field shows 90

#### Scenario: pressing a switch writes that switch alone
- **WHEN** the first switch is pressed while the second is on
- **THEN** the PUT body is `{ browserStoreCacheReapEnabled: false }` and nothing else

### Requirement: BROWSER-STORE-REAP-07 — Level 1 empties the cache and never removes a whole store

In `cache` mode the reaper SHALL invoke `browser_reap_store_caches` and only
that command, in every path: when it succeeds, when it throws (an older shell
that does not know it), and when the keep list or the setting fail. It SHALL
NOT fall back to `browser_reap_data_stores` when the new command throws; it
returns -1. On the Rust side `browser_reap_store_caches` SHALL choose the stores
with `stale_store_uuids` (orphan AND idle, floor of 7 days) and SHALL empty only
the types of `CACHE_DATA_TYPE_KEYS`, which SHALL share no key with the identity
types (cookies, localStorage, sessionStorage, indexedDB, webSql) and SHALL name
only known keys. Outside macOS it SHALL return 0 and remove nothing.

#### Scenario: an older shell
- **GIVEN** level 1 and a shell that has no `browser_reap_store_caches`
- **WHEN** the reaper runs and the invoke fails
- **THEN** the reaper returns -1 and `browser_reap_data_stores` is never invoked

#### Scenario: the cache list
- **WHEN** the Rust unit test reads `CACHE_DATA_TYPE_KEYS`
- **THEN** it is not empty, it contains no identity key, and every key is a known data type key

### Requirement: BROWSER-STORE-REAP-08 — Level 2 removes the whole store, only on an explicit true over level 1

In `all` mode (level 1 on AND `browserStoreReapEnabled === true`) the reaper
SHALL invoke `browser_reap_data_stores` and only that command. The server SHALL
store and return both switches, true and false, each independently of the other.

#### Scenario: both on
- **GIVEN** `browserStoreCacheReapEnabled: true` and `browserStoreReapEnabled: true`
- **WHEN** the reaper runs
- **THEN** Tauri receives `browser_reap_data_stores` with the keep list and the days, and `browser_reap_store_caches` is never invoked

#### Scenario: the two columns are independent
- **WHEN** a PUT writes `browserStoreReapEnabled: true` on a row where level 1 was never touched
- **THEN** the answer carries `browserStoreReapEnabled: true` and `browserStoreCacheReapEnabled: null`

### Requirement: BROWSER-STORE-REAP-09 — The keep list goes only to a two-level client, and an empty list or an unreadable age removes nothing

`GET /api/browsers/data-store-keep-list` SHALL answer the list only to a request
that carries `levels=2`, which only the two-level client sends. Without it the
request SHALL go on to `GET /api/browsers/:id` and get the 404
`{"error":"Browser context not found"}` that a desktop shell up to 2.3.23 has
always got: that shell brings its own client, which reads no setting, removes
whole stores on a 200 and removes nothing on a 404. The reaper SHALL ask with
`levels=2`. A keep list with no id SHALL remove nothing: the reaper returns -1
before any Tauri command, and `stale_store_uuids` SHALL pick no store for an
empty `keep_ids`. A store whose age cannot be read (its folder, the listing of
its children, or one child) SHALL NOT be picked.

#### Scenario: an old client
- **WHEN** the keep list is asked without `levels=2` (bare, `levels=1`, `levels=`, `level=2`)
- **THEN** the answer is 404 `{"error":"Browser context not found"}` and no warning is written

#### Scenario: an empty list
- **GIVEN** level 1, or level 1 and level 2, on
- **WHEN** the keep list answers `[]`, or only ids that are empty or not strings
- **THEN** the reaper returns -1 and no Tauri command is invoked

#### Scenario: the Rust selection
- **WHEN** `stale_store_uuids` gets an empty keep list, or a store whose children cannot be listed
- **THEN** it picks no store, at any age

### Requirement: BROWSER-FIND-02 — ⌘F e ⌘G arrivano alla barra anche dall'interno della pagina, e solo sulla pane a fuoco

Con il cursore dentro la pagina di una pane browser nativa, ⌘F, ⌘G e ⇧⌘G
SHALL arrivare al gestore dell'app (accordi inoltrati dalla shell:
`app_chord_dispatch_js` su Mac, `chords.rs` su Windows, tabella generata da
`shared/shortcuts.ts`).

Sul Mac NON SHALL arrivare alla pagina: il monitor NSEvent scarta l'evento
(`lib.rs:9014`). Su Windows il motore non lo permette: `SetHandled(true)` toglie
solo l'azione di WebView2, e la pagina riceve comunque il keydown
(`chords_win.rs:17-24`, `chords.rs:59-62`). Lì una pagina con una sua ricerca su
Ctrl+F (Google Docs) la apre insieme alla nostra barra, e la spec non promette
il contrario.

Aperta così, la barra SHALL prendere la tastiera del sistema (FIND-02,
`releaseNativeFocus`): le lettere scritte dopo ⌘F SHALL finire nel campo della
barra e non nella pagina.

⌘F SHALL aprire la barra della sola pane a fuoco (FIND-02). Il listener di
tasti di `TauriBrowserPanelInner` NON SHALL più aprire la barra: oggi la apre
in ogni pane browser montata, perché non guarda il fuoco.

Il motore SHALL restare quello di BROWSER-FIND-01: `window.find` via
`browser_exec_js` e il conteggio su `innerText` via `browser_eval_js`
(`useTauriBrowser.ts:1716-1751`).

#### Scenario: due browser aperti
- **GIVEN** due pane browser montate, la seconda a fuoco
- **WHEN** premo ⌘F
- **THEN** solo la seconda ha la barra aperta

#### Scenario: accordo inoltrato (test Rust)
- **WHEN** `app_chord_dispatch_js(cmd=true, ctrl=false, shift=false, alt=false, "f", 3)`
- **THEN** il risultato è `Some(..)` con `key:'f'` e `metaKey:true`
- **AND** `decide` di `chords.rs` su Ctrl+F è `Forward { swallow: true, .. }`

#### Scenario: le lettere vanno nella barra (a mano, sull'app costruita, Mac e Windows)
- **GIVEN** una pane browser nativa con il cursore in un campo della pagina
- **WHEN** premo ⌘F (Ctrl+F su Windows) e scrivo «abc»
- **THEN** «abc» è nel campo della barra
- **AND** il campo della pagina non ha ricevuto «abc»

### Requirement: BROWSER-FIND-03 — Su Windows c'è una barra sola, la nostra

Su Windows, con il cursore in una pane browser, Ctrl+F SHALL aprire la nostra
barra e NON SHALL aprire la barra di ricerca di WebView2 (l'accordo inoltrato è
`SetHandled(true)`, `chords_win.rs`). Con il cursore nell'interfaccia dell'app,
Ctrl+F NON SHALL aprire la barra di WebView2 sopra l'interfaccia.

#### Scenario: Ctrl+F nella pagina su Windows (a mano, sull'app costruita)
- **GIVEN** l'app su Windows con una pane browser su una pagina con testo, cursore nella pagina
- **WHEN** premo Ctrl+F
- **THEN** si apre la nostra barra sopra la pane
- **AND** la barra di WebView2 non compare

### Requirement: BROWSER-FIND-04 — Il browser condiviso si cerca nella copia della pagina; solo l'immagine non si cerca

La pane browser che arriva dal server (`RemoteBrowserPanelStreaming`) SHALL
registrare un cercatore. Vale sul client web, sul telefono e anche sulla pane
del Mac quando è fissata su «condivisa» o è in «auto» con un altro dispositivo
che la guarda (`RemoteBrowserPanel.tsx:211-218,236`).

Nel modo `dom`, che è il default (`hooks/useRemoteBrowser.ts:277-282`), il
cercatore SHALL cercare nel DOM ricostruito da rrweb nell'iframe dello stesso
dominio (`DomCoBrowse.tsx`) con `lib/domFind.ts`, senza chiedere niente al
server. SHALL evidenziare nel registro `CSS.highlights` del documento
dell'iframe e SHALL rifare la ricerca quando rrweb applica mutazioni, al più
ogni 120 ms.

Nel modo `video` ⌘F SHALL aprire la barra con il campo disattivo e la frase
«Qui la pagina è un'immagine: la ricerca non c'è» / «This page is an image
here: find isn't available». In nessuno dei due modi ⌘F SHALL aprire la
ricerca nei progetti.

#### Scenario: client web, modo dom
- **GIVEN** il client web con una pane browser condivisa a fuoco in modo `dom`, su una pagina che contiene «Prezzi» due volte
- **WHEN** premo ⌘F e cerco «prezzi»
- **THEN** il contatore dice «0 di 2», e dopo Invio «1 di 2» con la parola evidenziata nella pane

#### Scenario: modo video
- **GIVEN** una pane browser condivisa in modo `video`
- **WHEN** premo ⌘F
- **THEN** la barra è aperta, il campo è disattivo e dice che lì la ricerca non c'è

### Requirement: NATIVEPARK-01 — Il parcheggio di una vista nativa e' un chiavistello, non un messaggio

Quando la pane di una vista nativa riceve un rettangolo NULLO, perche' la sua
cella e' stata collassata, perche' la sua tab non e' attiva, o perche' un
trascinamento e' in corso, la vista SHALL essere parcheggiata fuori schermo
conservando l'ULTIMA misura reale: cosi' la pagina non ricollassa la propria
impaginazione e resta leggibile e fotografabile da un agente. Nello stesso gesto
il rettangolo di riserva SHALL essere DIMENTICATO. Il parcheggio e' un
CHIAVISTELLO che resta chiuso, non un comando inviato una volta.

Finche' il chiavistello e' chiuso, NESSUN percorso che ridisegna i bounds SHALL
riportare la vista a schermo. Le vie vanno nominate tutte e cinque, perche'
nessuna di loro passa dal segnaposto della pane e ognuna era una via di ritorno:
lo scongelamento alla chiusura di un pannello sovrapposto, il cambio di
dispositivo emulato, il riconcilio della modalita' riletta dal ramo UA della
pagina, il ridimensionamento responsive, e la stretta di mano di una ricreazione.
Tutte e cinque SHALL essere no-op sulla geometria. Sono osservabili contando i
comandi di geometria inviati alla vista, non guardando lo schermo.

Il chiavistello SHALL essere aperto SOLO da un rettangolo POSITIVO misurato sul
segnaposto della pane, che e' la sola porta che sappia se quella pane un box ce
l'ha davvero. Nessun'altra scrittura del rettangolo di riserva SHALL poterlo
aprire: la consegna animata che accompagna lo scivolamento della colonna SHALL
rifiutare un rettangolo non positivo invece di memorizzarlo. Al primo rettangolo
vero la vista SHALL tornare esattamente li', e con quella stessa chiamata SHALL
arrivare la conferma strutturale che una ricreazione avvenuta a chiavistello
chiuso non ha potuto inviare: un guasto dichiarato mentre la cella era collassata
NON SHALL sopravvivere al ritorno della cella.

A chiavistello chiuso la vista NON SA piu' dove sta, e la decisione di
congelamento SHALL prendersi su quel «non lo so», mai sulla geometria che la
cella aveva PRIMA. Il ramo esiste gia' in `OCCLUSION-01`, che resta com'e':
senza rettangolo noto e con un pannello aperto si congela. Il congelamento in
piu' SHALL essere innocuo, perche' la vista e' gia' fuori schermo e il suo
scongelamento e' a sua volta un no-op. E' il caso opposto a essere il difetto:
una vista parcheggiata che decidesse sul rettangolo stantio SCONGELEREBBE, ed e'
esattamente la sequenza che rimetteva la pagina sopra la cornice (pannello aperto
sopra la pane, congelamento, cella collassata, pannello chiuso, ritorno a schermo
all'ultimo rettangolo reale).

Visibilita' e geometria SHALL restare due assi distinti: parcheggiare NON spegne,
spegnere NON sposta. Il risveglio che precede un'operazione guidata da un agente
tocca la sola visibilita', quindi un'operazione delegata su una pane parcheggiata
SHALL funzionare, scatto, lettura e azione comprese, con la vista che resta fuori
schermo. Era il flag di nascondimento a mascherare il difetto, non a impedirlo:
la vista tornava a schermo lo stesso, ma nascosta non si vedeva. Un'operazione
dell'agente quel flag lo toglie per poter fotografare, e da li' in avanti ogni
ridisegno dei bounds era visibile a chi guarda.

> Perche' questo requisito vive qui e non in `layout`: chi decide se una cella ha
> un box e' la superficie di tiling, chi decide cosa fa la webview nativa con
> quella risposta e' questa capability. `LAYOUT-38` dichiara che fuori dallo zoom
> la geometria resta parcheggiata; questo requisito dice che cosa vuol dire, e
> vale anche dove lo zoom non arriva: una tab di sfondo, una cella nascosta sotto
> i 768px, il tiling dentro il cassetto di un task. `NATIVEOPS-01` non e'
> emendato: nessuna mappatura, nessuna forma di errore e nessun contratto di
> operazione cambia, cambia solo dove sta la vista mentre l'operazione gira.

#### Scenario: lo scongelamento non riporta a schermo una vista parcheggiata
- **GIVEN** una vista nativa parcheggiata, e un pannello sovrapposto aperto e poi chiuso sopra la sua area
- **WHEN** scatta lo scongelamento
- **THEN** nessun comando di geometria SHALL essere inviato alla vista
- **AND** la vista SHALL restare fuori schermo

#### Scenario: le altre quattro vie di ritorno
- **GIVEN** una vista nativa parcheggiata
- **WHEN** si cambia il dispositivo emulato, si ridimensiona in responsive, il ramo UA della pagina viene riconciliato, oppure la vista viene ricreata
- **THEN** in nessuno dei quattro casi la geometria SHALL cambiare

#### Scenario: la decisione di congelamento non usa la geometria di prima
- **GIVEN** una vista parcheggiata e un pannello aperto che NON interseca il rettangolo che la sua cella occupava prima
- **THEN** la decisione SHALL essere «congela», presa senza rettangolo
- **AND** NON SHALL essere «scongela» deciso sul rettangolo stantio

#### Scenario: un'operazione dell'agente su una pane parcheggiata
- **GIVEN** una vista parcheggiata e spenta
- **WHEN** l'agente esegue su quella pane un'operazione delegata
- **THEN** l'operazione SHALL riuscire
- **AND** la vista NON SHALL tornare a schermo
- **AND** a operazione finita SHALL tornare spenta

#### Scenario: il ritorno apre il chiavistello
- **GIVEN** una vista parcheggiata la cui cella torna ad avere un box
- **WHEN** il segnaposto misura e spinge il primo rettangolo positivo
- **THEN** la vista SHALL tornare esattamente su quel rettangolo
- **AND** un guasto dichiarato da una ricreazione avvenuta a chiavistello chiuso SHALL cadere con quella stessa chiamata

### Requirement: BROWSER-HEAVY-01 - Il consumo di una pane nativa si misura una volta per campione

Il 15/09/2026, con Mail in primo piano, la home di armonia-site su :4600 costava
16,9% di un core nel suo WebContent, 27,5% nella GPU e 55,3% su tutto Topics. La
riga per webview di `perf_metrics` doveva dirlo e non poteva: il campione leggeva
il contatore di CPU di ogni pid, e subito dopo la raccolta per webview lo rileggeva
sugli stessi pid, misurando i ~100 us fra due syscall (0,0 in 32 campioni su 40, da
61 a 468% negli altri, sulla stessa pane al 18,6%).

Dentro un campione di `perf_metrics` il contatore di CPU di ogni processo SHALL
essere letto UNA volta, e ogni consumatore dello stesso campione (totali, split
renderer/GPU, righe per webview) SHALL usare quel valore. Un processo senza delta
SHALL risultare non misurato (`null`), mai zero.

Su Windows ogni pane ha il suo ambiente WebView2 (`isolate: true`): la riga della
pane SHALL essere la somma dei processi del suo ambiente dalla stessa lettura unica,
con `pid` = processo browser dell'ambiente. Su Linux la lista resta vuota.

#### Scenario: la riga della webview e' il numero del campione
- **GIVEN** un processo figlio che brucia un core, mappato come webview
- **WHEN** due campioni lo leggono a 500 ms di distanza
- **THEN** la `cpu_percent` della sua riga SHALL essere uguale al valore del campione per quel pid, e almeno 20

### Requirement: BROWSER-HEAVY-02 - Una pane pesante si decide sul tempo, non su quante volte si e' guardato

Una pane SHALL essere pesante quando i campioni che contano, tutti ad almeno 8% di
un core, coprono almeno 10 s dal primo all'ultimo. Un campione SHALL contare solo se
la pane e' mostrata e non in pausa da almeno 8 s, se la pagina non sta caricando e se
non ha navigato negli ultimi 10 s. Un campione nullo, che non conta, o fra le due
soglie SHALL ricominciare la serie senza togliere il verdetto. Il verdetto SHALL
restare in pausa, SHALL cadere dopo 55 s di campioni vivi sotto il 3% e SHALL
ripartire da capo su una pagina nuova (origin + path). Un pid riportato da due pane,
o da una pane e da una finestra, non SHALL essere attribuito a nessuna.

#### Scenario: la cadenza del lettore non sposta il verdetto
- **GIVEN** la stessa pane al 17% letta ogni 5 s e ogni 2 s con campioni in cache duplicati
- **THEN** il verdetto SHALL arrivare nello stesso istante

#### Scenario: il guscio vecchio non produce pesanti
- **GIVEN** la serie della doppia lettura (32 zeri, 7 picchi, mai tre di fila)
- **THEN** nessuna pane SHALL essere pesante

### Requirement: BROWSER-HEAVY-03 - Una pane pesante resta viva solo col fuoco suo

Risposta del proprietario (3), letta alla lettera il 15/09 17:20: il fuoco e' quello
della pane. Una pane pesante SHALL restare viva solo se e' la pane a fuoco della sua
superficie e la sua finestra non e' nota come senza fuoco; un'anteprima pesante di
fianco alla chat in cui si scrive SHALL andare in pausa, anche nella finestra browser
del topic, il cui fuoco e' l'ultimo tocco (pointerdown o focus) dentro la finestra
contro uno fuori. Un agente che la guida, un'operazione in volo, l'inspector aperto
(su WebView2 letto dall'esistenza di una finestra DevTools dei processi della pane,
ovunque sia il fuoco) o un elemento a schermo intero la SHALL tenere viva; un'esenzione trovata a
fine sosta SHALL riarmare la sosta, non annullarla. Il fuoco della
finestra SHALL arrivare dal guscio con un evento `topics:window-focus` su tutte e tre
le finestre (principale, pop-out, finestra gruppo); finche' nessuno risponde vale
come a fuoco. Fra la perdita del fuoco e la pausa SHALL passare una sosta di 2 s, e un
ritorno dentro la sosta non SHALL costare niente.

#### Scenario: l'agente al volante
- **GIVEN** una pane pesante guidata da un agente, in una finestra senza fuoco
- **THEN** la tab SHALL mostrare il glifo dell'agente e la pane non SHALL andare in pausa

#### Scenario: una pane in pausa dietro un'altra tab
- **GIVEN** una pane in pausa la cui tab non e' piu' quella attiva
- **WHEN** il verdetto pesante cade
- **THEN** la pane SHALL tornare viva senza che la vista nativa venga mostrata

### Requirement: BROWSER-HEAVY-04 - La pausa e' un fermo immagine chiaro, e il ritorno non ricarica

La pausa SHALL prendere il fermo immagine mentre la vista e' ancora a schermo,
disegnarlo a 1x, e SOLO dopo nascondere la vista nativa. La pane in pausa SHALL
mostrare il fermo con una scheda statica (titolo, una riga col consumo, «Riprendi»)
e la tab SHALL mostrare il glifo della pausa; la pane pesante viva SHALL mostrare il
glifo del consumo. L'agente resta il primo glifo e resta il bottone per riprendere il
controllo. Il ritorno SHALL mostrare lo stesso documento senza `browser_reload`,
`browser_navigate`, `browser_open` o `browser_close`, anche con un overlay aperto sopra
la pane in quel momento: la vista resta parcheggiata sotto il fermo finche' l'overlay
non si chiude. Un freeze chiesto su una pane in pausa non SHALL fotografare la vista
nascosta.

#### Scenario: ritorno con un overlay aperto
- **GIVEN** una pane in pausa e un menu aperto sopra il suo posto
- **WHEN** la pane torna viva
- **THEN** la vista SHALL restare parcheggiata senza nessuno screenshot
- **AND** alla chiusura del menu SHALL tornare al suo posto

### Requirement: BROWSER-HEAVY-05 - I poll di una pane tacciono quando nessuno la guarda

I poll di una pane nativa SHALL fermarsi con il documento nascosto e con la finestra
senza fuoco. I due eval (120 ms e 800 ms) SHALL fermarsi anche con la pane in pausa,
e i drain nativi (stato, errori, nuove schede, download) SHALL girare solo con la
pane a schermo, usata da un agente o, per i download, con un download in corso; con un
agente ingaggiato i drain SHALL girare anche con la finestra senza fuoco, perche' un
link aperto dall'agente in una nuova scheda non aspetti il ritorno della persona. Al
riaprirsi di ogni cancello SHALL arrivare una lettura di recupero, e nessuna mentre
un altro cancello e' ancora chiuso.

#### Scenario: download in corso
- **GIVEN** un download partito da una pane che poi esce di scena
- **THEN** il drain e l'avanzamento SHALL continuare finche' il download e' in corso

### Requirement: BROWSER-LOGIN-01 - Un muro di login si apre alla persona, non si descrive

Quando un agente trova un muro di login (password, passkey, secondo fattore) SHALL chiamare
`request_login`, che apre l'URL in una scheda nuova portata in primo piano, in una finestra
staccata se richiesto, e scrive nello storico una notifica col link al topic. L'agente non
SHALL scrivere credenziali. Unica eccezione: per gli account del proprietario dell'installazione,
che lo ha chiesto, l'agente PUÒ scrivere l'indirizzo mail e leggere e inserire il codice o il
link di verifica arrivati nella sua posta. Password, carte e passkey restano alla persona, e
così una verifica anti-robot, che l'agente non aggira e non ritenta. Poi SHALL aspettare che la pagina lasci il login, con un tetto
di 30 minuti, scaduto il quale la card passa a needs_input con la scheda ancora aperta.

#### Scenario: login richiesto con finestra staccata
- **GIVEN** un agente davanti a una pagina di login
- **WHEN** chiama `request_login` con `detached`
- **THEN** SHALL comparire una scheda nuova in primo piano in una finestra staccata
- **AND** lo storico SHALL avere una notifica che porta al topic

### Requirement: BROWSER-NODE-DEPS-01 - Il browser del server funziona su una macchina senza playwright-core accanto al binario

Quando il server gira da binario installato e `playwright-core` non e' risolvibile, SHALL
installarlo al primo uso nella cartella dati dell'app e caricarlo da li. Il primo uso SCARICA
`playwright-core` dal registro npm (`bun install`), alla versione ESATTA che risolve `bun.lock`
(un test verifica che coincidano), con lockfile e hash di integrita' (`--frozen-lockfile`) e
una scadenza di 120 s oltre la quale il processo viene ucciso. Se non esiste un Chromium di Playwright SHALL usare il Chrome o l'Edge
installato, con la stessa ricerca del sidecar, prima di fallire.

#### Scenario: pacchetto mancante
- **GIVEN** un server in cui l'import di `playwright-core` fallisce
- **WHEN** il browser viene usato per la prima volta
- **THEN** il pacchetto SHALL essere installato nella cartella dati e caricato da li
- **AND** l'import diretto, quando funziona, SHALL NOT lanciare alcuna installazione

#### Scenario: nessun Chromium di Playwright
- **GIVEN** nessun Chromium nella cache di Playwright e nessun `CHROMIUM_PATH`
- **WHEN** parte il primo lancio del browser
- **THEN** SHALL essere usato il Chrome o l'Edge installato

### Requirement: BROWSER-ON-PC-01 — The agents' headless browser SHALL run on the PC, the Mac only when the PC is unreachable

On the Mac the agents' Chromium held 11 processes, 1.4 GB and ~17% CPU (04/12).
The server connects to a Playwright run-server on the PC opened by `pw-remote`;
it launches on the Mac only when the PC cannot be reached, and writes that
fallback to the offload log.

#### Scenario: unreachable PC falls back with a log line
- **GIVEN** `pw-remote` exits 75 (PC not answering)
- **WHEN** the server needs the browser
- **THEN** it launches locally and the offload log has a `LOCALE(` line with the reason

### Requirement: BROWSER-LOOPBACK-ENGINE-01 — A loopback address the PC cannot reach SHALL open on an engine running on this machine

On the PC, `127.0.0.1` is the PC itself and only the exposed dev-server ports are
tunnelled back, so the Topics server's own pages and media (or any local service
on another port) failed with `ERR_SOCKS_CONNECTION_FAILED` / `ERR_SSL_PROTOCOL_ERROR`.
The pane that navigates to such an address moves to a Chromium launched on this
machine and stays there.

A viewer SHALL tell the server which address its pane is going to when it
connects, and the server SHALL choose the engine before creating the context. A
live context that still has to move SHALL put every attached viewer on the new
page: the mirror on a new snapshot, a pixel viewer on a new stream.

#### Scenario: loopback media opens with the PC engine on
- **GIVEN** the agents' browser is on the PC and fails any loopback address
- **WHEN** a pane navigates to `http://127.0.0.1:<local port>/...` or `/api/media?path=...`
- **THEN** the navigation succeeds on the local engine and the title is read

#### Scenario: tunnelled ports and the public web stay on the PC
- **WHEN** a pane navigates to an exposed dev-server port or an external site
- **THEN** it is loaded by the PC engine

#### Scenario: twenty openings from a phone
- **GIVEN** the agents' browser is on the PC
- **WHEN** twenty loopback pages are opened one after the other from a phone-sized viewer
- **THEN** all twenty become visible
