### Requirement: GATE-48 - Un rosso della notturna apre una card
La notturna e2e (`e2e-nightly.yml`) SHALL preparare il turn host Rust prima di lanciare i test, e su `main` SHALL scrivere il suo esito in `nightly-red.json` sul ramo `ci-state`, senza aprire né commentare issue. La board che guarda la CI di `main` SHALL aprire una card per ogni file di spec rosso. Finché quella card è aperta le notti successive SHALL aggiungere solo i test che non nomina; chiusa, SHALL tornare solo per una notte partita dopo la chiusura. Un giro fallito senza test rossi SHALL aprire una card sul giro.

#### Scenario: un file rosso
- **WHEN** la notturna pubblica due test rossi di `a.spec.ts`
- **THEN** nasce una sola card che li nomina, e la spazzata seguente non aggiunge niente

#### Scenario: rosso senza nomi
- **WHEN** l'esito è `failure` e non nomina nessun test
- **THEN** nasce una card sul giro della notturna
