# Da chiudere prima di accendere il server Rust

Raccolto dalle consegne delle card. Una riga esce solo con la prova accanto.

## Bloccanti

- **Board private e modelli gratuiti.** Bun tiene lontane dai modelli gratuiti le board del proprietario con un nome scritto nel codice. In Rust il nome arriva dall'impostazione `ownerNames`: vuota, quelle board non risultano private. All'avvio va riempita dal profilo del proprietario, e senza nome nessuna board va ai modelli gratuiti.
- **Attese che non scadono.** `AskUserBridge`, `BackgroundNotices` e l'attenzione non hanno timer propri: chi collega chiama `run_due()`, `next_timer()` e `run_timers()`.
- **Un solo scrittore.** `projects`, `project_quota`, `tasks`, `ui_state`, `topics` e `app_settings` le scrivono più crate. Con un processo solo il database regge, ma ogni invariante deve stare in un punto solo.
- **Decimali.** `server-shared` attiva `float_roundtrip` su `serde_json`, senza il quale alcuni decimali escono diversi da Bun. Da decidere per tutti i crate, in un punto solo.
- **Un lucchetto con `pid: 0` risulta vivo** e il server non parte. Difetto di Bun riprodotto: qui si corregge.
- **Date non ISO.** Attenzione e posta in uscita leggono solo il formato ISO: una data in un altro formato, per esempio da Exchange, non viene letta.
- **Push.** L'invio ignora `HTTP(S)_PROXY`.

## Difetti di Bun riprodotti, da correggere nei due server

- `isPrivateHost` del ponte del Mac lascia passare `[::ffff:127.0.0.1]`.
- `framable` risolve il nome due volte, e il controllo si può aggirare fra l'una e l'altra.
- Una chiave Ed25519 di ordine piccolo, se registrata, accetta una firma fissa.
- Corretto: cancellazione dentro `(( … ))` prima di una redirezione (#5438).
- Corretto: un ospite imparato come nodo dal nome del programma (#5405).

## Da misurare

- Ogni crate su macOS e Windows, non solo compilato.
- La parità di ogni crate sull'albero unito: la CI fa `cargo test`, la parità con Bun oggi si lancia a mano.
- Migrazione su una copia del database vero, confrontata riga per riga.
- Una giornata su una copia, con turni veri, riavvii a metà e terminali aperti.

## Database (checked by a second agent, 24/12)

- [ ] **SQLite is older in Rust** (3.50.2, against 3.54.1 in Bun): a REAL turned into text by a
      migration comes out as `0.3` instead of `0.30000000000000004`, and `floor`, `pow`, `median`
      and `percentile_cont` are missing. No migration uses them today, but the first one that does
      stops the start. Cure: the same newer `rusqlite` in every crate, `native/gate` included, then
      un-ignore the cases in `native/server-db/tests/bun_inputs.rs`.
- [ ] **Two servers opening the same database together**: one of them dies, and from an empty file
      tables that should be gone may stay. It also happens in Bun. During the switch the old server
      must be stopped before the new one opens the file.
- [ ] **Text that is not UTF-8** made the migrations panic (cured). Other crates that read text with
      `get::<String>` may still panic: to be searched for on the joined tree.
- [ ] Not tried yet: a real database copied from a Mac, the migrations on macOS and Windows.
