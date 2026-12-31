### Requirement: RUSTSRV-16 - A card a person holds is not put to wait

A wait asked for a card in a person's hands SHALL be refused with 409
`card_changed`, whether the person took it before or while git was asked for its
branch, and nothing of the card SHALL change. Both servers answer alike.

#### Scenario: The agent asks to wait on a card a person took
- **GIVEN** a card a person holds
- **WHEN** its agent asks to wait
- **THEN** the answer is 409 `card_changed` and the card stays where it was
