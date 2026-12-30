### Requirement: RUSTSRV-13 - The desktop app can carry the Rust server in place of Bun

One tracked word, `desktop-tauri/src-tauri/server-program`, SHALL say which
server the desktop app starts: `bun` or `rust`. The build of the programs and the
build of the shell SHALL read that same word, and it SHALL be `rust`: `bun` is the
way to ship without the Rust server again.

A build with `rust` SHALL carry the Bun server too, as `topics-server`, with the
Rust server as `topics-server-rust` and the daemon of the Claude Code chats beside
it; the installer SHALL close those two before an update without requiring them in
a build that has none. The shell SHALL start the Rust server to serve alone, with
no checkout under it.

If the Rust server dies, or never says the database is ready within its limit,
the shell SHALL wait until it has ended and start Bun, once. A server that stays
alive and gives no answer, at its start or after it has answered, may only be on
a loaded machine: the shell SHALL close it and start it again, and SHALL give way
to Bun if that happens a second time within ten minutes.

A server asked to restart SHALL end with a code of its own, and the shell SHALL
start it again, at most three times in ten minutes and then give way to Bun. A
server ended by a quit of the app, by an update, by a signal of the system or
with code 0 was stopped on purpose, at any moment of its life: it SHALL be
neither a failure nor a restart. The shell SHALL remember the way back for this
version of the app, and a new version SHALL try the Rust server again.

The wait for the first answer SHALL count from the moment the server says the
database is ready; the wait before that SHALL grow with the size of the database.

When another server holds the data, the Rust server SHALL end with a code of its
own, and the shell SHALL try it again without starting Bun.

The person SHALL be told in the app, in both languages: that the previous server
runs in place of the new one, once that server answers; that another server holds
the data; that the data is still being made ready, when the database is not ready
after half a minute; and that no server could be started. A notice the person
closed SHALL stay closed when the window reloads.

With the switch off, a Bun server that cannot be started SHALL leave the app
pointing at the default port.

Inside the app, the Rust server SHALL copy the database once before it opens it
for the first time, under a name that says when. One such copy SHALL be kept.

With no Bun on the machine, the Rust server SHALL be the Topics MCP bridge of
its agents (Claude Code, Codex, Muse and terminal panes) when started with `--topics-mcp-bridge`, and SHALL name as its version
the one the shell passes.

#### Scenario: the switch is on
- **WHEN** the repository is built as it is
- **THEN** the app SHALL start the Rust server and SHALL carry the Bun server beside it

#### Scenario: an update from a version that ran on Bun
- **GIVEN** a published version with the Bun server has written data
- **WHEN** the app is updated to a version with `rust`, on macOS, Windows or Linux
- **THEN** that data SHALL be read, one server SHALL be alive and nothing of the previous version SHALL be left running

#### Scenario: the Rust server does not start
- **GIVEN** a build with `rust`
- **WHEN** the Rust server ends at once, or never answers
- **THEN** the shell SHALL start Bun only after the Rust process has ended

#### Scenario: the Rust server dies after it answered
- **GIVEN** a build with `rust`
- **WHEN** the Rust server has answered and then dies
- **THEN** the shell SHALL start Bun and the person SHALL be told

#### Scenario: the Rust server stays alive and stops answering once
- **GIVEN** a build with `rust`
- **WHEN** the Rust server goes silent and answers again after a new start
- **THEN** the shell SHALL NOT start Bun and SHALL NOT remember a failure

#### Scenario: the Rust server stops answering twice
- **GIVEN** a build with `rust`
- **WHEN** the Rust server goes silent, is started again and goes silent again
- **THEN** the shell SHALL close it, start Bun and tell the person

#### Scenario: a restart is asked of the Rust server
- **GIVEN** a build with `rust`
- **WHEN** the Rust server ends with the code of a restart
- **THEN** the shell SHALL start it again and SHALL NOT remember a failure

#### Scenario: restarts without end
- **WHEN** the Rust server asks for a fourth restart within ten minutes
- **THEN** the shell SHALL start Bun

#### Scenario: a stop that was asked for
- **GIVEN** a build with `rust`
- **WHEN** the Rust server answers a stop with code 0, during its start or after
- **THEN** the shell SHALL NOT start any server and SHALL NOT remember a failure

#### Scenario: a long start
- **WHEN** the database is not ready after half a minute
- **THEN** the person SHALL be told that the data is being made ready
- **AND** that notice SHALL stand in front of the one of the lost connection

#### Scenario: no server can be started
- **WHEN** the Rust server failed and Bun cannot be started or never answers
- **THEN** the person SHALL be told

#### Scenario: a closed notice and a reload
- **WHEN** the person closes a notice about the server and the window reloads
- **THEN** that notice SHALL stay closed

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
