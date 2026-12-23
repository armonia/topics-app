# phone-test-tool

Agents get one tool, `phone_test`, to try a web app on a phone without the user's device.
The backend is chosen by the system and named in the result: iOS Simulator (macOS),
Playwright WebKit with an iPhone profile (any OS, not real Safari iOS), Android emulator.
Every non-real backend states that it does not measure fps, heat or memory of a real phone.
