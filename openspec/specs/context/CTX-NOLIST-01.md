### Requirement: CTX-NOLIST-01 — Il motore nativo non riceve l'elenco dei file del progetto

Il contesto di un turno nativo SHALL dire il progetto e la sua cartella senza elencarne i file: il motore ha gli strumenti per guardarla. Gli altri motori SHALL continuare a ricevere l'elenco quando il progetto non ha file di istruzioni.

#### Scenario: Progetto senza file di istruzioni
- **GIVEN** un progetto con file di dati e nessun CLAUDE.md
- **WHEN** un turno nativo compone il contesto
- **THEN** il messaggio inviato nomina la cartella del progetto e nessuno dei suoi file
