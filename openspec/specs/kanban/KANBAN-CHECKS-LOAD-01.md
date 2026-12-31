### Requirement: KANBAN-CHECKS-LOAD-01 — Above three per core no check command starts

While the 1-minute load per core of the machine is above 3, the server SHALL NOT start a pre-review check command (the
command of a delivery measured here, its own or one planted from another machine), however long it has already
waited: the 30 minute budget of KANBAN-15 opens only at or under that load. It starts once the load is back under the
ceilings. A measure of a planted delivery whose run is still not over when the meter stops asking SHALL cancel that run
before it releases the checkout, say on the card that nothing was measured, and offer nothing to the automatic land.

#### Scenario: the budget is over and the machine is still overloaded
- **GIVEN** a load of 3.5 per core and a wait budget already spent
- **THEN** the command SHALL stay waiting
- **AND** it SHALL start when the load drops to 1 per core

#### Scenario: the meter runs out of legs
- **GIVEN** a planted delivery whose run is still waiting at the last leg
- **THEN** the run SHALL be cancelled before the checkout is released, and the card SHALL NOT be offered to the land
