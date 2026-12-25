### Requirement: KANBAN-OTHER-BOARD-CARD-01 — una card di un altro progetto non risulta «non trovata»

Quando `get_task` riceve l'id (intero o breve) di una card che sta sulla board di un altro progetto, la risposta SHALL dire che la card esiste, in quale progetto e con che stato (archiviata compresa), e SHALL NOT dire «task not found». Lo status resta 404 con code `other_project`, senza il contenuto della card e senza allargare i permessi di modifica. Un id che non esiste da nessuna parte SHALL restare «task not found».

#### Scenario: card chiusa in un altro progetto
- **GIVEN** una card `done` sulla board di un altro progetto
- **WHEN** l'agente chiama `get_task` con il suo id
- **THEN** la risposta SHALL nominare il progetto e lo stato `done`

#### Scenario: id inesistente
- **WHEN** l'agente chiama `get_task` con un id che nessuna card ha
- **THEN** la risposta SHALL essere 404 «task not found»

> Tests: `server/routes/tasks.other-board.test.ts`.
