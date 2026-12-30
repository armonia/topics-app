### Requirement: PHONETEST-04 - A busy machine does not get a simulator booted on top

When the 1-minute load per core is over the limit of the turn ceiling and the iOS Simulator is off, `auto` SHALL use the WebKit backend and say so. A simulator asked by name, or with no WebKit to fall back on, SHALL wait for the load to drop for at most two minutes and then answer why it did not start. A simulator already booted, or a machine under the limit, SHALL behave as before.

#### Scenario: auto on a busy Mac
- **WHEN** `phone_test` opens a page with `auto` while the Mac is busy and the simulator is off
- **THEN** no simulator SHALL be booted and the result SHALL say WebKit was used

#### Scenario: the simulator asked by name on a busy Mac
- **WHEN** the iOS Simulator is asked by name and the load does not drop
- **THEN** after two minutes the call SHALL answer with the reason and boot nothing
