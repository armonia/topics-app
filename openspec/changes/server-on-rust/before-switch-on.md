# Da chiudere prima di accendere il server Rust

Raccolto dalle consegne delle card. Una riga esce solo con la prova accanto.

## Bloccanti

- **Un solo scrittore.** `projects`, `project_quota`, `tasks`, `ui_state`, `topics` e `app_settings` le scrivono più crate. Con un processo solo il database regge, ma ogni invariante deve stare in un punto solo. Unificati il risveglio delle card in attesa di un'altra (dispatcher) e la scrittura dell'anteprima (tasks): `TaskService::release_waits_on_blocker` e `set_preview_image`. Restano SQL proprie in `wire/landing/records.rs`, `wire/landing/flow.rs`, `wire/review.rs`, `wire/attention/mail.rs`, `wire/tasks_api*`.

- Chiuso: **dispositivi abbinati** senza Bun. HEAD, richieste firmate, `touch` e `markNode` non finiscono nel 501. Prova: `cargo test --manifest-path server-rs/Cargo.toml --test solo_gate`.
- **Orologio delle card e congelamenti, a metà.** Il governor della CPU chiama `Handle::work_frozen` e `work_thawed` quando ferma e libera un comando di una card (prova: `a_frozen_command_of_a_card_stops_its_work_clock_until_it_is_let_go`, `server-metering`). In Rust però nessuno gli passa i comandi degli agenti (`GovernorHost::agent_commands`), e il congelatore di memoria non ha il suo `FreezerWorld`: oggi nessuno dei due ferma un comando. Chi scrive `FreezerWorld` chiama le stesse due funzioni da `on_freeze_tree` e `on_thaw_tree`.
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

- **Attese che non scadono.** La rete del server senza Bun fa scadere `AskUserBridge` e attenzione, e scrive gli avvisi di lavoro in sottofondo quando il turno si chiude. Prova: `a_wait_nobody_answers_expires_and_a_finished_task_announces` e `a_notice_held_by_an_open_turn_is_written_once_it_closes` (`server-app`).
- **Decimali.** `float_roundtrip` si decide in `server-core` e in nessun altro `Cargo.toml`. Prova: `server-core/tests/one_float_reading.rs`.
- **Lucchetto con `pid: 0`.** È vecchio e si riprende. Prova: `a_lock_naming_a_process_group_is_stale` (`server-shared`).
- **Date non ISO.** Attenzione e posta in uscita le leggono come la posta in arrivo. Prova: `dates_read_back_as_they_are_written` e `dates_are_read_as_date_parse_reads_them` (`server-attention`).
- **Push dietro un proxy.** Prova: `a_push_goes_through_the_proxy_of_the_environment` (`server-attention`).
- **Allarme della pagina.** Guarda `TOPICS_PUBLIC_DIR`. Prova: `the_variable_wins_over_the_folder_of_the_checkout` (`server-app`).
- **Stima dei sotto-agenti.** Le colonne `estimate_*` si scrivono alla nascita. Prova: `the_plan_is_written_from_the_history_of_the_same_runtime` (`server-subagents`).
- **SQLite.** `rusqlite` 0.44 in tutti i crate. Prova: `a_real_turned_into_text_by_a_migration_reads_as_in_bun` e `a_migration_may_use_the_functions_bun_has` (`server-db/tests/bun_inputs.rs`).
- **Board private e modelli gratuiti.** `ownerNames` vuoto si riempie all'avvio dal profilo del proprietario; senza nome nessuna card va ai modelli gratuiti (`wire/dispatcher.rs`, `engine_ports/rules.rs`). Prova: `cargo test --manifest-path native/server-app/Cargo.toml the_owner_names`.
- **Eventi ai client.** Erano già collegati. Prova del 24/12: server Rust senza Bun, una card creata con `POST /api/boards/_none/tasks` arriva come `task:created` su `/ws`.


## Correzioni di Bun riportate, dal 25/12

- **Tetto ai turni che partono da soli** (card a355f1c8): attesa alla porta della chat, risvegli (sotto-agenti, processi, lavori programmati, posta), ripresa dopo un riavvio, sotto-agenti nativi, dispatcher, slot pesanti per numero di core. Prova: `turn_ceiling::tests` e `turn_ceiling_door::tests` (`server-shared`), `over_the_machine_ceiling_a_turn_nobody_typed_waits_and_a_persons_message_starts` e `a_dispatched_turn_waits_only_when_no_person_wrote_it` (`server-chat-api`), `places_follow_the_cores_and_a_loaded_machine_admits_nobody` (`server-app`). Non riportati della stessa card: il prompt di un sotto-agente nativo in coda non sopravvive a un riavvio (manca la migrazione `subagent-queued-prompt`), anteprime che dormono, anteprime rimaste delle chat, conto della CPU dei processi staccati.
- **`TOPICS_HEAVY_SLOT_PRESSURE=off`** spegne le letture della macchina per `/api/heavy-slot`.
- **`GET /api/topics`** conta i progetti registrati fra quelli noti. Prova: `a_registered_project_claims_its_worktrees_and_keeps_its_own_row_when_it_stands_alone` (`server-chat-api`).
- Già nel ramo: gusci in attesa (#5482, `drain.sh` identico allo script di main), attesa del PTY bridge (#5493), `channelChats` (#5350).

## Portando main, dal 24/12

- **Slot pesanti per numero di core**: la parità `server-capacity` delle code, contro il `server/` vecchio di questo ramo, non coincide più su `maxSlots` e carico; va confrontata con `server/` di main (non lanciata).

- **Manifesto delle migrazioni indietro**: `server/db/migrations-embedded.ts` non contiene le tre migrazioni prese da main, quindi su questo ramo `migrations-embedded.test.ts`, `migration-registry-integrity.test.ts` e il caso «missing folder» di `server-db` sono rossi. Si chiude unendo main.
- **«Approva per me» non è tutto collegato**: la CLI non sceglie il modo di permesso dalla politica, il selettore del livello non scrive `permission_policy`, `run_command` non chiama `command_start_refusal`, `child_policy_pin` e il motore nativo non leggono la politica, nessuna rotta chiama `permission/widening.rs`.
- **Preferenze avvisi, portata solo la lettura per l'annuncio**: `announce.noticeType` e `announce.route` per persona ci sono. Restano: la rotta che legge e scrive le preferenze (senza Bun nessuno le cambia: valgono le righe già scritte), `sendNotice` di `push-service.ts` (il push va ancora a tutti i dispositivi, anche per un tipo spento sul telefono) con il `sendNotice` di `person-key.ts`, la notifica di prova e `is_person_for_own_setting`. La parità `server-attention/parity/attention.test.ts` è rossa su questo ramo (6 casi: `noticeType` in più rispetto al Bun vecchio) e passa 13/13 contro `server/` e `shared/` di main.

## Da misurare

- Ogni crate su macOS e Windows, non solo compilato.
- La parità di ogni crate sull'albero unito: la CI fa `cargo test`, la parità con Bun oggi si lancia a mano.
- Migrazione su una copia del database vero, confrontata riga per riga.
- Una giornata su una copia, con turni veri, riavvii a metà e terminali aperti.

## Database, dalla verifica del 24/12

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
