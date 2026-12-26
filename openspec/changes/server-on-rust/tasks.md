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

Le card sono una **stima, non una misura**: una card ogni circa 4.000 righe
TypeScript della fetta, più una per i casi di contratto. S1 e S2 sono codice
nuovo più che traduzione. S3 è la prima traduzione: il rapporto vero si misura lì
e le stime successive si correggono. Le righe di `core` sono stimate a parte.

| ordine | fetta | righe proprie | rotte (già a contratto) | card stimate |
| --- | --- | --- | --- | --- |
| S1 | Porta d'ingresso: ascolto, proxy HTTP e WebSocket, bundle | 3.810 | 0 (0) | 2 |
| S2 | Cancello di accesso | 2.371 | 0 (0) | 2 |
| S3 | File e git | 3.414 | 56 (20) | 2 |
| S4 | Hub WebSocket dell'app | 3.442 | 0 (0) | 2 |
| S5 | Terminali | 4.278 | 34 (4) | 2 |
| S6 | Persona e impostazioni | 10.380 | 121 (37) | 4 |
| S7 | Macchina, consumi, cruscotti | 5.991 | 50 (23) | 3 |
| S8 | Agenti, contesto, memoria, MCP, voce | 6.892 | 76 (32) | 3 |
| S9 | Progetti, worktree, nodi | 6.266 | 69 (13) | 3 |
| S10 | Pane browser | 13.574 | 34 (7) | 5 |
| S11 | Chat, messaggi, provider | 69.080 | 94 (19) | 19 |
| S12 | Board, dispatcher, lavori a tempo, migrazioni; Bun esce | 102.669 | 78 (15) | 27 |
| core | Condiviso, assorbito dalle fette che lo usano | 126.223 | 0 | 32 |

Totale stimato: circa 106 card.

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
- [ ] 56 rotte su 56 a contratto, compresi percorsi fuori progetto, symlink e
      percorsi Windows.
- [ ] Git riusa il crate di `native/`; nessun sottoprocesso in più di oggi.
- [ ] `git status` e albero file non più lenti di Bun sullo stesso repository.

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
