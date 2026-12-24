### Requirement: BROWSER-SSRF-01 — The framing probe connects to the address it checked

The `framable` probe SHALL resolve a name once per hop, check every address, and send the request to a checked address, keeping the name as `Host` and as the TLS server name. This SHALL hold for every redirect.

#### Scenario: The name changes its answer between check and request
- **GIVEN** a name that resolves to a public address when checked
- **WHEN** the probe sends the request
- **THEN** the request goes to that address, with no second resolution of the name

#### Scenario: A redirect to a private address
- **WHEN** a hop redirects to a name that resolves to a private address
- **THEN** no request is sent to it
