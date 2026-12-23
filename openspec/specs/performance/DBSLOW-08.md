### Requirement: DBSLOW-08 — The spend verdict of a sub-agent reads no message row

The sums behind a native sub-agent's ceilings SHALL be answered by an index that
covers every column they name, so that the content and blocks of a message are
never read to know what it cost. The amounts SHALL be the ones the rows hold.

On 22/12/2026 the verdict held the event loop over 1 s nine times in 21 hours,
3.3 s the worst: the usage columns sit after the content of each row.

#### Scenario: heavy messages
- **GIVEN** a chain of sub-agents whose messages carry 200 KB each
- **WHEN** the plans of the verdict's sums are asked for
- **THEN** each SHALL use a covering index, with the same amounts as a row read
