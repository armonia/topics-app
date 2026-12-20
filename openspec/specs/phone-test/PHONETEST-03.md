### Requirement: PHONETEST-03 - The iOS console is the page's own, read from the Web Inspector

On the iOS Simulator, `open` SHALL return what the page logged (console messages and uncaught errors) read from the simulator's Web Inspector, and `console` SHALL return those lines plus a live listen on the current page. The system log of Safari SHALL be used only when the Web Inspector cannot be reached, and the result SHALL say so.

#### Scenario: Page console.log reaches the result

- **WHEN** `open` loads a page that calls `console.log` on the iOS Simulator
- **THEN** the result lists that line as coming from the Web Inspector

#### Scenario: Inspector unreachable falls back to the system log

- **WHEN** the Web Inspector cannot be reached and `console` is called
- **THEN** the system log is returned with the reason the inspector failed
