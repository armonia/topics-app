### Requirement: STALL-01 - A desktop window whose JavaScript stops SHALL leave a line saying which way

The desktop client SHALL write one line in the local server log every time its JavaScript stops for 10 seconds or more, with the length of the stop, whether the window was hidden, and whether only the page's main thread was busy (`main`) or the whole web process was frozen (`process`). Web clients SHALL write nothing.

#### Scenario: the main thread was busy
- **GIVEN** the worker kept ticking while the page handled nothing for 20 seconds
- **WHEN** the queued ticks are handled
- **THEN** exactly one `main` line SHALL be written, with 20 seconds

#### Scenario: the whole process was frozen
- **GIVEN** 40 seconds between two ticks of the worker
- **WHEN** the second is handled
- **THEN** one `process` line SHALL be written, with 40 seconds
