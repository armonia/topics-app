### Requirement: OPENQ-12 — A question put to the person names why it is their call

The system SHALL require on `ask_open_question`, and on every question of `ask_user_question`, a `class` among `visual`, `money`, `public`, `people`, `irreversible` and `decision`. A question with no class, with `technical` or with any other word SHALL be refused with a message telling the agent to decide itself or to ask the agent that owns the resource, and SHALL put no panel, pinned question or card comment in front of the person. A question that passes SHALL show its class next to it: in the deck above the composer, in the bell and in the card's thread. The built-in SDK question tool, which has no such field, is unaffected.

#### Scenario: A technical or unclassed question never reaches the person

- **GIVEN** an agent that asks with no class, or with `technical`
- **WHEN** the call reaches the server
- **THEN** it is refused with that message and nothing is pinned or waited on

#### Scenario: A money question is shown with its class

- **GIVEN** an agent that asks with class `money`
- **WHEN** the question is listed for the person
- **THEN** it carries `money`
