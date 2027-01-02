### Requirement: RUSTSRV-13 - The desktop app carries the Rust server and no other

The desktop app SHALL carry the Rust server as `topics-server-rust`, the daemon of
the Claude Code chats beside it as `topics-ai-bridge`, and no Bun server. The
shell SHALL start the Rust server to serve alone, with no checkout under it. The
installer SHALL close the `topics-server` of an earlier version before an update
and SHALL delete its file.

A server that dies, hangs or cannot be spawned SHALL be started again, at most
five times in a row: only ten minutes of answering start the count over. A server that stays alive and gives no answer, at its
start or after it has answered, or that never says the database is ready within
its limit, SHALL be closed first. No server SHALL be started while the previous
process is still running. A server asked to restart SHALL end with a code of its
own and counts as one of those five.

Past the limit the shell SHALL start nothing more until the person asks: the app
SHALL say that the server cannot start and SHALL offer «Retry», which opens a
fresh round of five. Nothing about a failure SHALL be remembered across launches:
a `server-fallback` file left by an earlier version SHALL have no effect.

A server ended by a quit of the app, by an update, by a signal of the system or
with code 0 was stopped on purpose, at any moment of its life: it SHALL be
neither a failure nor a restart.

The wait for the first answer SHALL count from the moment the server says the
database is ready; the wait before that SHALL grow with the size of the database.

When another server holds the data, the Rust server SHALL end with a code of its
own, and the shell SHALL try it again, outside the limit of restarts. When those
tries run out, the app SHALL offer «Retry».

The person SHALL be told in the app, in both languages: that another server holds
the data; that the data is still being made ready, when the database is not ready
after half a minute; and that the server could not be kept running. A notice the
person closed SHALL stay closed when the window reloads.

Inside the app, the Rust server SHALL copy the database once before it opens it
for the first time, under a name that says when. One such copy SHALL be kept.

With no Bun on the machine, the Rust server SHALL be the Topics MCP bridge of
its agents (Claude Code, Codex, Muse and terminal panes) when started with `--topics-mcp-bridge`, and SHALL name as its version
the one the shell passes.

#### Scenario: the server dies or does not start
- **WHEN** the server ends at once, never answers or cannot be spawned
- **THEN** the shell SHALL start it again, only after the previous process has ended

#### Scenario: the server stays alive and stops answering
- **WHEN** the server has answered and then goes silent
- **THEN** the shell SHALL close it and start it again

#### Scenario: restarts without end
- **WHEN** the server fails a sixth time without having answered for ten minutes in between
- **THEN** the shell SHALL start nothing and the person SHALL be told, with «Retry»

#### Scenario: the person presses Retry
- **GIVEN** the shell waits for the person
- **WHEN** «Retry» is pressed
- **THEN** the shell SHALL start the server with a fresh count of restarts

#### Scenario: a server that will not end
- **WHEN** a silent server is still running after it was closed
- **THEN** the shell SHALL NOT start a second one

#### Scenario: a stop that was asked for
- **WHEN** the server answers a stop with code 0, during its start or after
- **THEN** the shell SHALL NOT start any server

#### Scenario: a long start
- **WHEN** the database is not ready after half a minute
- **THEN** the person SHALL be told that the data is being made ready
- **AND** that notice SHALL stand in front of the one of the lost connection

#### Scenario: a closed notice and a reload
- **WHEN** the person closes a notice about the server and the window reloads
- **THEN** that notice SHALL stay closed

#### Scenario: another server holds the data
- **WHEN** the server ends saying the data is held
- **THEN** the shell SHALL try it again without counting it as a failure

#### Scenario: an agent asks for the Topics tools where there is no Bun
- **WHEN** the server program is started with `--topics-mcp-bridge`
- **THEN** it SHALL answer the protocol on stdin and stdout, and no server SHALL start

#### Scenario: an installed app says its version
- **GIVEN** no `package.json` under the root of the server
- **WHEN** the shell passes `TOPICS_APP_VERSION`
- **THEN** the server SHALL name that version
