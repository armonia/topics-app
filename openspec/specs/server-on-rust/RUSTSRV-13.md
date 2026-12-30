### Requirement: RUSTSRV-13 - The desktop app can carry the Rust server in place of Bun

One tracked word, `desktop-tauri/src-tauri/server-program`, SHALL say which
server the desktop app starts: `bun` or `rust`. The build of the programs and the
build of the shell SHALL read that same word, and it SHALL be `bun` until the Rust
server has passed its days without a block.

A build with `rust` SHALL carry the Bun server too, as `topics-server`, with the
Rust server as `topics-server-rust` and the daemon of the Claude Code chats beside
it; the installer SHALL close those two before an update without requiring them in
a build that has none. The shell SHALL start the Rust server to serve alone, with
no checkout under it.

If the Rust server ends, or gives no answer within a limit, the shell SHALL close
it, wait until it has ended and start Bun, once. The same SHALL happen when it
dies after it has answered, or stays alive and leaves several health checks in a
row with no answer. A server that ends with code 0 after it has answered asked to
be started again, and the shell SHALL start it. A server ended by a quit of the
app, by an update or by a signal of the system SHALL be neither a failure nor a
restart. The shell SHALL remember the way back for this version of the app, and a
new version SHALL try the Rust server again.

The wait for the first answer SHALL count from the moment the server says the
database is ready; the wait before that SHALL grow with the size of the database.

When another server holds the data, the Rust server SHALL end with a code of its
own, and the shell SHALL try it again without starting Bun.

The person SHALL be told in the app, in both languages, that the previous server
runs in place of the new one, once that server answers, or that another server
holds the data.

With the switch off, a Bun server that cannot be started SHALL leave the app
pointing at the default port.

Inside the app, the Rust server SHALL copy the database once before it opens it
for the first time, under a name that says when. One such copy SHALL be kept.

With no Bun on the machine, the Rust server SHALL be the Topics MCP bridge of
its agents (Claude Code, Codex, Muse and terminal panes) when started with `--topics-mcp-bridge`, and SHALL name as its version
the one the shell passes.

#### Scenario: the switch is off
- **WHEN** the repository is built as it is
- **THEN** the app SHALL carry the Bun server and ship no file more

#### Scenario: the Rust server does not start
- **GIVEN** a build with `rust`
- **WHEN** the Rust server ends at once, or never answers
- **THEN** the shell SHALL start Bun only after the Rust process has ended

#### Scenario: the Rust server dies after it answered
- **GIVEN** a build with `rust`
- **WHEN** the Rust server has answered and then dies
- **THEN** the shell SHALL start Bun and the person SHALL be told

#### Scenario: the Rust server stays alive and stops answering
- **GIVEN** a build with `rust`
- **WHEN** the Rust server has answered and then goes silent
- **THEN** the shell SHALL close it, start Bun and tell the person

#### Scenario: a restart is asked of the Rust server
- **GIVEN** a build with `rust`
- **WHEN** the Rust server has answered and then ends with code 0
- **THEN** the shell SHALL start it again and SHALL NOT remember a failure

#### Scenario: another server holds the data
- **WHEN** the Rust server ends saying the data is held
- **THEN** the shell SHALL NOT start Bun and SHALL NOT remember a failure

#### Scenario: an agent asks for the Topics tools where there is no Bun
- **WHEN** the server program is started with `--topics-mcp-bridge`
- **THEN** it SHALL answer the protocol on stdin and stdout, and no server SHALL start

#### Scenario: an installed app says its version
- **GIVEN** no `package.json` under the root of the server
- **WHEN** the shell passes `TOPICS_APP_VERSION`
- **THEN** the server SHALL name that version
