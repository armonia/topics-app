# Da chiudere prima di accendere il server Rust

Raccolto dalle consegne delle card. Una riga esce solo con la prova accanto.

## Bloccanti

- **Attese che non scadono.** `AskUserBridge`, `BackgroundNotices` e l'attenzione non hanno timer propri: chi collega chiama `run_due()`, `next_timer()` e `run_timers()`.
- **Un solo scrittore.** `projects`, `project_quota`, `tasks`, `ui_state`, `topics` e `app_settings` le scrivono più crate. Con un processo solo il database regge, ma ogni invariante deve stare in un punto solo. Unificati il risveglio delle card in attesa di un'altra (dispatcher) e la scrittura dell'anteprima (tasks): `TaskService::release_waits_on_blocker` e `set_preview_image`. Restano SQL proprie in `wire/landing/records.rs`, `wire/landing/flow.rs`, `wire/review.rs`, `wire/attention/mail.rs`, `wire/tasks_api*`.
- **Decimali.** `server-shared` attiva `float_roundtrip` su `serde_json`, senza il quale alcuni decimali escono diversi da Bun. Da decidere per tutti i crate, in un punto solo.
- **Un lucchetto con `pid: 0` risulta vivo** e il server non parte. Difetto di Bun riprodotto: qui si corregge.
- **Date non ISO.** Attenzione e posta in uscita leggono solo il formato ISO: una data in un altro formato, per esempio da Exchange, non viene letta.
- **Push.** L'invio ignora `HTTP(S)_PROXY`.

- Chiuso: **dispositivi abbinati** senza Bun. HEAD, richieste firmate, `touch` e `markNode` non finiscono nel 501. Prova: `cargo test --manifest-path server-rs/Cargo.toml --test solo_gate`.
- **Allarme della pagina.** Il controllo dell'app servita guarda `server-rs/public` invece di `TOPICS_PUBLIC_DIR`: dà l'allarme anche quando la pagina risponde.
- **Orologio delle card e congelamenti.** Il governor della CPU e il congelatore di memoria non sono collegati in Rust: quando lo saranno devono chiamare `Handle::work_frozen` e `work_thawed`, altrimenti un comando congelato conta come lavoro.
- **Stima dei sotto-agenti.** Rust legge le colonne `estimate_*` di `subagents` ma nessuno le scrive alla nascita (`lib/subagent-store.ts` di main).
- **Spostare una card può allargare i permessi di una chat.** Manca il gemello di `writeKeepingPolicies` (`lib/permission-policy.ts`) attorno all'`UPDATE topics` di `move_to_project`.

## Difetti di Bun riprodotti, da correggere nei due server

- Corretto in Rust, aperto in Bun: `isPrivateHost` del ponte del Mac lascia passare `[::ffff:127.0.0.1]`. Prova: `server-agents-around/tests/private_host.rs`.
- Corretto (main per Bun): `framable` risolveva il nome due volte. In Rust il controllo è alla connessione. Prova: `the_connection_refuses_a_name_that_resolves_inside` (`server-browser-api`).
- Corretto: chiave Ed25519 di ordine piccolo (main per Bun; Rust: `security_low_order_keys`, `person_key_small_order`).
- Corretto in Rust, aperto in Bun: un `admin` di un'organizzazione può diventare `owner` e retrocedere il proprietario. Prova: `an_admin_neither_becomes_owner_nor_touches_one` (`server-people/tests/solo.rs`).
- Corretto in Rust, aperto in Bun: un'identità non ospite può cambiare nome ed email di chiunque. Prova: `a_name_and_address_are_changed_by_the_person_or_by_who_administers_them`.
- Corretto in Rust, aperto in Bun: `POST /api/connections` salva comandi eseguiti dal server senza chiedere una persona. Prova: `solo_gate` e `tests/contract/divergences.test.ts`.
- Corretto in Rust, aperto in Bun: due approvazioni creano due dispositivi, e un `personId` sconosciuto ne crea uno `owner` senza persona. Prova: `a_pairing_is_decided_once_and_an_unknown_person_gets_no_device` e `tests/contract/divergences.test.ts`.
- Corretto in Rust, aperto in Bun: il webhook di pagamento accetta firme con data nel futuro. Prova: `a_delivery_is_judged_by_its_signature_then_its_installation` (`server-system-around`).
- Corretto: cancellazione dentro `(( … ))` prima di una redirezione (#5438).
- Corretto: un ospite imparato come nodo dal nome del programma (#5405).
## Chiusi, con la prova

- **Board private e modelli gratuiti.** `ownerNames` vuoto si riempie all'avvio dal profilo del proprietario; senza nome nessuna card va ai modelli gratuiti (`wire/dispatcher.rs`, `engine_ports/rules.rs`). Prova: `cargo test --manifest-path native/server-app/Cargo.toml the_owner_names`.
- **Eventi ai client.** Erano già collegati. Prova del 24/12: server Rust senza Bun, una card creata con `POST /api/boards/_none/tasks` arriva come `task:created` su `/ws`.


## Portando main, dal 24/12

- Chiuso il 25/12: **migrazioni** allineate a main, con il passo in codice di `20261223074137` portato in `server-db`. Prova: `bun test server/db/migrations-embedded.test.ts server/db/migration-registry-integrity.test.ts`.
- Chiuso il 25/12: **accessi stretti da main** (ruoli `owner`, appaiamento, connessioni, il cookie di un dispositivo appaiato che non firma più, passkey approvata dal Mac). Rust resta più stretto in due punti: con l'ancora di root e nessuna chiave rifiuta anche se `person-protection` dice `off`, e il proprietario dell'installazione è rinominato solo da sé.
- Chiuso il 25/12: **chi fa i passi di una card**, le regole di main (`server-core/src/step_owners.rs`): card presa in mano o lavoro a una persona non partono e non riprendono, `ai_ask` non è più letto come `board`, approvazione e merge automatico chiedono la persona dove la chiede main. Le scritte le fa solo Bun; le rotte in Rust non ci sono. Prova: `cargo test --manifest-path native/server-core/Cargo.toml step_owners` e `every_protection_alone_keeps_the_card_in_review` (`server-landing`).
- **Guardia sui comandi indietro rispetto a main**: le nuove regole di `server/providers/native` (`find-guard`, `git-guard`, `folder-guard`, `moved-paths`, `rm-guard-words`, `production-isolation`) e lo script inline letto dal revisore (`lib/inline-scripts.ts`, `lib/shell-inline-code.ts`) non sono in `server-native-agent`. `turn-host` è quello di main.
- **Funzioni di main del 24 e 25/12 non portate**: chiusura delle chat (`close-state`), revisione del riconciliatore e passo del conflitto, le rotte di `step-owners` (prendi, ridai, scelta per passo: in Rust solo le regole, vedi sotto), albero dei consumi, tetto dei turni, previsione del piano, pausa per carico della macchina (`machine-heat`), accensione dei lavori programmati dalla chat, pulizia dei worktree a tre modi (`saved`). Senza Bun le loro rotte non rispondono, e con `bun` nel PATH `server-worktrees` `parity_on_the_disk` e `parity_of_the_collector` sono rossi.
- **«Approva per me» non è tutto collegato**: la CLI non sceglie il modo di permesso dalla politica, il selettore del livello non scrive `permission_policy`, `run_command` non chiama `command_start_refusal`, `child_policy_pin` e il motore nativo non leggono la politica, nessuna rotta chiama `permission/widening.rs`.
- **Preferenze avvisi, portata solo la lettura per l'annuncio**: `announce.noticeType` e `announce.route` per persona ci sono. Restano: la rotta che legge e scrive le preferenze (senza Bun nessuno le cambia: valgono le righe già scritte), `sendNotice` di `push-service.ts` (il push va ancora a tutti i dispositivi, anche per un tipo spento sul telefono) con il `sendNotice` di `person-key.ts`, la notifica di prova e `is_person_for_own_setting`. La parità `server-attention/parity/attention.test.ts` è rossa su questo ramo (6 casi: `noticeType` in più rispetto al Bun vecchio) e passa 13/13 contro `server/` e `shared/` di main.

## Da misurare

- Ogni crate su macOS e Windows, non solo compilato.
- La parità di ogni crate sull'albero unito: la CI fa `cargo test`, la parità con Bun oggi si lancia a mano.
- Migrazione su una copia del database vero, confrontata riga per riga.
- Una giornata su una copia, con turni veri, riavvii a metà e terminali aperti.

## Database, dalla verifica del 24/12

- **SQLite più vecchio in Rust** (3.50.2, contro 3.54.1 in Bun). Un REAL convertito in testo da una migrazione esce `0.3` invece di `0.30000000000000004`, e mancano `floor`, `pow`, `median` e `percentile_cont`: nessuna migrazione le usa oggi, la prima che lo farà fermerà l'avvio. Cura: lo stesso `rusqlite` più nuovo in tutti i crate, `native/gate` compreso, poi riaccendere le prove ignorate in `native/server-db/tests/bun_inputs.rs`.
- **Due server che aprono insieme lo stesso database**: uno muore, e da un file vuoto possono restare tabelle che dovevano sparire. Succede anche in Bun. Nel passaggio il server vecchio va fermato prima che il nuovo apra il file.
- **Testo non UTF-8**: mandava in panic le migrazioni (corretto). Altri crate che leggono testo con `get::<String>` possono ancora cadere: da cercare sull'albero unito.
- Non provati: un database vero copiato da un Mac, le migrazioni su macOS e Windows.

## Accesso e segreti, dalla verifica ostile del 24/12

- Chiuso: il server senza Bun ricorda che un dispositivo è un nodo (la prova si fermava all'avvio: due server nella stessa home). Prova: `python3 native/gate/tests/live_parity.py node-memory`, verde.
- Chiuso: un cookie ripetuto in due intestazioni viene unito dal cancello per tutte le rotte. Prova: `two_cookie_lines_become_one` in `server-rs/src/gate.rs` e `solo_gate`.
- Corretti undici difetti, tutti con la loro prova; 360.000 richieste al cancello senza differenze con Bun.
- In tutti e due i server: riportando indietro l'orologio una licenza scaduta torna valida, e il token del profilo pubblico non è confrontato a tempo costante.
- Una mail interrotta a metà invio non va rimandata da una copia con `TOPICS_QUIET=1`: corretto in Bun (#5445), da non riprodurre in Rust. Va chiuso prima di provare il server su una copia del database vero.
- Non provati: portachiavi vero, permessi su Windows, tutto macOS.

## Guardia sulle cancellazioni, dalla verifica ostile del 24/12

- In Rust ferma tutto ciò che ferma Bun: 315.000 comandi, nessuno più permissivo.
- In tutti e due i server passano 59 modi di perdere file, molti ordinari (`find -delete`, `git clean -d -f`, `mkdir -p` su una cartella esistente che poi si può cancellare). La cura è in una card a parte; le 29 prove ignorate di `native/server-native-agent/tests/guard_holes.rs` vanno riaccese quando arriva in Rust.
- Chiuso: il controllo sul checkout di produzione è collegato. Prova: `the_real_live_checkout_guard_judges_git_commands` (`server-native-agent`).
- Chiuso: `native/turn-host/src/rm_guard.rs` è identico a main e passa il contratto `turn-host-guards-contract` di main (15/15).
- Un comando con 1 MB di heredoc supera i 60 secondi.
