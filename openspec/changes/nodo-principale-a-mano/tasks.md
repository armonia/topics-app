# Tracce

Ore = stime ±30%, non misurate, prova inclusa. Stato **vero** su origin/main al 14/12 (`studio-2026-12.md` sez. 2): lo dà il codice o il test, non la casella. Ogni traccia chiude con la sua barra; ciò che è verde resta verde (`primary-role-two-servers-*`, `primary-switch*.test.ts`, `task-dispatcher-remote-node.test.ts`, `test_node_pool.py`). Totale aperto ≈ 197 h (F0 10, F1 46, F2 47, F3 78, F4 16).

Il disegno è cambiato il 14/12: **principale fisso sul server, Mac nodo** (proposal). Le tracce T0-T20 restano con il loro numero, ordinate in fasi. Ogni fase si chiude con un controllo che può fermare tutto (go/no-go).

## Già fatto (codice e test, mai eseguito dal vivo)

- [x] T0 Riattacco della corsa al riavvio (`server/services/task-dispatcher-remote-node.ts:1911`). Resta in T5b: i commenti scritti sul nodo a Mac spento (`seen` da `createdAt`).
- [x] T1 Ruolo ed epoca (`primary-role.ts`, `primary-fence.ts`, `boot/core.ts:64-65`).
- [x] T3 Deposito segreti, codice (`secret-store.ts`, elenco ammesso). Da popolare in T3b; la barra `pack`/`unpack` con un file di prova e nessun valore nei log né nel DB passa a T3b.
- [x] T4 Passaggio del DB con drain (`bun run primary switch`, `primary-switch*.ts`).
- [x] T9 `primary claim` e attesa al boot (`primary-claim.ts`, `primary-boot-hold.ts`). Due cose cambiano col disegno nuovo: l'attesa al boot non può aspettare nodi che dormono (T22, MACHINE-26), e il `claim` d'emergenza deve portare anche jarvis-channels dall'ultimo `pack` (T6). La prova vera è in F4.
- [x] T20 Insieme di lavoro del principale (`primary-switch-files.ts`).

## F0 Fattibilità, go/no-go (≈ 10 h)

- [ ] F0.1 **Turno vero da IP di datacenter** (parte iniziale di T2, 2 h). Si fa dal server con **un account a token da un anno (`auto-2` o `auto-3`), mai `auto-4` o `auto-5`**: un refresh fatto dal server ruoterebbe il loro token e scollegherebbe il Mac. Mai una chiave API. Barra, con l'uscita di tre controlli su quell'account: (1) `utilization5h`, letta dall'hub (`sb/acct.rs:50`, header `anthropic-ratelimit-unified-5h-utilization`), sale fra prima e dopo; (2) `api-spend.json` e il registro del ripiego a chiave non cambiano; (3) la risposta porta gli header `unified-*` dell'abbonamento e nessuna intestazione di chiave. **No-go:** se l'account viene rifiutato o segnalato, ci si ferma e si torna da Attilio.
- [ ] F0.2 **Prova a secco del principale sul server** (3 h). Una copia vera del DB (`VACUUM INTO`) va sul server e parte come principale su una porta di prova, con dispatcher, canali e cron spenti e la sua epoca isolata. Barra: avvio sotto 60 s, `integrity_check` ok, righe di `tasks`, `messages` e `topics` uguali alla sorgente, le API della board rispondono dal Mac in meno di 150 ms al 95° percentile.
- [ ] F0.3 **Replica anche su R2** (parte iniziale di T13, 3 h, **dopo la card 4c9304b3**, che chiude il ripristino corrotto: tutto il disegno poggia sul ripristino). Litestream del Mac scrive su iCloud **e** su R2, in un percorso suo e non in quello che il Litestream del nodo usa già (attivo dal 13/12, non abilitato al boot). Cifrata age. Barra: un ripristino da R2 sul server con il tempo misurato e i secondi di scritture persi scritti nell'esito.
- [ ] F0.4 **Capacità** (2 h, chiude la scelta 1). Si misurano 24 h di carico del nodo con `sar`: quanto lasciano libero la CI e le card. Barra: il numero scritto, e la scelta fra un server suo e il nodo permanente con un tetto alla CI.

## F1 Il server sta in piedi da solo (≈ 46 h)

- [ ] T14 **Guardiano e aggiornamento sul server** (MACHINE-18, 10 h).
  - Unità systemd con `Restart=always`, `WatchdogSec=30` e notifica `WATCHDOG=1` da un timer dell'event loop: un loop fermo oltre 30 s viene riavviato.
  - `MemoryHigh`/`MemoryMax` e `OOMScoreAdjust=-1000` su sshd.
  - Un controllo di salute esterno con una query vera.
  - Aggiornamento a un commit scelto con `restart-when-idle`, mai SIGKILL, e `gh auth` sul server.
  - Barra: `primary-watchdog.test.ts`; dal vivo, `kill -STOP` del server, riavvio entro 60 s e avviso sul canale.
- [ ] T13 **Replica fuori dal Mac** (MACHINE-17, 6 h, dopo 4c9304b3). Il principale replica solo su R2, con il servizio abilitato al boot (oggi `litestream-topics` sul nodo è `active` ma `disabled`). Ogni settimana un ripristino di prova su una copia, misurato, con esito sul canale. Barra: il test della MISURA di MACHINE-17 e due esiti settimanali verdi.
- [ ] T3b **Segreti sul server** (4 h). Si fa solo dopo la decisione nel Punto (card b9021874). Si popola l'elenco ammesso e nessun valore finisce nei log. Barra: `secret-read` legge tutto l'elenco e rifiuta un nome che non c'è.
- [ ] T21 **Il governor misura la macchina dove gira** (MACHINE-25, 6 h, insieme a snake/#3604, che ha la causa). Il giro ogni 10 s (`governor.ts:332` legge `ps`) non legge un'altra macchina. Il carico del Mac arriva come `resourceReport`, come per ogni nodo. Barra: il test nuovo `server/boot/governor.test.ts` della MISURA di MACHINE-25. Dal vivo, sotto 1 blocco del loop all'ora oltre 2 s, con la CI accesa.
- [ ] T22 **L'epoca vive fuori dalle macchine, e il riavvio non aspetta chi dorme** (MACHINE-26, 10 h). Oggi `primary-boot-hold.ts` tiene ferma ogni scrittura finché **tutti** i nodi accoppiati confermano, senza timer: con Mac e PC che dormono, ogni riavvio del server (watchdog, aggiornamento, OOM) bloccherebbe la board. L'epoca diventa un oggetto su R2 scritto solo con scrittura condizionale (`If-Match`, il testimone di `studio-2026-12.md` sez. 4). All'avvio il principale confronta la sua epoca con quella su R2: uguale = scrive subito, più alta altrove = si ritira. `primary switch` e `primary claim` scrivono l'epoca su R2 **prima** di agire, e un `claim` che perde la scrittura condizionale si ferma. Con R2 irraggiungibile resta l'attesa di oggi, con il banner. Barra: test con R2 finto: riavvio con Mac e PC muti = scrive entro 5 s; epoca su R2 più alta = ritiro; due `claim` insieme = ne vince uno. Mutazione: tornare all'attesa di tutti i nodi fa rosso il primo caso.
- [ ] T23 **Canali e cron seguono l'epoca** (6 h, dopo T22). jarvis-channels e il motore dei cron, all'avvio e ogni minuto, leggono l'epoca su R2: chi non è principale non apre il dispositivo WhatsApp, non risponde su Discord e non esegue cron con `host: principale`. Il caso da evitare: il server morto torna dopo un `claim` del Mac, e ci sono due dispositivi WhatsApp e cron doppi. Barra: test con due istanze e R2 finto: solo quella all'epoca giusta invia; la seconda logga «non principale» ed esce dal giro.
- [ ] T15 **Browser e lavori pesanti** (MACHINE-19, 4 h aperte; assorbe 3996520c e 0bf25a71): un tetto di memoria separato dalla CI, i pesanti a un nodo.

**Go/no-go F1:** il server di prova di F0.2, con T14 e T22 attivi e il dispatcher acceso su una board di prova, regge 7 giorni con riavvii provocati (`kill -STOP`, un aggiornamento, un OOM in un cgroup piccolo) senza mai restare fermo in attesa, e con il ripristino settimanale verde.

## F2 Ciò che segue il principale (≈ 47 h)

- [ ] T2 **Hub e account sul server** (10 h). hub-service su Linux senza `--keychain` e senza `--shed` (`ActiveStore::File`), ripiego a chiave API spento, conversione di `auto-4` e `auto-5` (scelta 3). La cartella `accounts/` si **sposta**: sul Mac i file diventano `.passato-<epoca>` e il suo hub si ferma, mai una copia viva per parte. Il Mac, da nodo, usa l'hub del server via tunnel come `ANTHROPIC_BASE_URL`. **Requisito abbonamento (Attilio, 17/11):** voci di `api-accounts.json` ignorate, nessuna chiave nel deposito, un account senza token OAuth o da un anno non entra nel pool. Barra: `cargo test` su Linux (`offload`); due hub non rinnovano mai lo stesso account (lock per epoca); con tutti gli account limitati l'hub risponde l'errore di limite e fa 0 chiamate al finto upstream con chiave; i 15 cron che usavano l'hub locale verdi dal server.
- [ ] T6 **jarvis-channels su Linux** (14 h). Build Linux, `compat.rs` da `launchctl` a `systemctl`, i segreti `discord/*`, `telegram/jarvis`, `gemini/api-key` dal deposito, `cutover.sh pack/unpack` con arresto prima e avvio dopo (mai due dispositivi WhatsApp insieme). Un `pack` all'ora finisce su R2, così il `claim` d'emergenza riparte da lì. Barra: `cargo test` su Linux (`offload`), messaggi WhatsApp e Discord ricevuti e risposti dal server e il Mac che non riceve più, una chiamata vocale, `jarvis-channels health` 0 sul server.
- [ ] T7 **Cron per host, percorsi e servizi di contorno** (14 h). Campo `host` (`principale` o `mac`) in tutti i 172 cron: 25 del Mac per natura più 13 di oggi a `host: mac`, gli altri al principale. I percorsi passano da `/Users/...`, `~/bin` e `/opt/homebrew` a `$HOME` e variabili. Clone della cartella degli script di Jarvis e `~/.topics/agents` con `git-crypt unlock`. Sul server girano anche i giri dell'hub (`usage-hub.mjs giro`, `queue tick`, `board-notte`), il Guardiano, il Punto, la memoria e il gateway MCP con i soli figli non-macOS (elenco degli esclusi con motivo: `beeper` è Mac, `cf` vuole il deposito). Barra: `jc cron-list` sul server mostra solo i suoi, un cron `mac` non parte sul server, brief e Punto partono dal server e arrivano su WhatsApp.
- [ ] T5 **node-pool e tunnel dal server** (7 h). Già scritto e testato (`test_node_pool.py`, classi `Role`, `GiroOneWriter`, `Uplink`, `HcloudToken`): un solo `node-pool` per Mac e Linux, ruolo da `primary-state.json`, modo `uplink` sul secondario (`~/.topics/node-pool/uplink.json`). Manca: node-pool, `hetzner-tetto`, `offload-reap` sul principale (chiave e token dal deposito), `node-pool-giro.timer` installato (oggi assente sul nodo). Mac e PC, che non sono raggiungibili da fuori, aprono ciascuno il proprio `ssh -R` verso il server. Barra: dopo il passaggio Mac e PC risultano online e ciascuno riceve una card; a tunnel spento la card aspetta (come oggi per un nodo muto).
- [ ] T5b **Commenti scritti sul nodo a Mac spento** (2 h). `seen` riletto da `createdAt`. Barra: test della corsia con nodo finto.

## F3 Il Mac è un nodo, l'app punta al server (≈ 78 h)

- [ ] T8 + T12 **App e telefono verso il server** (MACHINE-12, MACHINE-16, 24 h; assorbe ad0aed33). Ingresso TLS con accoppiamento (lo stesso dei telefoni), l'app del Mac non scrive più su un server locale, VAPID nel pacchetto. Il menù «Nodo principale» della tray resta per la manutenzione e l'emergenza. Barra: `cargo test --lib tray_primary` (`tray_menu_tests.rs`); spec-flow «scelta del nodo → card che continua»; video a 375, 1440 e 3440 px, board e chat dal Mac con il server come principale.
- [ ] T11 **Cartelle dei progetti per macchina** (MACHINE-15, 14 h). Il percorso si sceglie per (progetto, macchina). Clone sul server dei progetti git, quelli non git solo Mac.
- [ ] T16 **Capacità per macchina** (MACHINE-20, 12 h aperte; assorbe b4d6aa88). Via la regex `MAC_ONLY_PATH` (`dispatch-overflow.ts:403`). Promemoria, iMessage, Beeper, iPhone, schermo e profili browser sono capacità del Mac. Un lavoro che le chiede aspetta con il motivo. Prima di un passaggio, un controllo che i segreti richiesti esistano sul ricevente.
- [ ] T19 **Chat sui nodi** (MACHINE-23, 20 h). Una chat su un progetto solo-Mac gira sul Mac come nodo.
- [ ] T17 **Terminali al passaggio** (MACHINE-21, 8 h; prima i 7 test rossi di pty-bridge, 47ba5697).

## F4 Il passaggio vero, definitivo (≈ 16 h)

- [ ] T10 **Mac → server con `bun run primary switch`** e una card in volo. Poi **24 h a Mac spento**, con almeno un riavvio del server provocato: 0 card perse, nessuna attesa al boot, brief e Punto arrivati, cron fatti, sotto 1 blocco del loop all'ora oltre 2 s. Poi Mac riacceso come nodo, che riceve una card con capacità `mac`. Ritorno d'emergenza provato una volta su una copia: `claim` sul Mac da R2 con jarvis-channels dall'ultimo `pack`, e il server che torna si ritira senza aprire WhatsApp (T23). Barra: esito scritto con comandi e uscite, video, `sar`/`memlog` allegati.
- [ ] T18 **Ritorno solo con la differenza** (MACHINE-22, 2 h aperte, dopo e5c42872): serve solo per il ritorno d'emergenza.

## F5 Restare in piedi (ricorrente)

- [ ] F5.1 **Prova di guasti mensile** su una copia: `kill -9`, disco pieno, `tc netem` 300 ms e 5% di perdita, ripristino da R2. Esito sul canale, ogni regressione diventa una card. Primo giro un mese dopo F4.

## Ordine

F0 (tutto insieme, F0.3 dopo 4c9304b3; poi go/no-go) → F1 (T14, T13, T21, T22 in parallelo; T23 dopo T22; T3b dopo il Punto) → F2 (T2 prima di T6 e T7; T5 indipendente) → F3 (T11 e T16 prima di T19; T8+T12 indipendenti) → F4 → F5. Stessa area, un worker solo: T21 va con chi ha #3604.

## Spesa

Server suo per il principale: cx43 a 15,99 €/mese (scelta 1). Altrimenti 0 € sul nodo permanente. R2: dentro i 10 GB gratis (il DB pesa 2,2 GB).
