### Requirement: QG-SCRIPTS-WIRED-01 - Uno script che nessuno nomina, o una cartella troppo piena, è rosso

`check:gates-orfani` SHALL uscire 1 quando un programma sotto `scripts/` non è nominato da nessun altro file che non sia il suo test o la documentazione (package.json, un workflow, un sorgente, oppure una riga di `scripts/hand-run.md` che dice chi lo lancia a mano e quando), quando una riga di quella lista indica un file che non esiste, e quando una cartella sotto `scripts/` ha più di 40 file diretti. Una cartella che oggi è sopra la soglia SHALL avere un tetto scritto che può solo scendere. Il motivo: il 28/12 `scripts/` aveva 380 programmi sciolti, e niente distingueva un attrezzo in uso da una sonda scritta per una consegna e dimenticata.

#### Scenario: script nuovo che nessuno nomina
- **GIVEN** un ramo che aggiunge `scripts/sonda.ts` senza chiamarlo e senza riga in `scripts/hand-run.md`
- **WHEN** gira `check:gates-orfani`
- **THEN** esce 1 e nomina `scripts/sonda.ts`

#### Scenario: cartella oltre la soglia
- **GIVEN** un ramo che porta una cartella di `scripts/` oltre il suo limite
- **WHEN** gira `check:gates-orfani`
- **THEN** esce 1 e nomina la cartella, il numero di file e il limite

> Tests: `scripts/script-wiring.test.ts`.
