### Requirement: KANBAN-REFUSAL-01 — A connection that is refused is not a refusal of the model

A turn that ends because a machine refused the connection SHALL be an error, tried again like any other. Only the
model's own no SHALL end a turn as a refusal, which sends its card to the person without another try.

#### Scenario: the network says «connection refused»
- **WHEN** the error of a turn reads «connection refused», «refused to connect» or «actively refused it»
- **THEN** the turn ends as an error, and the card keeps its tries

#### Scenario: both in one error
- **WHEN** the same text also says that the model refused
- **THEN** it is a refusal
