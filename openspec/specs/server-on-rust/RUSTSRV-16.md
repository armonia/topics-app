### Requirement: RUSTSRV-16 - A card a person holds is not put to wait

A wait asked for a card in a person's hands SHALL be refused with 409
`card_changed`, whether the person took it before or while git was asked for its
branch, and nothing of the card SHALL change. Both servers answer alike.

#### Scenario: The agent asks to wait on a card a person took
- **GIVEN** a card a person holds
- **WHEN** its agent asks to wait
- **THEN** the answer is 409 `card_changed` and the card stays where it was

A card that was moved or archived while git was asked for its branch is refused
the same way: the move stays and nothing is parked.

#### Scenario: The card is moved while its wait is being written
- **GIVEN** a card whose agent asked to wait, while git is still answering
- **WHEN** the card is moved or archived
- **THEN** the answer is 409 `card_changed` and the card stays where it was put
