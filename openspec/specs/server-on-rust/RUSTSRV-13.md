### Requirement: RUSTSRV-13 - The desktop app can carry the Rust server in place of Bun

One tracked word, `desktop-tauri/src-tauri/server-program`, SHALL say which
program the desktop app carries as `topics-server`: `bun` or `rust`. The build of
the program and the build of the shell SHALL read that same word, and it SHALL be
`bun` until the Rust server has passed its days without a block.

A build that carries the Rust server SHALL ship the daemon of the Claude Code
chats beside it, and the installer SHALL close it before an update without
requiring it in a build that has none. The shell SHALL start the Rust server to
serve alone, with no checkout under it.

With no Bun on the machine, the server program SHALL be the Topics MCP bridge of
its agents when started with `--topics-mcp-bridge`, and SHALL name as its version
the one the shell passes.

#### Scenario: the switch is off
- **WHEN** the repository is built as it is
- **THEN** the app SHALL carry the Bun server and ship no file more

#### Scenario: an agent asks for the Topics tools where there is no Bun
- **WHEN** the server program is started with `--topics-mcp-bridge`
- **THEN** it SHALL answer the protocol on stdin and stdout, and no server SHALL start

#### Scenario: an installed app says its version
- **GIVEN** no `package.json` under the root of the server
- **WHEN** the shell passes `TOPICS_APP_VERSION`
- **THEN** the server SHALL name that version
