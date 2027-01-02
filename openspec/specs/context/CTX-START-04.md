### Requirement: CTX-START-04 — Topics' own startup row reads the last turn and its rule conflicts

The `topics` row of the startup weight SHALL be measured from the last envelope
the server assembled for a turn, with the size of the tool list offered on it.
The row SHALL ask to send a message only while no turn has been assembled since
the server started. The contradictions the channel engine's registry reports
SHALL appear on the layer whose file or label they name.

#### Scenario: a turn was sent and two rules contradict each other
- **GIVEN** a turn assembled since the start, with a block from a file the registry names in a contradiction
- **THEN** the row SHALL show the measured layers, without asking for a message
- **AND** that layer SHALL carry the text of the contradiction
