### Requirement: SUBAGENT-41 — A chat's mandate carries the person's own words
A sub-agent spawned by a chat SHALL receive, after its mandate, the messages people wrote in that chat in the last 48 hours, verbatim and oldest first, with the instruction that they win over the mandate and that requests left undone are named. Machine text stored as a user turn (mandates, wakes, retries, scheduled jobs) SHALL NOT be carried, and a channel turn SHALL contribute only the messages people sent. The block is capped at 8 messages and 6000 characters, newest kept, and SHALL NOT influence the child's model.

#### Scenario: The paraphrase dropped a request
- **GIVEN** a chat where the person asked whether an exercise should be timed, and a mandate that says to keep the repetitions
- **WHEN** the chat spawns the sub-agent
- **THEN** the child's opening prompt holds the person's question word for word (`server/lib/verbatim-asks.test.ts`)
