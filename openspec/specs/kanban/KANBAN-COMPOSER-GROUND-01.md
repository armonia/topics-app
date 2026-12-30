### Requirement: KANBAN-COMPOSER-GROUND-01 — il campo della bacheca copre le card che ha sotto

Il campo «Descrivi un task» galleggia sopra le card. Anche nell'app nativa, dove la
finestra è di vetro, il suo fondo SHALL essere quasi pieno (almeno 0,9), in chiaro e in
scuro: le parole delle card sotto NON SHALL leggersi attraverso le sue. Il campo della
chat, che sotto ha il vetro e non un testo, resta com'è.

#### Scenario: il campo sopra una card, nell'app nativa
- **GIVEN** la bacheca nell'app nativa, con una colonna che scorre sotto il campo
- **THEN** il fondo del campo copre almeno il 90%, nei due temi

> Tests: `tests/e2e/board-composer-ground.spec.ts`.
