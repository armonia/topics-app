### Requirement: FEEDCOST-05 — One read for every screen that shows the same waits

Every screen that shows the waits for a mail SHALL share one read of the whole
list and keep its own rows; a card's frame SHALL cause a read only when that card
owns a wait. A chat's live work SHALL be read again only for a frame that can
concern that chat.

#### Scenario: twenty screens show waits
- **WHEN** twenty screens join the waits for a mail
- **THEN** the server SHALL be asked once

#### Scenario: another chat moves
- **GIVEN** a chat with no row for another chat's work
- **WHEN** that other chat starts or ends a turn, or one of its processes changes
- **THEN** this chat SHALL NOT read its live work again
