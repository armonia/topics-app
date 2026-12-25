# Ordine delle fette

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
- [ ] Nessuna tabella con due scrittori in due processi: chi non è ancora
      portato scrive chiamando il proprietario.
- [ ] La fetta si spegne da configurazione e il traffico torna a Bun.
- [ ] Build Rust in CI per macOS, Linux e Windows, mai sul Mac.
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

Non misurato: l'aggancio al server Rust (rotte servite dal front, spegnimento da
impostazione, `load.ts`, contratto via HTTP sul server Rust), che aspetta lo
scheletro di S1.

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
- [ ] La libreria `native/server-files` è servita dal server Rust, spenta di
      default, e si torna a Bun da impostazione (aspetta lo scheletro di S1).
      Restano in Bun: `ai-commit-message`, `branches`, `open`, `readable-view`,
      `tool-phrase`, `disk-space`, `media-cleanup` e i file di contesto, che
      leggono il database o chiamano un modello.

Difetti di Bun trovati dal contratto, riprodotti tali e quali in Rust (la
parità viene prima; vanno corretti in entrambi, registrando di nuovo):

- `GET /api/git/log` su una sottocartella risponde `[]`: il pathspec è relativo
  alla cartella, quindi cerca `src/src`.
- Il log divide i campi su `|`: un titolo di commit con `|` sposta autore e data
  (`log`, `commit-files`).

### S4. Hub WebSocket
- [ ] I socket dell'app li tiene Rust; Bun pubblica i frame su un canale interno.
- [ ] Nuovi casi: ripresa a metà turno (`subscribe`), ospite, compressione per
      frame, client lento.

### S5. Terminali
- [ ] 34 rotte e `/ws/terminal` a contratto; riattacco dopo riavvio senza perdere
      output.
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
      `messages`, ripresa dopo riavvio a metà turno.
- [ ] Un adattatore per provider, ognuno spegnibile.

### S12. Board, dispatcher, migrazioni
- [ ] Migrazioni eseguite da Rust sullo stesso file, con un DB copiato dalla
      produzione come prova.
- [ ] e2e verdi sul solo Rust.
- [ ] Nessun processo Bun per servire Topics: controllo sui tre sistemi.
- [ ] Footprint e CPU misurati sullo stesso carico, Bun contro Rust.
