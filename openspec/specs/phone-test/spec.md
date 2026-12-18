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
