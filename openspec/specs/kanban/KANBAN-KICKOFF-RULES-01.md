### Requirement: KANBAN-KICKOFF-RULES-01 - A board's rules for its agents are edited in its settings

The board settings SHALL offer a text field for the board's `kickoffRules`, one
rule per line, saved when the field is left. The stored text SHALL come back
after a reload.

#### Scenario: the rules survive a reload

- **GIVEN** the settings of a board
- **WHEN** a person writes two rules, leaves the field and reloads
- **THEN** the field holds the same two rules
