## Purpose

One MCP endpoint of the Topics server that a CLI session points at, in place
of an external daemon: it mounts configured child MCP servers on demand and
serves on-demand skills and distilled workflows as tools.

## Requirements

### Requirement: GATEWAY-01 - The gateway endpoint is empty by default and refuses callers without the daemon token

The gateway SHALL be served by the Topics server on `/api/mcp/gateway`, SHALL
require the daemon token, and SHALL expose only its three meta tools until a
child, a skills folder or a distilled folder is configured. A session id it does
not know SHALL answer 404 with code -32001.

#### Scenario: nothing configured

- **WHEN** a client initializes a session and lists tools with no settings file
- **THEN** it sees `gateway_list`, `gateway_mount` and `gateway_unmount` only
- **AND** a call without the daemon token is refused with 401

### Requirement: GATEWAY-02 - Children mount on demand, persist, park and remount on a call

`gateway_mount` SHALL mount a child, expose its tools as `<child>__<tool>` and
persist it in the settings. `gateway_unmount` SHALL park it (still configured)
unless `forget` is set. A call to a tool of a parked child SHALL mount it again.

#### Scenario: mount, park, call

- **WHEN** a stdio child is mounted, unmounted, then one of its tools is called
- **THEN** the call answers and the child is mounted again

### Requirement: GATEWAY-03 - A child mounted on demand parks after its idle time, and a child limited to other platforms is never mounted

A child with `autoMount: false` SHALL go back to rest after its idle threshold
(its own `idleParkMinutes`, else the global one; 0 = never) and never while a
call is in flight. A child whose `platforms` does not include this platform
SHALL stay in the settings and SHALL NOT be mounted.

#### Scenario: idle sweep

- **WHEN** a parked-style child is idle for less, then more, than its threshold
- **THEN** the sweep leaves it mounted, then closes it

### Requirement: GATEWAY-04 - Skills and distilled workflows are gateway tools

With a skills folder configured the gateway SHALL serve `skills_list`,
`skills_read` and `skills_file` (never a path outside the skill), and with a
distilled folder it SHALL serve each workflow as `distilled__<name>`, running
its `run` executable with the arguments as JSON on stdin.

#### Scenario: skill and workflow

- **WHEN** both folders are configured and each has one entry
- **THEN** the skill is listed and read, a path traversal is refused, and the workflow echoes its input

### Requirement: GATEWAY-05 Sessions reach the gateway

A CLI session's MCP config carries a `gateway` entry pointing at `/api/mcp/gateway` with the daemon token once the gateway has children, a skills folder or a distilled folder; with nothing configured it carries none. Settings (children, `skillsDir`, `distilledDir`, idle threshold) are read and written at `/api/mcp/gateway/settings`. Old `topics-board` and external `gateway` entries are not inherited.

#### Scenario: configured gateway
- **WHEN** the settings list a child
- **THEN** the session config gets an HTTP entry with the token header
