## ADDED Requirements

### Requirement: CTX-START-01 — The startup context of a session is measured layer by layer
For every harness it knows, the System page SHALL show what a new session reads before its first word, as layers with their tokens (harness prompt, each tool server, each instruction file, memory index, listings, style, hook text). The total SHALL be the exact one reported for that session's first answer, the layers SHALL be estimated per kind of text and rescaled to add up to it, and each measure SHALL name its session and time.

#### Scenario: a Claude Code session with a recorded request
- **GIVEN** a transcript (`api-request-shape`, `api-request-blob`, first `assistant` usage: no proxy, no extra model call) whose first request has system blocks, 57 tools from 9 servers and a first user turn that embeds two instruction files and a memory index
- **WHEN** the startup is measured
- **THEN** there is one layer per tool server, one per instruction file and one for the memory index
- **AND** the layers add up to the first answer's input + cache-creation + cache-read tokens, within one token per layer

#### Scenario: no recorded request yet
- **GIVEN** no transcript carries an `api-request-shape`
- **THEN** the section says the measure is missing and which version of the harness records it, and shows no zero

### Requirement: CTX-START-02 — A layer with a lever has a switch that writes only its own key
A tool server or a single tool SHALL have an on/off switch that adds or removes its exact rule in the harness's deny list (Claude Code: `permissions.deny` in the user settings); a skill SHALL have three states, full, name only, command only (Claude Code: `skillOverrides` `on`, `name-only`, `user-invocable-only`). Before each write the settings file SHALL be copied aside, and the write SHALL be atomic and touch no other key. The page SHALL say that a change applies from the next session.

#### Scenario: switching a tool server off
- **WHEN** the user switches off a server shown with 3.7k tokens
- **THEN** the user settings' `permissions.deny` gains exactly `mcp__<server>`, every other key is byte-identical, a backup copy exists, and the row says «dalla prossima sessione»

#### Scenario: a skill shortened to its name
- **WHEN** the user sets a skill to «solo nome»
- **THEN** `skillOverrides.<skill>` is `name-only` and nothing else changes

### Requirement: CTX-START-03 — Every known harness is measured or says what is missing
The native engine SHALL be measured from the context Topics assembles itself (exact); Codex and jcode SHALL be measured from their session records when those carry the request, and otherwise SHALL show a row naming the missing record instead of disappearing.

#### Scenario: a harness without request records
- **GIVEN** jcode sessions exist but their records carry no request
- **THEN** the jcode row says «manca la richiesta registrata» and links to how to enable it

### Requirement: CTX-MEM-01 — Topics is the memory source; other systems declare a role
Each memory store listed in System › Memories SHALL carry a role read from configuration: `source` (Topics writes and serves it), `reader` (an outside system that captures or indexes and never injects into a turn), `index` (a search index rebuilt from the sources) or `retired` (archived, read-only, nothing deleted). Recall during a turn SHALL go through one Topics route over the `source` stores; an outside system SHALL NOT inject memory into a session unless its role is `source`.

#### Scenario: two systems inject on the same prompt
- **GIVEN** a `reader` store whose hook still adds text to a session start
- **THEN** System › Health lists it as «inietta senza essere fonte», with the link to its store row

### Requirement: CTX-MEM-02 — A handoff goes to the session that continues, never to a repository
A handoff SHALL be stored in Topics with its sender session and its addressee: a session id or a card id. It SHALL be delivered only to a session resuming that session id or running that card, consumed once, and shown in System › Memories while it waits. A handoff without addressee SHALL wait, visible, and SHALL NOT be delivered by repository or folder.

#### Scenario: six sessions open in the same repository
- **GIVEN** a handoff addressed to card C and six sessions open in the card's repository, one of them running C
- **WHEN** the six sessions start a turn
- **THEN** only the one running C receives it, and the other five receive nothing

### Requirement: CTX-MEM-03 — A memory index near its truncation limit is a problem
An index that a harness loads whole and truncates (Claude Code `MEMORY.md`: 25,000 characters or 200 lines) SHALL be a System › Health problem above 60% of either limit, with the store's link.

#### Scenario: an index at 82%
- **GIVEN** a `MEMORY.md` of 20,471 characters
- **THEN** Health lists «indice della memoria all'82% del limite» linking to that store

### Requirement: CTX-TOOLS-01 — Every tool source shows its weight, its measured use and its lever
System › Tools SHALL list every tool source of every known harness (user MCP servers, children of an MCP gateway with mounted or parked state, app connectors, built-in tools, skills, the on-demand tool catalog file), each with its startup weight (CTX-START-01), the number of sessions in the last 30 days that called it, and its lever where one exists (deny, park/mount of a gateway child, skill state). The usage count SHALL come from an incremental scan of the session records, cached per file, never computed on the request path.

#### Scenario: a heavy server nobody calls
- **GIVEN** a gateway child with 61 tools mounted at every start and no call in 30 days of sessions
- **THEN** its row shows its tokens, «0 sessioni su 283 in 30 giorni» and the «parcheggia» switch
- **AND** after parking it, the next measured session start has none of its tool names
