### Requirement: AUTO-07 — «Annulla» annulla
Cancelling the form of an automation SHALL drop the text typed in it. A kept text whose saved value changed meanwhile SHALL NOT be written over it until the person chooses.

#### Scenario: Cancel, then change the hour
- **WHEN** a person types a new text, cancels, and reopens the form to change the hour
- **THEN** the saved text is shown and kept
