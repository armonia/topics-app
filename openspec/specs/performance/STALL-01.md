### Requirement: STALL-01 - A desktop window whose JavaScript stops SHALL leave a line saying which way

The desktop client SHALL write one line in the local server log every time its JavaScript stops for 10 seconds or more, with the length of the stop, whether the window was hidden, and whether only the page's main thread was busy (`main`) or the whole web process was frozen (`process`). The line SHALL also carry the longest stretch in which the page's own main-thread timer did not run, and how many server frames it handled meanwhile with the three commonest types, so that one long task and a long queue of short ones can be told apart. Web clients SHALL write nothing.

#### Scenario: the main thread was busy
- **GIVEN** the worker kept ticking while the page handled nothing for 20 seconds
- **WHEN** the queued ticks are handled
- **THEN** exactly one `main` line SHALL be written, with 20 seconds

#### Scenario: a queue of short tasks, not one long one
- **GIVEN** the page kept running its own timer while it handled 84 frames
- **WHEN** a tick arrives 20 seconds late
- **THEN** the line SHALL say a short longest stretch and 84 frames

#### Scenario: the whole process was frozen
- **GIVEN** 40 seconds between two ticks of the worker
- **WHEN** the second is handled
- **THEN** one `process` line SHALL be written, with 40 seconds
