### Requirement: CTX-REPLY-01 — Every chat is told the shape of a reply

The context of a chat SHALL carry one short generic text: the answer or the outcome first, what is up to the person on its own line, plain words, and no loss of warnings, exact figures or unverified points. It SHALL reach every provider, with the line on the language of the answer before it, SHALL be the same text on both servers, and SHALL name no person. A new wording SHALL be measured with `scripts/bench/reply/run.ts` before it replaces the current one.

#### Scenario: a provider with no control tools
- **GIVEN** a chat on a provider without control tools
- **WHEN** the context is composed
- **THEN** the text and the language line SHALL be among the composed system slots

> Tests: `server/context/assemble.test.ts`.
