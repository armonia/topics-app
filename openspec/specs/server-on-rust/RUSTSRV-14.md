### Requirement: RUSTSRV-14 - The server program is the MCP server of its own agent sessions

Without Bun, a Claude Code or Codex session SHALL be given the running server
program as its `topics` MCP server: the flag `--topics-mcp-bridge` followed by
the flags the Bun bridge takes (`--base-url`, `--session-key`, `--profile` when
the session has one, `--topics-home`) and `--topics-root`, the folder the server
runs from. Started with that flag, the program SHALL serve MCP on stdio and
nothing else of the server, need no `bun`, and end when its input closes. Each
profile SHALL list the tools the Bun bridge lists for it; the one declared
difference is `blockedByTaskIds` of `create_task` and `update_task`.

#### Scenario: a session is started
- **GIVEN** a server without Bun and no `bun` on `PATH`
- **WHEN** a Claude Code or Codex session is launched
- **THEN** its `topics` server SHALL be the server program with that flag

#### Scenario: the bridge is spoken to
- **GIVEN** the launch line of a session, run as the CLI runs it
- **WHEN** it is asked `initialize` and `tools/list`
- **THEN** it SHALL answer with the tools of the session's profile
- **AND** a tool call SHALL reach the server as that session
