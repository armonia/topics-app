### Requirement: KANBAN-CARD-MEASURE-01 — la riga delle misure resta nel suo riquadro

La riga di una card con modello, tempo, consumo e ultimo aggiornamento SHALL stare dentro
il suo riquadro a ogni larghezza. Dove le misure e una data intera non stanno insieme,
la data SHALL andare a capo per prima; nessuna parte è tagliata.

#### Scenario: una data intera in una colonna stretta
- **GIVEN** una card chiusa da giorni, con tempo, token e quota
- **WHEN** la bacheca è larga 1440, 1280, 834 o 390
- **THEN** nessuna riga delle misure è più larga del suo riquadro

> Tests: `tests/e2e/board-card-measure.spec.ts`.
