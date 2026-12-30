### Requirement: GATE-47 — Senza evidenza la suite e2e non filma il primo tentativo

Senza `E2E_EVIDENCE=1` né `E2E_VIDEO=1`, `playwright.config.ts` SHALL registrare il video di un test SOLO dal primo
ritentativo (`on-first-retry`), in ogni progetto che imposta `video`. SHALL NOT filmare tutto per buttare poi le clip
dei verdi (`retain-on-failure`): sugli stessi 60 file e sullo stesso runner quella registrazione costava il 12,8% del
tempo (quattro coppie A/B, corsa 52795680282: da -6,3% a -20,3%; carico medio da 6,97 a 5,29; zero rossi). Una spec
che deve consegnare una clip SHALL chiederla da sé (`test.use({ video })` o `recordVideo`). Il prezzo dichiarato: di
un rosso resta il video dei ritentativi, non del primo tentativo.

#### Scenario: giro senza evidenza
- **WHEN** la suite gira senza `E2E_EVIDENCE` e senza `E2E_VIDEO`
- **THEN** ogni progetto registra in `on-first-retry`, alla misura del suo viewport

#### Scenario: consegna con evidenza
- **WHEN** la suite gira con `E2E_EVIDENCE=1`
- **THEN** ogni test e' filmato, come prima
