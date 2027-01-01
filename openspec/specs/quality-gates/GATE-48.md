### Requirement: GATE-48 - Un rosso della notturna apre una card
La notturna e2e (`e2e-nightly.yml`) SHALL preparare il turn host Rust prima di lanciare i test, e su `main` SHALL scrivere il suo esito in `nightly-red.json` sul ramo `ci-state`, senza aprire né commentare issue. La board del server Rust, che guarda già la CI di `main`, SHALL tenere per la notturna UNA card sola: aperta alla prima notte rossa con l'elenco dei file rossi (o del giro, se è fallito senza nominare un test), aggiornata con l'elenco delle notti seguenti, chiusa alla prima notte verde. Una card con una consegna in review NON SHALL essere chiusa dalla notte verde: lo dice sulla card. Chiusa, SHALL tornare solo per una notte partita dopo la chiusura.

#### Scenario: due file rossi
- **WHEN** la notturna pubblica rossi di `a.spec.ts` e `b.spec.ts`
- **THEN** nasce una sola card che li nomina, e la spazzata seguente non aggiunge niente

#### Scenario: notte verde
- **WHEN** la card è aperta e la notte seguente è verde
- **THEN** la card passa in done come chiusura di sistema
