### Requirement: NATDEL-08 — A heavy answer of the pane SHALL arrive whole, and one over the limit SHALL say so

A native pane answers a browser operation in one message, and a screenshot of a
detailed page is an image of a few megabytes. The pane's socket SHALL accept a
message of up to 32 MB, so that such a screenshot does not cost the pane its
connection.

An answer over the limit SHALL end the operations waiting on that pane with an
error that names the limit, and SHALL NOT read as a pane that disconnected. The
socket cannot read on after it, so it closes, and the pane comes back by itself
(NATDEL-05).

#### Scenario: a screenshot of 3 MB
- **GIVEN** a registered native pane
- **WHEN** it answers `browser_screenshot` with 3 MB of base64
- **THEN** the agent SHALL receive all of it, and the pane SHALL stay registered

#### Scenario: an answer over 32 MB
- **WHEN** the pane answers with more than 32 MB in one message
- **THEN** the agent SHALL receive an error that names the limit

> Tests: `native/server-browser/src/socket/serve_tests.rs`.
