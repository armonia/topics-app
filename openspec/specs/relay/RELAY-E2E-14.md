### Requirement: RELAY-E2E-14 — A media file above the response ceiling is served through the bridge in ranges

A player opens a video with `bytes=0-`, which asks for the whole file. The
bridge SHALL narrow the `range` of a `GET` to a slice that fits its response
ceiling, so that the answer is a 206 the player continues from, and not a 502.
The ceiling itself SHALL NOT be raised: it is what protects the memory of the
bridge.

A range that already fits, or that is not a single well-formed range, SHALL
reach the machine as it was asked: judging it is the machine's job.

A `GET` without a range SHALL be left alone, and above the ceiling it is still
refused.

#### Scenario: The first request of a player
- **GIVEN** a media file of 40 MB
- **WHEN** it is requested through the bridge with `bytes=0-`
- **THEN** the response status SHALL be 206
- **AND** the body SHALL fit under the response ceiling

#### Scenario: Following the slices
- **GIVEN** the same file
- **WHEN** each next slice is requested from where the previous one ended
- **THEN** the slices together SHALL be byte-identical to the file

#### Scenario: Seeking
- **GIVEN** the same file
- **WHEN** a range starting in the middle of it is requested
- **THEN** the response SHALL be a 206 starting at that byte

#### Scenario: No range
- **GIVEN** the same file
- **WHEN** it is requested without a `range` header
- **THEN** the response status SHALL be 502
