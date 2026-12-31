### Requirement: KANBAN-LIST-01 — A list of cards reads the cards it waits on in one pass

The list of a board SHALL say what each open card waits for, and SHALL read the
cards that answer needs in one pass, without their long texts, instead of one
whole card at a time.

#### Scenario: more cards waiting cost no more whole reads
- **GIVEN** a board where several cards are each blocked by another open card
- **WHEN** the list of the board is read
- **THEN** each blocked card names the card it waits for
- **AND** the number of whole cards read does not grow with the number of waiting cards
