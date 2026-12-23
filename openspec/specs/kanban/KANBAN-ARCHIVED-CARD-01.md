### Requirement: KANBAN-ARCHIVED-CARD-01 — una card archiviata non sembra viva

`get_task` (e `get_global_task`) SHALL dire che la card è archiviata e, quando è stata unita, in quale card. `update_task`, `update_global_task`, `wait_for_condition` e `review_task` SHALL rifiutare una card archiviata con 409 `task_archived`, dicendo lo stesso, senza cambiare nulla. I commenti restano permessi.

#### Scenario: rimettere in todo una card unita
- **GIVEN** una card unita in un'altra, quindi archiviata
- **WHEN** l'agente chiama `update_task` con `status: todo`
- **THEN** la risposta SHALL essere 409 con la card superstite, e la card SHALL restare com'era

> Tests: `server/mcp/card-tools.test.ts`.
