## Purpose

One agent tool, `phone_test`, to try a web app on a phone without the user's
own device, with a backend chosen by the system and named in the result.

## Requirements

### Requirement: PHONETEST-01 - The backend is chosen by the system and the result names it and its limits

The tool SHALL pick the iOS Simulator on macOS, a WebKit iPhone profile
elsewhere, or an Android emulator, and SHALL state in every result which backend
ran and, for a non-real device, that it does not measure fps, heat or memory of
a real phone. Asking for the iOS Simulator off macOS SHALL be refused with the reason.

#### Scenario: Linux falls back to WebKit

- **WHEN** the tool runs on Linux with WebKit available
- **THEN** the result names the WebKit backend and says it is not Safari on iOS

#### Scenario: iOS simulator requested off macOS

- **WHEN** the iOS simulator is requested on a non-macOS system
- **THEN** the call is refused and the reason is given

### Requirement: PHONETEST-02 - Pictures and videos reach the chat, and the fallback runs from any directory

A screenshot or video the tool takes SHALL come back as a `[media: path]` marker with the page it shows, and the chat SHALL draw it like a page opening. The WebKit fallback SHALL load Playwright by the absolute path the server resolves, and no backend SHALL depend on a POSIX shell or `sleep`.

#### Scenario: A screenshot shows in chat

- **WHEN** `phone_test` returns a result with a media marker and a page
- **THEN** the tool call is drawn as a browser marker carrying that picture

#### Scenario: The WebKit script loads Playwright by path

- **WHEN** the one-shot WebKit script is built
- **THEN** it requires the absolute module path, not the bare name

### Requirement: PHONETEST-03 - The iOS console is the page's own, read from the Web Inspector

On the iOS Simulator, `open` SHALL return what the page logged (console messages and uncaught errors) read from the simulator's Web Inspector, and `console` SHALL return those lines plus a live listen on the current page. The system log of Safari SHALL be used only when the Web Inspector cannot be reached, and the result SHALL say so.

#### Scenario: Page console.log reaches the result

- **WHEN** `open` loads a page that calls `console.log` on the iOS Simulator
- **THEN** the result lists that line as coming from the Web Inspector

#### Scenario: Inspector unreachable falls back to the system log

- **WHEN** the Web Inspector cannot be reached and `console` is called
- **THEN** the system log is returned with the reason the inspector failed
