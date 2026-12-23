### Requirement: CTX-REPLY-01 — Every chat is told the order of a reply

The context of a chat SHALL carry one generic line: first what changes for the reader, then only what they must decide or know, technical details when they ask. It SHALL reach every provider, and SHALL name no person.

#### Scenario: a provider with no control tools
- **GIVEN** a chat on a provider without control tools
- **WHEN** the context is composed
- **THEN** the line SHALL be among the composed system slots

> Tests: `server/context/assemble.test.ts`.
