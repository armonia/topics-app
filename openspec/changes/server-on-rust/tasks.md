# Ordine delle fette

## Dove siamo (27/12)

Tutte le fette hanno il codice in `native/server-*`, il server senza Bun
(`TOPICS_RUST_SOLO=1`) le serve insieme, e tutti i rami del porting sono uniti.
Non è acceso da nessuna parte, e **non è ancora da accendere**: restano i punti
aperti di `before-switch-on.md` (una corsa «Rust server» verde, macOS e Windows
sul codice unito, la copia del database vero, il browser sul PC, #5970). Le PR
entrate su main fino a #5934 sono portate. Il piano è in `switch-on.md`.

| fette | con Bun dietro (`rustSlices`) | senza Bun |
| --- | --- | --- |
| S1 porta, S2 cancello | su `main`, spente | sul ramo |
| S3 file e git | sì | sì, contratto verde in CI |
| S4 socket, S5 terminali, S6-S10 | sì (`people`, `usage`, `machine`, `agents`, `metering`, `mcp`, socket, `prefs`, terminali, browser) | sì |
| S11 chat, S12 board e dispatcher | no: `chat-api` e `tasks-api` non dichiarano rotte | sì |

Contratto intero senza Bun, ultima misura il 27/12: rossi solo i 91 ganci di prova
(`s6-test`). Con Bun dietro e il cancello acceso: 1888 verdi, 0 rossi. Una
casella è piena solo dove c'è la prova, e le prove sono su Linux.

Il piano qui sotto, per fette annullabili una per una, non è quello che si è
fatto: il perché e le condizioni sono in `switch-on.md`.

L'assegnazione di router e moduli è in `scripts/rust-port/slices.ts`;
`bun run scripts/rust-port/map.ts --check` esce 1 se un router resta fuori.

## Perché quest'ordine

Peso misurato prima, ma solo fra le fette che si possono portare e annullare da
sole. S1 e S2 sono il prerequisito di tutte. S3 è la prima traduzione perché non
dipende da stato in memoria e `git status` è fra le chiamate più lente misurate.
S4 sposta i socket, senza cui nessuna fetta successiva può spingere eventi.
S11 e S12 pesano più di tutte e vanno per ultime: scrivono le tabelle contese,
tengono lo stato in memoria, contengono dispatcher e migrazioni.

## Barra comune (vale per ogni fetta da S1 in poi)

- [ ] `bun run test:contract` verde su Bun, e con `TOPICS_CONTRACT_SERVER_CMD`
      verde sul server Rust: stesso golden, stessi test.
- [ ] Ogni rotta della fetta ha un caso nel contratto PRIMA del port: in
      `map.md` la colonna «under contract» è uguale a «routes».
- [ ] `scripts/rust-port/load.ts` eseguito su Bun e su Rust, i due numeri nella
      consegna (PSS, CPU, ms per rotta).
- [x] Nessuna tabella con due scrittori in due processi: chi non è ancora
      portato scrive chiamando il proprietario (`a_write_reaches_owned_tables_only`,
      `server-core`; senza Bun il processo è uno).
- [ ] La fetta si spegne da configurazione e il traffico torna a Bun.
- [x] Build Rust in CI per macOS, Linux e Windows, mai sul Mac
      (`server-rs.yml`; il verde è un'altra cosa: `before-switch-on.md`).
- [ ] Nessun nome, percorso o server di una persona nel codice.

## Le stime

**Misurato su S3** (24/12), la prima traduzione:

| cosa | misura |
| --- | --- |
| TypeScript tradotto | 4.461 righe lette, 2.773 di codice: 2.672 righe proprie di S3, il resto moduli di `core` |
| Rust scritto | 3.068 righe, 2.676 di codice (rapporto 0,69 sulle righe, 0,96 sul codice) |
| casi di contratto | 36 rotte scoperte, 58 su 58 coperte; circa 8 minuti |
| libreria, parità con Bun, CI | circa 20 minuti, compilazioni comprese |
| in tutto | circa 30 minuti di un agente, una card |

Misurati dopo, sull'aggancio al server Rust: `load.ts` e il contratto via HTTP
(sotto S3). Il tempo dell'aggancio non è stato misurato.

La regola di prima era una card ogni circa 4.000 righe più una per i casi di
contratto. Su S3 contratto e traduzione sono stati in **una** card da 4.461
righe. La regola corretta:

- una card ogni circa 4.500 righe proprie, contratto compreso;
- più una card per fetta per l'aggancio e la barra comune (**stima, non misura**);
- `core`: solo le righe, senza aggancio.

Il rapporto vale per codice come quello di S3: richieste senza stato in memoria,
senza timer e con pochissime tabelle. Per S11 e S12, che hanno tutte e tre le
cose, è probabilmente ottimista: da rimisurare sulla prima card di S11.

| ordine | fetta | righe proprie | rotte (già a contratto) | card: prima | card: ora |
| --- | --- | --- | --- | --- | --- |
| S1 | Porta d'ingresso: ascolto, proxy HTTP e WebSocket, bundle | 3.810 | 0 (0) | 2 | 2 |
| S2 | Cancello di accesso | 2.371 | 0 (0) | 2 | 2 |
| S3 | File e git | 3.429 | 58 (58) | 2 | 2: libreria fatta, aggancio da fare |
| S4 | Hub WebSocket dell'app | 3.446 | 0 (0) | 2 | 2 |
| S5 | Terminali | 4.307 | 34 (4) | 2 | 2 |
| S6 | Persona e impostazioni | 10.380 | 121 (37) | 4 | 4 |
| S7 | Macchina, consumi, cruscotti | 5.999 | 50 (23) | 3 | 3 |
| S8 | Agenti, contesto, memoria, MCP, voce | 6.892 | 76 (32) | 3 | 3 |
| S9 | Progetti, worktree, nodi | 6.266 | 69 (13) | 3 | 3 |
| S10 | Pane browser | 13.574 | 34 (7) | 5 | 5 |
| S11 | Chat, messaggi, provider | 69.468 | 94 (19) | 19 | 17 |
| S12 | Board, dispatcher, lavori a tempo, migrazioni; Bun esce | 103.294 | 78 (15) | 27 | 24 |
| core | Condiviso, assorbito dalle fette che lo usano | 127.245 | 0 | 32 | 29 |

Totale stimato: circa 98 card (erano 106).

Il port di S1 aspetta l'unione della PR #5282.

## Barra di ciascuna fetta, oltre a quella comune

### S1. Porta d'ingresso
- [x] Il server Rust ascolta, serve bundle e SPA, inoltra a Bun HTTP, SSE e
      WebSocket senza bufferizzare.
- [x] Bun riceve l'indirizzo vero del chiamante solo dal front (canale privato o
      segreto per avvio); da chiunque altro lo ignora. I casi LAN di
      `boundary.test.ts` sono verdi.
- [x] Casi su Bun: SSE di `/api/chat` consegnato pezzo per pezzo, frame binari
      del terminale, compressione verso un dispositivo appaiato, indirizzo vero
      del chiamante.
- [x] Nuovi casi: TLS, listener del tunnel.
- [x] Nuovi casi: richieste `Range` sui media (risposta 206 con le stesse
      protezioni della 200).
- [x] Se il front muore, il riavvio riporta il servizio senza perdere turni.
- [x] Sovraccosto misurato: PSS del front e ms aggiunti per richiesta.

Misurato il 24/12 in un container Linux (NO_TLS, client sulla stessa macchina):

- memoria aggiunta: PSS del front 2,4-4 MB a riposo, 4,5-8 MB sotto carico
  (`load.ts` con `TOPICS_RUST_FRONT=1`); Bun resta dov'era;
- CPU del front: 0-1,1% di un core nelle fasi di `load.ts`;
- ms per richiesta (2000 in sequenza, p50 Bun -> con front): asset 0,10 -> 0,23;
  `/api/app-settings` 0,27 -> 0,40; `/api/topics` 0,15 -> 0,23;
  `/api/all-boards/tasks` 0,47 -> 0,65.

Costo di S1: circa 1.000 righe di Rust, circa 300 aggiunte al server TypeScript
e 370 di test; circa un'ora e mezza di una sessione di agente, più circa un'ora e mezza di un secondo giro
(rientro di tutte le porte a Bun e i suoi test).

### S2. Cancello di accesso
- [x] Host, Origin, identità, ospite, schermo e nodo decisi in Rust
      (`native/gate` dietro `server-rs/src/gate.rs`, spento di default:
      impostazione `rustGateEnabled`); `devices` resta scritta solo da Bun.
- [x] Nuovi casi per ogni ruolo (proprietario, ospite, nodo, schermo) sul token
      appaiato e sulla revoca a socket aperto (`tests/contract/roles.test.ts`).
- [x] Tabella di verità del cancello eseguita identica sui due
      (`tests/gate-table`; `scripts/rust-port/gate-diff.ts` confronta richieste
      casuali).
- [x] Carico (`load.ts`) sui due, con i numeri. Tutte le fasi, client web
      compreso (Linux, 24/12, sopra la S1 con le porte riprese da Bun).
      Bun / front / cancello. PSS a fine giro: Bun 256 MB, front 277+6, cancello
      274+8. Dispositivo appaiato, p50: sessione 1,09 / 1,24 / 1,51 ms, topic
      1,14 / 1,29 / 1,45 ms. CPU di Bun in streaming dei turni 9,5% / 9,8% /
      9,9%, più 0,9% e 1% del processo Rust. Il turno di chat vuole
      `native/turn-host` compilato (`scripts/ensure-turn-host.sh`), altrimenti
      `provider-error`.

### S3. File e git
- [x] 58 rotte su 58 a contratto (le 56 della card più le due di `disk-space`),
      compresi percorsi fuori progetto, symlink e percorsi Windows.
- [x] Git riusa il crate di `native/`; nessun sottoprocesso in più di oggi
      (159 casi: Bun 90, Rust 85, nessun caso con più processi in Rust).
- [x] `git status` e albero file non più lenti di Bun sullo stesso repository,
      misurati a livello di libreria (12.469 file, mediana: status 49 contro
      54 ms, albero 28 contro 28 ms; `bun run rust-port:files-bench`).
- [x] La libreria `native/server-files` è servita dal server Rust
      (`server-rs/src/files_slice.rs`), spenta di default, e si torna a Bun da
      impostazione. Con Bun dietro restano in Bun: `ai-commit-message`, `branches`, `open`, `readable-view`,
      `tool-phrase`, `disk-space`, `media-cleanup` e i file di contesto, che
      leggono il database o chiamano un modello.

- [x] `files.test.ts` sul server Rust **senza Bun** (`TOPICS_RUST_SOLO=1`):
      182 casi su 182, e in CI è un cancello (job `contract (without-bun)`).
      Coperte le 48 rotte di `files_slice.rs`, compresa
      `GET /api/media-cleanup/removed`, che non aveva un caso. Passano anche le
      rotte elencate sopra come rimaste in Bun: senza Bun le serve il cablaggio
      del server intero, quindi nessun caso è escluso.
- [x] `load.ts` su Bun e su Rust, numeri qui sotto.
- [ ] `git status` via HTTP non più lento di Bun: oggi il p95 è peggiore. Bun
      tiene lo stato in cache 5 minuti quando i due watcher sono attivi
      (`server/lib/git-status-cache.ts`), la libreria sempre 5 secondi
      (`STATUS_TTL`, `native/server-files/src/git.rs`): sul clone di prova ogni
      ricalcolo costa circa 560 ms, 3 chiamate su 20 distanti circa 5 s l'una
      dall'altra; su Bun è lenta solo la prima.

**Carico di S3** (26/12, container Linux x64 a 4 core, Bun 1.4.5, due giri per
lato, `load.ts` tutte le fasi col client web). Lato Bun: nessuna variabile. Lato
Rust: `TOPICS_RUST_FRONT=1 TOPICS_RUST_GATE=1 TOPICS_RUST_SLICES=files`, Bun
resta dietro per tutto il resto. Il cancello è necessario: spento, la guardia
rimanda a Bun ogni `/api/files` e `/api/git`. Nella fase «files and git» del lato
Rust Bun ha visto 1 richiesta a `/api/files` e 1 a `git/status` (la richiesta di
accendere il watcher) e nessuna a `branches`, `log`, `diff`: ha risposto Rust.

ms visti dal chiamante, p50 / p95 (giro 1; giro 2):

| rotta | n | Bun | Rust |
| --- | --- | --- | --- |
| `/api/files` | 20 | 1,71 / 2,67; 1,52 / 3,70 | 1,16 / 6,57; 1,18 / 6,15 |
| `/api/git/status` | 20 | 0,78 / 1,61; 0,67 / 1,01 | 0,63 / 277; 0,56 / 349 |
| `/api/git/branches` | 20 | 3,80 / 4,49; 3,10 / 3,90 | 3,37 / 3,57; 3,36 / 3,68 |
| `/api/git/log` | 20 | 6,42 / 7,19; 4,87 / 5,94 | 6,05 / 7,94; 5,66 / 6,40 |
| `/api/git/diff` | 20 | 8,18 / 9,69; 6,14 / 8,13 | 7,74 / 8,99; 7,25 / 8,21 |
| dispositivo appaiato: `/api/auth/session` | 400 | 0,96 / 1,36; 0,95 / 1,40 | 2,62 / 5,63; 1,23 / 1,82 |
| dispositivo appaiato: `/api/version` | 400 | 1,52 / 506; 1,51 / 507 | 3,02 / 6,02; 1,64 / 507 |
| dispositivo appaiato: `/api/topics/:id` | 400 | 1,00 / 1,62; 0,98 / 1,63 | 2,52 / 5,36; 1,24 / 1,98 |

Le tre rotte del dispositivo appaiato restano in Bun anche sul lato Rust
(passano dal front). Il p95 di circa 506 ms di `/api/version` compare in tre giri
su quattro, sui due lati: non viene dal front, causa non cercata.

PSS in MB e CPU in % di un core, Bun + front (giro 1; giro 2):

| fase | Bun: PSS | Bun: CPU | Rust: PSS Bun + front | Rust: CPU Bun + front |
| --- | --- | --- | --- | --- |
| a riposo, nessuna finestra | 192; 196 | 5,5; 5,1 | 199+19; 195+19 | 5,5+0; 5,2+0 |
| a riposo, una finestra | 202; 204 | 5,1; 4,8 | 209+20; 204+20 | 5,4+0; 5,1+0 |
| navigazione fra chat e board | 258; 265 | 19,9; 18,6 | 281+22; 261+23 | 20,2+2,2; 19,6+2,1 |
| file e git | 272; 265 | 7,9; 6,3 | 290+44; 278+43 | 9,1+5,6; 8,7+6,3 |
| turni in streaming | 283; 298 | 11,1; 10,6 | 293+44; 340+39 | 10,7+0,9; 13,0+1,0 |
| fine giro (terminale) | 289; 301 | 8,3; 7,6 | 310+44; 348+39 | 8,6+0,2; 7,9+0,2 |

In breve: sulle cinque rotte di file e git il p50 sta nella stessa fascia sui
due lati (gli scarti sono quelli fra un giro e l'altro di Bun), tranne il p95 di
`git/status` qui sopra. Il front costa 19-44 MB di PSS in più, e nella fase «file
e git» la CPU sommata sale da 6,3-7,9% a 14,7-15,0%: Bun non scende e il front
ricalcola lo stato git.

Difetti di Bun trovati dal contratto, riprodotti tali e quali in Rust (la
parità viene prima; vanno corretti in entrambi, registrando di nuovo):

- `GET /api/git/log` su una sottocartella risponde `[]`: il pathspec è relativo
  alla cartella, quindi cerca `src/src`.
- Il log divide i campi su `|`: un titolo di commit con `|` sposta autore e data
  (`log`, `commit-files`).

### S4. Hub WebSocket
- [x] I socket dell'app li tiene Rust; Bun pubblica i frame su un canale interno
      (`server-hub`, `server/lib/front-hub.ts`,
      `server/lib/front-channel.publish.test.ts`).
- [x] Nuovi casi in `server-hub`: ripresa a metà turno
      (`a_delta_goes_to_who_holds_the_topic_and_a_topic_opened_late_is_caught_up`),
      ospite (`a_guest_hears_only_the_granted_and_a_revoked_device_is_closed`),
      compressione (`only_a_remote_peer_that_inflates_well_gets_large_frames_compressed`),
      client lento (`a_full_queue_drops_new_frames`).

### S5. Terminali
- [ ] 34 rotte e `/ws/terminal` a contratto; riattacco dopo riavvio senza perdere
      output. Senza Bun i casi `s5` sono verdi; il riattacco dei terminali non è
      provato.
- [ ] `terminal_sessions` ha un solo scrittore.

### S6, S7, S8, S9. Domini con tabelle proprie
- [ ] Per ogni tabella, elenco degli scrittori da `map.json` e passaggio al nuovo
      proprietario nella stessa fetta.
- [ ] I timer della fetta girano in un solo processo.

### S10. Pane browser
- [ ] `/ws/browser` e le operazioni CDP a contratto con un Chromium vero.
- [ ] Banda e latenza dei fotogrammi non peggiori di `browser-ws-streaming`.

### S11. Chat, messaggi, provider
- [ ] Turno completo contro l'API finta: stessi frame, stesse righe in
      `messages`, ripresa dopo riavvio a metà turno. Senza Bun
      `tests/contract/chat.test.ts` è verde e `server-rs/tests/resume_after_restart.rs`
      riavvia il server vero (motore nativo, endpoint configurato, CLI); restano
      la CLI ferma su una domanda e i turni di card.
- [ ] Un adattatore per provider, ognuno spegnibile.

### S12. Board, dispatcher, migrazioni
- [ ] Migrazioni eseguite da Rust sullo stesso file, con un DB copiato dalla
      produzione come prova. Da vuoto: stesso schema e stesse 343 migrazioni di
      Bun; la copia sta sul Mac.
- [ ] e2e verdi sul solo Rust. Non lanciati.
- [ ] Nessun processo Bun per servire Topics: controllo sui tre sistemi. Il
      ponte MCP e gli script dei bridge girano ancora con Bun e Node.
- [ ] Footprint e CPU misurati sullo stesso carico, Bun contro Rust.
