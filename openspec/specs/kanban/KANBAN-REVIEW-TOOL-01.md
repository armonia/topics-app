### Requirement: KANBAN-REVIEW-TOOL-01 — il verdetto su una card in revisione ha uno strumento

`review_task` SHALL dare il verdetto (unire o rimandare con il motivo) sulla card in review chiamando la stessa rotta della board usata finora, con le credenziali della sessione: stessi controlli, stessa firma, nessun `force`. Non SHALL essere offerto all'agente di una card né al coordinatore globale, e una chat che chiede il permesso SHALL chiederlo anche per questo strumento.

#### Scenario: verdetto rifiutato
- **GIVEN** una card in review senza l'ok a vista di una persona, o con i check rossi
- **WHEN** l'agente chiama `review_task` con `merge`
- **THEN** la rotta SHALL rifiutare e la card SHALL restare in review

> Tests: `server/mcp/card-tools.test.ts`.
