### Requirement: KANBAN-SHEET-QUESTION-01 — L'immagine di consegna mostra una domanda a parole, mai il suo blocco

Quando l'ultima parola su una card è una domanda con le sue scelte, l'immagine di
consegna SHALL mostrarne il testo e le scelte. Il blocco ` ```question ` è il modo
in cui la domanda viaggia e NON SHALL comparire nell'immagine.

#### Scenario: la consegna finisce con una domanda
- **GIVEN** una card in review il cui ultimo commento contiene un blocco di domanda
- **WHEN** la board disegna l'immagine di consegna
- **THEN** si leggono la domanda e le scelte, senza apici né la parola `question`

> Tests: `native/server-app/src/wire/landing/records.rs`.
