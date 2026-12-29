### Requirement: KANBAN-REVIEW-TOOL-01 — il verdetto su una card in revisione ha uno strumento

`review_task` SHALL dare il verdetto (unire o rimandare con il motivo) sulla card in review chiamando la stessa rotta della board usata finora, con le credenziali della sessione: stessi controlli, stessa firma, nessun `force`. Non SHALL essere offerto all'agente di una card né al coordinatore globale, e una chat che chiede il permesso SHALL chiederlo anche per questo strumento.

La descrizione dello strumento, uguale nel server Bun e in quello Rust, SHALL dire a chi revisiona due cose: se dopo il diff e la barra restano solo controlli in corso, chiamare `wait_for_pr` con `until=checks_done` e chiudere il turno, senza sleep né attese ripetute; per provare un singolo file di test del ramo, usare il comando `review-test` se presente sulla macchina.

#### Scenario: verdetto rifiutato
- **GIVEN** una card in review senza l'ok a vista di una persona, o con i check rossi
- **WHEN** l'agente chiama `review_task` con `merge`
- **THEN** la rotta SHALL rifiutare e la card SHALL restare in review

#### Scenario: chi revisiona legge come aspettare e come provare un test
- **GIVEN** il catalogo degli strumenti del server Bun o di quello Rust
- **WHEN** si legge la descrizione di `review_task`
- **THEN** SHALL nominare `wait_for_pr` con `until=checks_done` e il comando `review-test` se presente sulla macchina

> Tests: `server/mcp/card-tools.test.ts`, `server/mcp/review-mandate.test.ts`.
