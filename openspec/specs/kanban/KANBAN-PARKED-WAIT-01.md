### Requirement: KANBAN-PARKED-WAIT-01 — A waiting card put in the backlog says who and why, and tells the chat it came from

A card in `todo` that waits with a fixed resume (`wait_for_condition`, not a mail wait) does not resume by itself once it is moved to `backlog`. An agent that moves it SHALL give a `reason` (refused with `parked_wait_needs_reason` otherwise, nothing moved); a person may move it without one. The card's thread SHALL say who moved it, why, and which resume was fixed. The chat the card came from SHALL be given a turn with the card's title and that note, and SHALL be reopened first when it is archived. A card moved by that chat itself, or a backlog card with no wait, SHALL tell nobody.

#### Scenario: an agent parks a waiting card born from an archived chat
- **GIVEN** a card born from a chat, waiting with a fixed resume, whose chat is archived
- **WHEN** an agent moves it to `backlog` with a reason
- **THEN** the chat SHALL be reopened and SHALL receive one message with the card's title and the reason

#### Scenario: no reason
- **GIVEN** the same card
- **WHEN** an agent moves it to `backlog` without a reason
- **THEN** the move SHALL be refused and the card SHALL stay in `todo`

> Tests: `native/server-app/src/wire/chat_around/card_wake.rs`.
