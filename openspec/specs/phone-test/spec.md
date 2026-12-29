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

### Requirement: PHONETEST-04 - A busy machine does not get a simulator booted on top

When the 1-minute load per core is over the limit of the turn ceiling and the iOS Simulator is off, `auto` SHALL use the WebKit backend and say so. A simulator asked by name, or with no WebKit to fall back on, SHALL wait for the load to drop for at most two minutes and then answer why it did not start. A simulator already booted, or a machine under the limit, SHALL behave as before.

#### Scenario: auto on a busy Mac
- **WHEN** `phone_test` opens a page with `auto` while the Mac is busy and the simulator is off
- **THEN** no simulator SHALL be booted and the result SHALL say WebKit was used

#### Scenario: the simulator asked by name on a busy Mac
- **WHEN** the iOS Simulator is asked by name and the load does not drop
- **THEN** after two minutes the call SHALL answer with the reason and boot nothing
