### Requirement: RUSTSRV-30 - The sessions opened outside Topics go through the Rust server

With `TOPICS_EXTERNAL_PROXY_PORT` set, the Rust server SHALL listen on the
loopback as a proxy for the Claude Code sessions opened outside Topics, and
write `external-proxy.json` in the Topics home. It SHALL terminate the TLS of
api.anthropic.com only when the system trusts the local CA, reusing the CA files
already there, send the Messages calls to the engine of accounts, and fail open
to Anthropic when the engine is down but not when it is only slow. It SHALL NOT
tunnel toward this machine or a private network.

#### Scenario: A session through the proxy
- **GIVEN** a trusted CA and a running engine of accounts
- **WHEN** the session asks for messages, its profile and a WebSocket
- **THEN** the messages reach the engine, the rest reaches Anthropic with the caller's headers

#### Scenario: The engine is down
- **WHEN** the engine refuses the connection
- **THEN** the call reaches Anthropic with the caller's own credential

#### Scenario: A target of this machine
- **WHEN** a tunnel toward the loopback, a private range or an interface of this machine is asked
- **THEN** it is refused

#### Scenario: The CA is not trusted
- **WHEN** the system does not trust the CA
- **THEN** the proxy only tunnels and the state file says so
