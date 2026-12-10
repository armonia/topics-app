## ADDED Requirements

### Requirement: RELEASE-09 — Il server gira da una release immutabile, non dal checkout

Il server di produzione SHALL girare dalla cartella a cui punta `~/.topics/releases/current`, costruita da `scripts/release.sh build <sha>` a partire dal solo commit (worktree staccata, `bun install --frozen-lockfile`, bundle del client, cancello di reload, smoke di avvio), in sola lettura e marcata pronta (`.release-ok`) solo a fine build riuscita. Lo stato (DB, `ai-bridge/`, certificati, `.env`) SHALL restare fuori dalla release, nella radice di stato (`TOPICS_STATE_ROOT`), che non dichiara un'istanza di dati: socket e segreti restano quelli del server di prima. Il link `current` SHALL spostarsi con un rename atomico e solo verso una release pronta; `previous` SHALL tenere quella di prima; `release.sh rollback` SHALL rimetterla e riavviare.

#### Scenario: build rotta
- **GIVEN** un commit su cui l'installazione, il cancello o lo smoke falliscono
- **WHEN** gira `release.sh build` o `deploy`
- **THEN** l'uscita SHALL essere 3, `current` SHALL puntare alla stessa release di prima e la cartella incompleta SHALL sparire

#### Scenario: checkout sporco
- **GIVEN** il checkout sorgente su un altro ramo, con file modificati e non tracciati
- **WHEN** gira `release.sh deploy <sha>`
- **THEN** la release SHALL essere costruita dal commit `<sha>` e nulla del working tree SHALL bloccarla o entrarci

#### Scenario: modalità release accesa solo su una release pronta
- **GIVEN** `current` che punta a una cartella senza `.release-ok`
- **THEN** `scripts/release-run-dir.sh` SHALL uscire 1 e `start-prod.sh` SHALL avviare il server come prima

#### Scenario: un test non eredita la radice di stato
- **GIVEN** un processo di test figlio del server di produzione, con `TOPICS_STATE_ROOT` nell'ambiente
- **THEN** la sua radice di stato SHALL ignorarla
