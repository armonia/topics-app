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

#### Scenario: riavvio rinviato dagli agenti al lavoro
- **GIVEN** il server che rinvia `restart-when-idle` oltre la finestra di avvio (180 s) perché ci sono turni vivi
- **WHEN** gira `release.sh switch <sha>`
- **THEN** l'uscita SHALL essere 0 con `pending <sha>`, `current` SHALL restare su `<sha>` e nulla SHALL tornare indietro

#### Scenario: release che non si avvia
- **GIVEN** il server lanciato da `start-prod.sh` su una release che non risponde a healthz col suo commit entro la finestra di avvio
- **THEN** `scripts/release-boot-check.sh` SHALL rimettere `current` sulla release precedente, scriverlo nel log e fermare il server, che riparte sulla precedente

#### Scenario: pulizia dopo il rilascio
- **WHEN** `switch` o `deploy` riescono
- **THEN** `prune` SHALL tenere `current`, `previous`, ogni release da cui gira un processo vivo e al massimo altre 2

#### Scenario: ritorno al checkout
- **WHEN** gira `release.sh leave`
- **THEN** `public/` del checkout SHALL essere aggiornato al bundle della release in corso (o ricostruito dal checkout se il commit è diverso) prima del riavvio

#### Scenario: la finestra del guscio sullo stesso bundle del server
- **GIVEN** la modalità release accesa e l'app desktop che serve la finestra dal `public/` del checkout
- **WHEN** una release risponde a healthz sul suo commit al riavvio vero
- **THEN** `public/` del checkout SHALL ricevere il bundle di quella release (chunk nuovi aggiunti, quelli vecchi tenuti, `index.html` per ultimo), così un ricarico della finestra porta al bundle che il server annuncia e l'avviso «Build più recente pronta» non torna

#### Scenario: supervisore fuori dal checkout
- **GIVEN** la modalità release accesa
- **THEN** `start-prod.sh` SHALL rieseguirsi dalla release `current`, e watcher e controllo d'avvio SHALL girare dagli script di quella release
