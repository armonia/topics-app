### Requirement: KANBAN-LIST-TASKS-01 — list_tasks torna righe corte

`list_tasks` SHALL tornare una riga per card con id breve, stato, titolo, macchina e motivo dell'attesa, con i filtri `status` e `query` (titolo, descrizione o inizio dell'id), e SHALL restare sotto 10.000 caratteri qualunque sia la board. Quando taglia, SHALL dire quante righe mancano.

#### Scenario: board lunga
- **GIVEN** una board con 300 card
- **WHEN** l'agente chiama `list_tasks`
- **THEN** la risposta SHALL essere sotto 10.000 caratteri, con le card in review per prime e il conteggio delle mancanti

> Tests: `server/mcp/card-tools.test.ts`.
