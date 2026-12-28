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
dispatcher e lavori programmati fermi. Il punto debole resta la distanza da `main`: il 26/12,
a porting appena finito, erano già entrate altre tre PR in `server/`
(`before-switch-on.md`). Finché `server/` cambia più in fretta del porting, la
finestra di accensione va preceduta da un congelamento di `server/`.

Il solo pezzo da accendere prima è quello già su `main` e spento: porta
d'ingresso e cancello (`rustFrontEnabled`, `rustGateEnabled`). È codice che il
server finale usa, e si spegne da impostazione. Senza il binario sul Mac
l'impostazione non fa niente (`listen.ts` risponde `notBuilt`), quindi prima il
binario.

Lo stesso vale per le fette già servite davanti a Bun (`rustSlices`): qualche
giorno accese una alla volta, prima del salto, costano poca memoria e si
spengono singolarmente.

## Cosa è già provato (27/12, Linux)

- Un solo server per volta: con Bun acceso il server Rust esce con «Another
  Topics server is already running», e al contrario lo stesso.
- Da database vuoto Bun e Rust creano lo stesso schema e le stesse 343
  migrazioni per nome. Rust apre il file di Bun, poi Bun lo riapre.
- `/__daemon/idle` e `restart-when-idle` rispondono senza Bun, e il processo si
  chiude pulito.
- Contratto sull'albero con tutti i rami (27/12): senza Bun 2257 verdi, 0
  rossi; con Bun dietro, nelle quattro configurazioni della CI, 0 rossi.
- La ripresa dei turni dopo un riavvio, graceful o con kill
  (`server-rs/tests/resume_after_restart.rs`).
- Il watcher non taglia un'attesa voluta: `restart-when-idle` tiene fresco
  `reload-deferred`, il file che `server-watch.sh` legge.
- Un lavoro programmato che la persona non ha firmato non risulta approvato al
  ritorno su Bun (`unsigned_start`, `switched_off_by` scritti come fa Bun), e
  Rust rilegge quel giudizio a ogni avvio (`schedule/unsigned.rs`).
- **Un lavoro scaduto non parte due volte nel passaggio**: la corsa già scritta
  con quella scadenza, in qualunque stato la lasci un server morto a metà, non
  si ripete, e un arretrato di tre giorni parte una volta sola
  (`a_due_time_the_other_server_wrote_down_is_not_run_again`,
  `an_old_backlog_runs_once`, rossi con una chiave che non è la scadenza).

## Prima di accendere, in ordine

| # | cosa | fatto quando | chi | stima |
| --- | --- | --- | --- | --- |
| 1 | Unire `topics/rust-port` in `main`, spento (contiene `main` salvo gli ultimi commit, due già ripresi) | CI di `main` verde | agente | una card |
| 2 | Ogni release ha il suo programma Rust: **fatto** il 27/12 (RUSTSRV-11). Chiave = alberi git di `native/`, `server-rs/` e `server/db/migrations`. Stessa chiave: si riusa. Chiave nuova: `release.sh` prende l'artefatto di una corsa «Rust server» con quella chiave e con verdi il build di questa macchina, i test su Linux e i due contratti e lo tiene in `~/.topics/server-rs/<chiave>/`; se non c'è, la release aspetta (uscita 5, motivo in `release.log`) e il giro dopo riprova. Il supervisore rifiuta un'altra chiave e torna a Bun; `healthz` dichiara `commit` (release) e `programCommit`. Rust spento: come prima | prove con `gh` e server finti (`scripts/server-program.test.ts`). **Manca una corsa «Rust server» verde**: senza, nessuna release con chiave nuova si accende. Non provato sul Mac né con un artefatto vero | agente | fatto; la corsa verde è la riga 5 |
| 2b | Binario sul Mac (`TOPICS_RUST_FRONT_BIN`), poi porta e cancello su Bun | `status` dice `serving`, richieste nel log, 3 giorni senza un rifiuto sbagliato | agente sul Mac, sì di Attilio | mezz'ora |
| 3 | Portare o rinunciare per iscritto ciò che resta in `before-switch-on.md` (al 27/12 sera: browser sul PC, #5970) e le PR entrate dopo l'ultima fusione. Prima dell'accensione serve la riga 2 in produzione. `server/` non è inerte: da lì Rust legge le migrazioni e avvia il ponte AI e l'MCP. Il rifiuto di partire con migrazioni ignote è fatto (RUSTSRV-09) | ogni riga: portata, o rinunciata per iscritto | agente | una card |
| 4 | Rotte a 501 e contratto senza Bun: **fatto** il 26/12 | 0 rossi fuori da `s6-test` (misurato) | agente | fatto |
| 5 | `server-rs` verde sui quattro bersagli, e i test **eseguiti** su Apple Silicon | ultima CI (`ae081225`, 26/12): compila sui quattro; test rossi solo su Mac Intel (8, fra cui uno del browser noto) e Windows (7), cause curate e non rimisurate; arm64 si compila e basta. **I test eseguiti su arm64 sono bloccanti** | agente | una o due card |
| 6 | Supervisore che sceglie Bun o il binario e ritorno: **fatto su Linux con un server finto**. Il binario per release è la riga 2; l'artefatto ha solo server e turn host, servono anche Node, `node_modules` e il PATH di launchd per il ponte AI | provato sulla copia, andata e ritorno | agente sul Mac | una card |
| 7 | Sentinella (`scripts/server-sentinel.ts`): **fatta** | ogni soglia provata facendola scattare (su Linux) | agente | fatto |
| 8 | Contare i lavori accesi senza la persona: `SELECT COUNT(*) FROM scheduled_jobs WHERE enabled = 1 AND deleted_at IS NULL AND unsigned_start IS NOT NULL`. Rust li giudica a ogni avvio come Bun; il numero serve a sapere chi guardare la prima ora | ogni lavoro contato ha girato, o il rifiuto dice perché | agente sul Mac | 10 minuti |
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
   nessun processo doppio, sotto i 2 minuti;
5. un `kill -9` del server Rust con turni vivi e poi Bun: la ripresa è provata
   solo da Rust a Rust, e la sentinella che ferma un server muto non aspetta nessuno.

## Il giorno

1. `bun run scripts/rust-port/db-check.ts` sul database vivo (sola lettura) e il
   conteggio della riga 8.
2. Dispatcher e lavori programmati in pausa. Copia di sicurezza del database.
3. Il supervisore (`start-prod.sh`) riavviato una volta da un checkout che
   legge l'interruttore. Poi `bun run server:rust`:
   prende dalla CI il programma della release in servizio, copia il database, scrive `~/.topics/server-engine` e chiede
   a Bun il riavvio quando è fermo, con `zeroTurns=1`. Un riavvio di Bun da solo
   **non accende niente**. `TOPICS_RUST_FRONT_BIN` indica un programma già
   scaricato, rifiutato se la sua chiave non è quella della release.
4. Un'ora guardata con la sentinella, poi si riaprono dispatcher e lavori, poi
   24 ore.

Chi: un agente sul Mac, dopo il sì di Attilio. Stima: 5 minuti il passaggio, 2
minuti il ritorno (non misurati sul Mac). La prima finestra dura 24 ore, e si
chiude bene se nessuna soglia qui sotto è scattata, i lavori della riga 8 hanno
girato e una card è andata dal lancio al merge.

## Cosa fa tornare indietro

Ne basta uno. Il ritorno automatico è al Rust precedente (sotto); quello a mano
a Bun è la variabile del supervisore e un riavvio. Il database resta quello. La copia si ripristina solo se l'integrità non è `ok`,
perché butta il lavoro fatto nel frattempo. Chi legge e agisce è la sentinella
(riga 7); le prime due righe le vede una persona o l'agente che guarda.

| segnale | soglia | dove si legge |
| --- | --- | --- |
| turno perso senza un riavvio chiesto | 1 | chat, log |
| agente che fa ciò che il suo livello vieta, o dispositivo estraneo ammesso | 1 | chat, log del cancello |
| `PRAGMA integrity_check` | diverso da `ok` | `db-check.ts` |
| uscita non chiesta del processo | 2 in un'ora | sentinella |
| `healthz?query=1` non 200 | 3 di fila, a 10 s | sentinella, che prima di fermarlo salva cosa stava facendo in `~/.topics/logs/server-engine/` |
| `[solo] not ported` (ogni rotta di Bun che qui nessuno serve; un indirizzo inventato no) | 3 rotte diverse nella prima ora | sentinella, dal log |
| memoria o CPU del server | sopra 1400 MB o il 100% di un core per 30 minuti (uso vero il 28/12: Bun 82% e 1,5-2,9 GB, Rust 45-90% e 0,6-0,85 GB) | sentinella, da `ps` |

## La critica

Un agente che non ha lavorato al porting ha attaccato la prima stesura, leggendo
il codice. Accolto: il ritorno non costa quanto una fetta; il watcher avrebbe
tagliato i turni (corretto); radice sbagliata in modalità release; porta e
cancello senza binario non provano niente; soglie che nessuno leggeva; prova
sulla copia non isolata; `main` avanti; artefatto non autosufficiente.
Ridimensionato: «un agente può far girare un lavoro non controllato» non è vero
sotto Rust, che rifiuta con 403 a chiunque non sia la persona di accendere o
cambiare un lavoro acceso (`schedule/routes.rs`); vero invece che le due colonne
non si scrivevano e che Rust non rileggeva il giudizio di quelli nati in Bun
(corretti tutti e due).

Una seconda critica, il 27/12, di un altro agente estraneo al porting. Accolto,
dopo verifica nel codice: il passo «riavvia Bun» non accendeva Rust (riscritto);
dopo un merge in release mode nessun rilascio partiva (collegato); il binario è
fisso mentre il codice attorno cambia (riga 2, rilasci fermi); la soglia delle
rotte non portate non poteva scattare (corretta); la copia fallita non fermava
l'avvio (corretta); i due documenti si contraddicevano sui lavori non firmati
(corretto). Restano ipotesi, messe nella prova sulla copia: il ritorno dopo un
`kill -9` e le migrazioni di un binario più nuovo della release di Bun. Il suo
giudizio sulla strada: per chat, board e dispatcher «tutto insieme» è
ragionevole, con porta, cancello e fette accese prima.

## Si torna al Rust precedente (RUSTSRV-13)

Un server Rust guasto (controllo all'avvio o sentinella) lascia il posto al
**programma Rust precedente** che aveva passato il controllo, sulla sua release,
con lo stesso stato e lo stesso database. Bun resta l'ultima spiaggia, solo
quando nessun programma Rust precedente è lanciabile: la prima accensione, o un
checkout senza release in cui le migrazioni sono andate avanti. Resta finché Bun
c'è (la regia lo tiene fino a 7 giorni di Rust acceso); poi quel ramo va tolto.

- Il programma è in `~/.topics/server-rs/<chiave>/`, il registro in
  `~/.topics/server-rs/versions.json` (scrittura atomica); `release.sh` non pota
  le release a cui si può tornare.
- Tempi misurati su Linux, su una copia, con programmi finti
  (`scripts/server-previous.test.ts`): 4,5 s se il programma nuovo esce subito,
  45 s se resta appeso. Non misurato sul Mac. Un server guasto dopo il primo
  minuto lo vede la sentinella, con i suoi tempi (tre controlli a 10 s).
- La finestra d'avvio è 35 s quando c'è dove tornare: una migrazione che dura di
  più fa giudicare guasto un programma sano (`TOPICS_ENGINE_BOOT_S` la allunga,
  `bun run server:rust` riprova).
- **Il database con migrazioni nuove**: il programma vecchio lo apre, non applica
  e non toglie niente, ma lo schema nuovo non lo conosce. Regge con tabelle e
  colonne aggiunte; una migrazione che rinomina, toglie o aggiunge `NOT NULL`
  senza default romperebbe il ritorno. La copia `before-rust.db` non si
  ripristina da sola.

## Cosa resta del codice

- Riga 3, il rifiuto: fatto (RUSTSRV-09, `server-rs/tests/newer_checkout.rs`).
- Riga 7, la sentinella: fatta (RUSTSRV-10, `scripts/server-sentinel.ts`, ogni
  soglia in `scripts/server-sentinel.test.ts`). Turno perso e agente oltre il
  suo livello restano a chi guarda. Con integrità rotta la copia si ripristina a
  mano: il verdetto ne dice il percorso.
- Righe 2 e 6: la scelta nel supervisore e il ritorno sono provati su Linux con un
  server finto, e così il programma per release; manca la prova sul Mac.
- I gesti ancora non collegati sono il punto 2 di `before-switch-on.md`: vanno
  portati, o rinunciati per iscritto, prima della riga 1.
