# Il server in Rust

Decisione di Attilio del 20/12, ribadita il 23/12: la migrazione si fa. Qui le
misure servono a ordinare i pezzi.

Traguardo: nessun processo Bun per servire Topics in produzione, su macOS, Linux
e Windows.

## Documenti

- `map.md`: moduli, rotte, frame WebSocket, lavori a tempo, accessi al DB, pesi
  misurati. Generato, con le liste complete in `map.json`.
- `tasks.md`: ordine delle fette, stima e barra di ciascuna.
- `tests/contract/`: il contratto HTTP e WebSocket, identico per Bun e Rust.

## Come si rigenera

```bash
bun run build:client
bun run scripts/rust-port/load.ts   # misura: server isolato, corpus finto, un client vero (Linux, circa 5 minuti)
bun run scripts/rust-port/map.ts    # mappa
bun run test:contract               # contratto
```

## Cosa dicono le misure, e cosa no

Misurato in un container Linux, con corpus sintetico e senza toccare il server
vivo. Il server vivo il 23/12 segnava 956 MB e il 37% di un core su Bun 1.4.2;
qui, su Bun 1.4.5, il server sta fra 150 e 240 MB PSS e fra il 3% e il 18% di un
core. I numeri assoluti quindi NON descrivono la produzione: valgono i rapporti
fra rotte, e anche quelli dipendono dal carico scelto.

Non misurato:

- il traffico vero (quali rotte chiama la tua giornata, con quanti agenti);
- macOS e Windows;
- la RAM per modulo: in un processo Bun non è separabile;
- la CPU fuori dal thread JS (compilatore e raccolta dei rifiuti);
- il pane browser, la voce, i nodi remoti;
- `git` con l'addon nativo: qui non era compilato, `/api/git/status` passa da un
  sottoprocesso (20-60 ms a chiamata, secondo la misura).

Per avere i pesi veri la sonda `scripts/rust-port/probe.ts` si può caricare anche
su un altro server (`BUN_OPTIONS=--preload=...` con `TOPICS_PROBE_OUT`). Scrive
solo conteggi per rotta, tabella e tipo di frame, mai contenuti. Sul server vivo
la si carica solo con un riavvio deciso da una persona.

## Quattro cose che cambiano il piano

1. **La rotta più pesante non può andare per prima.** `GET /api/all-boards/tasks`
   (19-24 ms in due misure, 810 KB a chiamata con 500 card) calcola i suoi campi anche
   dallo stato in memoria del dispatcher. Si porta con il dispatcher.
2. **Un front server ingenuo apre tutto.** Bun tratta chi arriva da loopback come
   il proprietario. Un server Rust davanti che inoltra a `127.0.0.1` rende
   proprietario ogni telefono della rete. La fetta 1 deve consegnare a Bun
   l'indirizzo vero del chiamante su un canale che solo il front può usare. Il
   contratto lo controlla: contro `tests/contract/naive-front.ts` diventano rossi
   gli 11 casi LAN.
3. **Durante la migrazione la RAM sale, non scende.** Ci sono Bun e Rust insieme;
   il risparmio arriva quando Bun esce. Fa eccezione il ponte PTY in Node (43-48
   MB misurati): il ponte Rust esiste già e si accende con l'impostazione
   `rustPtyBridgeEnabled`, senza portare niente. Il suo peso non è stato misurato
   qui.
4. **Un terzo del codice è condiviso** (`core`, 126 mila righe su 358 mila): si
   porta insieme alla prima fetta che lo richiede, non è una fetta a sé.
