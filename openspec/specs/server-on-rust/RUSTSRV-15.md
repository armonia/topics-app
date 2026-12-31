### Requirement: RUSTSRV-15 - A card delivered while its turn is open can still be landed

The automatic land SHALL wait for the card's open turn and report no failure for
having been offered the card meanwhile; once the turn is over the card lands. A
land a person asks SHALL merge at once, then stop the processes and the turn of
the card's agent and close its running attempt.

#### Scenario: The automatic land meets an open turn
- **GIVEN** a green card whose chat has a turn open
- **WHEN** it is offered to the lander
- **THEN** nothing is merged and no failure is logged
- **AND** it lands after the turn ends

#### Scenario: A person lands it anyway
- **GIVEN** the same card with a running attempt
- **WHEN** a person asks the land
- **THEN** the card is merged and done, and the attempt is closed
