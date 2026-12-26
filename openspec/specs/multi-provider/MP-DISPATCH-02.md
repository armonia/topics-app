### Requirement: MP-DISPATCH-02 — Global default engine and fallback order

A board with no model or fallback order of its own SHALL take the global ones, set on `PATCH /api/all-boards/settings` or in the general dispatch settings. A board's own value SHALL win. With no global value, the model SHALL be Automatic and the fallback order the built-in one.

#### Scenario: A new board inherits the global default
- **GIVEN** a global default model and fallback order
- **WHEN** a board with no value of its own is read
- **THEN** it reports the global model and order
- **AND** a board with its own values reports its own.
