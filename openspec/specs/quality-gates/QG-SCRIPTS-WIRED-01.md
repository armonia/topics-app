### Requirement: QG-SCRIPTS-WIRED-01 - Uno script che nessuno nomina, o una cartella troppo piena, è rosso

`check:gates-orfani` SHALL uscire 1 quando un programma sotto `scripts/` non è nominato dal codice di nessun altro file (package.json, un workflow, un sorgente) né da una riga di `scripts/hand-run.md` che dice chi lo lancia a mano e quando. Un commento, un test e un documento SHALL NOT contare come uso; un programma che serve solo ai test (fixture, `testdata/`, test-lib) è usato dal test che lo nomina. L'uscita è 1 anche, quando una riga di quella lista indica un file che non esiste, e quando una cartella sotto `scripts/` ha più di 40 file diretti. L'uscita è 1 anche quando manca un percorso chiamato da fuori del repository (`CALLED_FROM_OUTSIDE` in `scripts/script-wiring.ts`): un file spostato lascia lì un rimando. Una cartella che oggi è sopra la soglia SHALL avere un tetto scritto che può solo scendere. Il motivo: il 28/12 `scripts/` aveva 380 programmi sciolti, e niente distingueva un attrezzo in uso da una sonda scritta per una consegna e dimenticata.

#### Scenario: script nuovo che nessuno nomina
- **GIVEN** un ramo che aggiunge `scripts/sonda.ts` senza chiamarlo e senza riga in `scripts/hand-run.md`
- **WHEN** gira `check:gates-orfani`
- **THEN** esce 1 e nomina `scripts/sonda.ts`

#### Scenario: cartella oltre la soglia
- **GIVEN** un ramo che porta una cartella di `scripts/` oltre il suo limite
- **WHEN** gira `check:gates-orfani`
- **THEN** esce 1 e nomina la cartella, il numero di file e il limite

#### Scenario: percorso chiamato da fuori che sparisce
- **GIVEN** un ramo che sposta `scripts/pinned-bun.sh` senza lasciare un rimando
- **WHEN** gira `check:gates-orfani`
- **THEN** esce 1 e nomina `scripts/pinned-bun.sh`

#### Scenario: nominato solo da un commento o da un test
- **GIVEN** `scripts/sonda.ts` nominato solo in un commento e nel suo test
- **WHEN** gira `check:gates-orfani`
- **THEN** esce 1 e nomina `scripts/sonda.ts`

> Tests: `scripts/script-wiring.test.ts`.
