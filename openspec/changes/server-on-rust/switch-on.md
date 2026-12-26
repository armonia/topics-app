# Piano di accensione

## Scelta: un salto solo, con ritorno a Bun

| | tutto insieme, ritorno a Bun | a pezzi, Bun dietro |
| --- | --- | --- |
| cosa copre | tutto | porta, cancello, `files`, `people`, `usage`, `machine`, `agents`, `metering`, `mcp`, socket, `prefs`, terminali, browser. `chat-api` e `tasks-api` con Bun dietro non dichiarano rotte: chat, board e dispatcher (S11 e S12, la parte più grossa) esistono solo senza Bun |
| codice provato | quello che resterà | per chat e board nessuno; per il resto un aggancio diverso da quello finale |
| annullare | un riavvio con Bun sullo stesso database | un riavvio senza la fetta |
| costo nel mezzo | nessuno | due processi: 19-44 MB in più, e sulla sola `files` la CPU della fase file e git raddoppiata (tasks.md, S3) |

**Perché il ramo unico va bene, e a che condizione.** Il piano per fette
annullabili è diventato un ramo unico perché chat, board e dispatcher
condividono stato in memoria e tabelle: le loro crate sono collegate solo nel
server senza Bun (`native/server-app`). Spezzarli ora vorrebbe dire scrivere un
secondo aggancio, da buttare, per ogni scrittura che attraversa il confine. Non
è una decisione che risulti scritta. Regge per chat e board, ma annullare il
server intero non costa quanto annullare una fetta: cambiano insieme lavori
programmati, turni vivi e supervisore. Regge solo se il ritorno è stato provato
con quelle tre cose in piedi (riga 9) e se la prima finestra è breve, con
dispatcher e lavori programmati fermi. Non regge per la distanza da `main`: il
26/12 `main` è 28 commit avanti, con una migrazione che il binario non ha
(`20261226090000-task-fault-reporters`).

Il solo pezzo da accendere prima è quello già su `main` e spento: porta
d'ingresso e cancello (`rustFrontEnabled`, `rustGateEnabled`). È codice che il
server finale usa, e si spegne da impostazione. Senza il binario sul Mac
l'impostazione non fa niente (`listen.ts` risponde `notBuilt`), quindi prima il
binario.

## Cosa è già provato (26/12, Linux)

- Un solo server per volta: con Bun acceso il server Rust esce con «Another
  Topics server is already running», e al contrario lo stesso.
- Da database vuoto Bun e Rust creano lo stesso schema e le stesse 343
  migrazioni per nome. Rust apre il file di Bun, poi Bun lo riapre.
- `/__daemon/idle` e `restart-when-idle` rispondono senza Bun, e il processo si
  chiude pulito.
- Contratto senza Bun, dopo il porting delle rotte a 501: fuori dai ganci di
  prova (`s6-test`) restano rossi solo le righe delle board (`/api/all-boards/*`,
  il feed, `dispatchAttempts` e `orphanedMembers`) e `/api/usage/card-actions`
  (riga 4).
- Il watcher non taglia un'attesa voluta: `restart-when-idle` tiene fresco
  `reload-deferred`, il file che `server-watch.sh` legge.
- Un lavoro programmato che la persona non ha firmato non risulta approvato al
  ritorno su Bun (`unsigned_start`, `switched_off_by` scritti come fa Bun).

## Prima di accendere, in ordine

| # | cosa | fatto quando | chi | stima |
| --- | --- | --- | --- | --- |
| 1 | Unire `topics/rust-port` in `main`, spento | CI di `main` verde | agente | una card |
| 2 | Binario sul Mac (`TOPICS_RUST_FRONT_BIN`), poi porta e cancello su Bun | `status` dice `serving`, richieste nel log, 3 giorni senza un rifiuto sbagliato | agente sul Mac, sì di Attilio | mezz'ora |
| 3 | Riportare i commit di `main` entrati dopo l'ultima fusione, e decidere le funzioni non portate (`before-switch-on.md`). Fino all'accensione e per la prima settimana, ogni unione in `server/` o nelle migrazioni si riporta lo stesso giorno: dopo l'accensione `server/` è inerte | ogni riga: portata, o rinunciata per iscritto; il server rifiuta di partire se il checkout ha migrazioni che il binario non ha | agente | 2-4 card |
| 4 | Rotte a 501 senza Bun (`/api/system/health`, `/api/hub-live`, `/api/tabs/resolve`, `/api/external-sessions`), compressione verso un dispositivo appaiato, codici d'accesso (card 6dcd4484) | contratto senza Bun: 0 rossi fuori da `s6-test` | agente | una card |
| 5 | `server-rs` verde sui quattro bersagli, e i test **eseguiti** su Apple Silicon | oggi: 6 rossi sul Mac Intel; arm64 si compila e basta | agente | una o due card |
| 6 | Supervisore: `scripts/start-prod.sh` sceglie Bun o il binario da una variabile, con `TOPICS_RUST_SOLO=1` e `TOPICS_FRONT_ROOT=$RUN_DIR` (senza, in modalità release gira il checkout e `release-boot-check.sh` torna indietro). Binario per release, dalla CI (tenuto 7 giorni: copiarlo fuori). L'artefatto ha solo server e turn host: servono anche Node, `node_modules` e il PATH di launchd per il ponte AI. Il watcher chiama `restart-when-idle` | provato sulla copia, andata e ritorno | agente sul Mac | una o due card |
| 7 | Sentinella: uno script che misura le soglie qui sotto, decide e rimette Bun, anche col server bloccato. Il supervisore oggi non conta le uscite né interroga `healthz` | ogni soglia provata facendola scattare | agente | una card |
| 8 | Zero lavori avviati senza la persona: `SELECT COUNT(*) FROM scheduled_jobs WHERE enabled = 1 AND deleted_at IS NULL AND unsigned_start IS NOT NULL`. Rust non rilegge quel giudizio (né la politica diventata più stretta, né la chat più larga) | 0, o i lavori rifirmati dalla persona | agente sul Mac | 10 minuti |
| 9 | Prova sulla copia (sotto) | tutti i numeri a zero | agente sul Mac | una giornata |

## Prova sulla copia

Sul Mac, con `TOPICS_HOME`, dati **e repository clonati** propri, i percorsi dei
progetti riscritti sui cloni, `TOPICS_QUIET=1`, lavori programmati e invii
spenti. Una copia del database vero con i percorsi veri farebbe lavorare gli
agenti sui worktree vivi.

1. due copie del database; una la migra Bun, l'altra Rust;
2. `bun run scripts/rust-port/db-check.ts <copia-bun> <copia-rust>`: integrità
   `ok`, 0 celle di testo non UTF-8, e nessuna differenza salvo
   `schema_migrations` (l'ora di applicazione);
3. una giornata di turni veri, con tre riavvii a metà turno e terminali aperti;
4. andata e ritorno **con turni, terminali e lavori vivi**: nessun turno perso,
   nessun processo doppio, sotto i 2 minuti.

## Il giorno

1. `bun run scripts/rust-port/db-check.ts` sul database vivo (sola lettura) e il
   conteggio della riga 8.
2. Dispatcher e lavori programmati in pausa. Copia di sicurezza del database.
3. `POST /__daemon/restart-when-idle?zeroTurns=1` su Bun (senza `zeroTurns` non
   aspetta i turni che sa riadottare, e Rust non è provato a riadottarli); il
   supervisore riparte col binario.
4. Un'ora guardata con la sentinella, poi si riaprono dispatcher e lavori, poi
   24 ore.

Chi: un agente sul Mac, dopo il sì di Attilio. Stima: 5 minuti il passaggio, 2
minuti il ritorno (non misurati sul Mac).

## Cosa fa tornare indietro

Ne basta uno. Il ritorno è la variabile del supervisore e un riavvio; il
database resta quello. La copia si ripristina solo se l'integrità non è `ok`,
perché butta il lavoro fatto nel frattempo. Chi legge e agisce è la sentinella
(riga 7); le prime due righe le vede una persona o l'agente che guarda.

| segnale | soglia | dove si legge |
| --- | --- | --- |
| turno perso senza un riavvio chiesto | 1 | chat, log |
| agente che fa ciò che il suo livello vieta, o dispositivo estraneo ammesso | 1 | chat, log del cancello |
| `PRAGMA integrity_check` | diverso da `ok` | `db-check.ts` |
| uscita non chiesta del processo | 2 in un'ora | sentinella |
| `healthz?query=1` non 200 | 3 di fila, a 10 s | sentinella |
| `[solo] not ported` | 3 rotte diverse nella prima ora | sentinella, dal log |
| memoria o CPU del server | sopra 956 MB o il 37% di un core per 30 minuti (Bun vivo il 23/12) | sentinella, da `ps` |

## La critica

Un agente che non ha lavorato al porting ha attaccato la prima stesura, leggendo
il codice. Accolto: il ritorno non costa quanto una fetta; il watcher avrebbe
tagliato i turni (corretto); radice sbagliata in modalità release; porta e
cancello senza binario non provano niente; soglie che nessuno leggeva; prova
sulla copia non isolata; `main` avanti; artefatto non autosufficiente.
Ridimensionato: «un agente può far girare un lavoro non controllato» non è vero
sotto Rust, che rifiuta con 403 a chiunque non sia la persona di accendere o
cambiare un lavoro acceso (`schedule/routes.rs`); vero invece che le due colonne
non si scrivevano (corretto) e che Rust non rilegge il giudizio di quelli nati
in Bun (riga 8).

## Cosa resta del codice

- Riga 3, il rifiuto: fatto (RUSTSRV-09, `server-rs/tests/newer_checkout.rs`).
- Riga 7, la sentinella: fatta (RUSTSRV-10, `scripts/server-sentinel.ts`, ogni
  soglia in `scripts/server-sentinel.test.ts`). Turno perso e agente oltre il
  suo livello restano a chi guarda. Con integrità rotta la copia si ripristina a
  mano: il verdetto ne dice il percorso.
- Riga 6: la scelta nel supervisore e il ritorno sono provati su Linux con un
  server finto; mancano il binario per release dalla CI e la prova sul Mac.
