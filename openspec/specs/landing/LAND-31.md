### Requirement: LAND-31 — Un primo rosso su test non toccati rimette la PR in coda una volta

Una PR uscita dalla merge queue per `failed_checks` SHALL tornare in coda (mutation `enqueuePullRequest`) invece di tornare alla card quando insieme: i log dei job rossi del gruppo nominano dei test falliti, la PR non tocca nessuno di quei file, la CI sulla testa della PR è verde e la testa non era già uscita per `failed_checks`. Il riaccodamento SHALL avvenire una sola volta per testa; in ogni altro caso vale LAND-23. La coda scarta il gruppo rosso, quindi il rilancio è un gruppo nuovo.

#### Scenario: primo rosso su un test non toccato
- **GIVEN** un gruppo di merge rosso su un test che la PR non tocca, con la CI della PR verde
- **WHEN** il land rilegge la PR uscita dalla coda
- **THEN** SHALL rimetterla in coda, restare in attesa e scriverlo nel thread della card

#### Scenario: secondo rosso sulla stessa testa
- **GIVEN** la stessa testa esce di nuovo per `failed_checks`
- **THEN** la card SHALL tornare all'agente con job, step e log, come oggi

#### Scenario: PR tolta e rimessa a mano più volte
- **GIVEN** la coda di una PR con più coppie uscita `manual` e nuovo ingresso sulla stessa testa
- **WHEN** il land rilegge la PR in uno qualunque di quegli stati
- **THEN** la board NON SHALL chiamare GitHub, e le uscite `manual` NON SHALL consumare il riaccodamento del primo `failed_checks`
