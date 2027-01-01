### Requirement: MP-DIAL-01 — A silent address of a provider does not hold a request

Every HTTP client the Rust server opens towards another host SHALL give up on opening a connection after 8 seconds in all, shared among the addresses of the name, so that the next address is tried. The ceiling SHALL NOT bound the wait for an answer. It SHALL be written in one place, and a client built without it SHALL fail a check.

#### Scenario: The first address drops the SYN
- **WHEN** a name resolves to two addresses and the first one does not answer
- **THEN** the request to the provider goes through the second one in less than 10 seconds.

#### Scenario: A slow answer
- **WHEN** the connection opens and the answer takes more than 8 seconds
- **THEN** the request is not cut.

#### Scenario: A new client without the ceiling
- **WHEN** a server source builds an HTTP client of its own
- **THEN** `check:client-ceiling` exits non-zero and names the file and the line.
