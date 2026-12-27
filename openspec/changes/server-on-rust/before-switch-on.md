# Da chiudere prima di accendere il server Rust

Raccolto dalle consegne delle card. Una riga esce solo con la prova accanto.

## Bloccanti

### Aperti

1. **Funzioni di Bun che il server Rust non ha** (rotte a 404 o 501). Ognuna va
   portata o rinunciata per iscritto prima di accendere:
   - prendere e ridare una card, scelta di chi fa ogni passo, `review-ok`
     (`step-owners`; in Rust ci sono solo le regole);
   - card grandi e previsione del piano (`big_card`, `/api/plan/*`), e
     `hand_card_to_person`;
   - `/api/all-boards/to-merge`;
2. **Dalle consegne precedenti, non ricontrollato**: pulizia dei worktree a tre
   modi.
   - corsia dei nodi per le card: il dispatcher non ha il client dei nodi
     (`RemoteNodePorts`), quindi nessuna card parte su un computer abbinato o sul
     cloud. La strada verso il nodo c'è (`wire/fleet/machines/road.rs`, usata dai
     sotto-agenti); la misura della consegna di un nodo è già collegata;
   - pagine native per le chat senza finestra (#5743).
3. **macOS e Windows**: il codice aggiunto il 26/12 non vi è mai stato compilato
   né eseguito. Sui rami di una card la CI non parte.
4. **Prova sulla copia del database vero** (`switch-on.md`, riga 9).

### Chiusi

- Chiuso il 26/12: **accensione dei lavori programmati dalla chat** (SCHED-16) e `/api/chat/askable-jobs`. Ricontrollata: mancava del tutto, il pannello perdeva `enable_job_ids` e la risposta non accendeva niente. Ora la scelta della persona accende i lavori che l'opzione nomina, com'erano quando la domanda è stata fatta; un agente no, e con una chiave registrata serve la firma. Le rotte dei lavori leggono anche `seen`: un lavoro cambiato dopo che la persona l'ha letto risponde 409 `job_changed`, prima si accendeva lo stesso. Prova: `tests/contract/slices/s13-chat.ts`, 27 su 27 sui due server (16 rossi senza la cura); `cargo test --manifest-path native/server-metering/Cargo.toml --lib chat_switch`.
- Chiuso il 26/12: **`/api/history-prompts`** (CHAT-MYPROMPTS-01, `sessions/history_prompts.rs`), stessa prova; **`/api/mcp/gateway/settings`** rispondeva già, era l'elenco `NOT_PORTED` a mentire (nella stessa fetta, verde anche prima).
- Chiuso il 26/12: **stato di chiusura delle chat** (CHAT-CLOSE-02). `/api/close-states`, `declare_close_state`, passaggio delle attese a un'altra chat e annullamento rispondono senza Bun, e ogni frame che sposta un fatto rifà il verdetto (`wire/chat_around/close_state.rs`, regole in `server-chat/src/close_state`). L'archiviazione automatica legge il verdetto e non più le sole parole: prima archiviava una chat che aspettava ancora una card, e non guardava il lavoro non salvato. Il turno di fine lavoro di un hook (`endOfWork`) ora è scritto sulla riga. Prova: `tests/contract/slices/s13-close.ts`, 46 su 46 sui due server (38 rossi senza la cura); `cargo test --manifest-path native/server-app/Cargo.toml --lib close_state`; `named_pulls` (`server-review`), `end_of_work_hook` (`server-shared`), `hook_asker` (`server-chat-around`). Diverso da Bun: dopo un'attesa di PR creata o annullata il verdetto si aggiorna entro 2 s, non subito. Non provati: macOS, Windows, un hook `turn-end` vero su un turno vivo.
- Chiuso il 26/12: **pausa per carico della macchina** (`/api/machine/heat`, `choice`, `resume`). La scala di Bun è in `server-metering/src/machine/heat`: compilazioni sui core di efficienza (solo macOS), card nuove e turni automatici in attesa, comandi riprendibili in pausa, tutto restituito quando la macchina scende o il server si ferma. Una card parte comunque dopo mezz'ora, una alla volta; «Riprendi ora» è solo della persona. Prova: `tests/contract/slices/s13-heat.ts`, 11 su 11 sui due server (10 rossi senza la cura); `cargo test --manifest-path native/server-metering/Cargo.toml --lib heat`; `a_hot_computer_is_seen_by_every_neighbour` e `a_command_is_stopped_on_the_books_and_goes_on_when_let_go` (`server-app`); `a_computer_that_stays_hot_lets_one_card_go_after_half_an_hour` (`server-dispatcher`). Non provati: macOS (`taskpolicy`, GPU, stato termico) e un carico vero. Manca l'attesa della prova visiva di un nodo: in Rust quella prova non è collegata.
- Chiuso il 26/12: **pagine native per le chat senza finestra** (#5743, NATDEL-06), e con loro **gli strumenti browser degli agenti**, che senza Bun rispondevano tutti 501 (mancava il dispatcher) e non erano in questo elenco. L'app del Mac legge gli ordini da `/__daemon/background-browser`; `open_browser_pane` aspetta la pagina prima di navigare; l'app resta sveglia finché gira un turno e la pagina si lascia alla fine. Una pane caduta si aspetta, e un'azione non finisce di nascosto sulla pagina headless (NATDEL-05). Prova: `tests/contract/background-browser.test.ts`, 3 su 3 sui due server (3 rossi senza la cura); `cargo test --manifest-path native/server-browser/Cargo.toml --lib background`; `a_page_is_asked_for_its_chat_or_card_and_let_go_when_the_turn_ends` (`server-app`). Non provati: macOS vero, e gli strumenti browser per i provider che li ricevono in linea (in Rust non li hanno).
- Chiuso il 26/12: **dalla consegna all'unione senza Bun**. Prova sul binario vero, con git e `gh` finti: `cargo test --manifest-path server-rs/Cargo.toml --test delivery_to_main` (una card consegnata è rivista e unita da sola; una in conflitto torna all'agente coi file; una con la PR su un altro ramo resta in review col motivo; un sotto-agente parte su un nodo finto). Per pezzo, in `server-app`:
  - **Il riconciliatore agisce** (`wire/tasks/reconciler/`), e le sue regole sono quelle di main. `PUT /api/boards/:id/reconciler` accetta `on`, solo da una persona. Prova: `landing::tests::reconciler`.
  - **Passo del conflitto** (`server-landing/src/conflict`): cura dell'elenco delle migrazioni, tre giri, poi una persona; il sì di prima vale solo a lavoro identico; conto unico dei rimandi. Prova: `landing::tests::conflicts`.
  - **Revisore della consegna e revisione programmata** (`wire/review/reconciler_reviews.rs`, `landing/flow/scheduled.rs`). Prova: `landing::tests::reviews`.
  - **Nessuna unione automatica senza un verdetto indipendente sul commit**: prima una card verde si univa senza che un revisore l'avesse vista. Prova: `a_card_no_reviewer_cleared_on_its_head_does_not_land_alone`.
  - **CI e misura delle consegne da un nodo** (`landing/node_delivery.rs`). Prova: `landing::tests::nodes`, con un client di nodo finto (vedi il punto aperto sulla corsia dei nodi).
  - **PR su un altro ramo** (#5825, LAND-23). Prova: `a_card_whose_pull_request_is_on_another_base_stays_out_with_the_reason`.
  - **Sotto-agente su un nodo** (#5731): scelta del nodo, prova del successivo, lettura, stop, ramo a casa ed esito una volta sola. Prova: `remote_children` in `server-app`.
  - **Consegne in attesa**: erano scritte su una connessione di sola lettura e un riavvio le perdeva. Prova: `a_delivery_whose_client_stopped_asking_reaches_review_when_the_bar_ends`.
  - Rinunciato, col motivo: la prova visiva sul ramo di un nodo. Serve il browser delle anteprime, che per un ramo senza worktree qui non c'è; la consegna passa e lo dice nel log, come Bun senza gestore delle anteprime.
- Chiuso il 26/12: **un solo scrittore**. Le scritture sciolte di `tasks` del cablaggio sono in `server-tasks` (`rows.rs` e i metodi del servizio); erano doppie, e ora sono una sola, l'avvio delegato, il freno di spesa di un progetto, la riscrittura dei pannelli all'avvio e lo stato del browser di una chat. La chiusura di un merge usa `release_waits_on_blocker` e `child_left_flight`, che prima non chiamava. Per le sei tabelle i file che scrivono sono elencati con il motivo, e uno nuovo fa rosso: `cargo test --manifest-path native/server-core/Cargo.toml --test single_writer`. Restano più file per tabella (colonne e gesti diversi), ognuno nell'elenco.
- Chiuso il 26/12: **`/__daemon/idle` e `restart-when-idle` rispondevano 501** senza Bun: nessun aggiornamento senza tagliare un turno. Il conteggio include card, merge, chat con un turno aperto e chat ferme su una domanda; l'attesa non ha tetto, perché nessun turno sopravvive al riavvio. Anche il censimento dei timer ora conta le card. Prova: `the_wait_ends_only_when_nothing_is_in_flight`, `a_parked_question_holds_the_restart_and_is_not_work` (`server-app`), e dal vivo 200 e 202 con uscita 0. Manca rispetto a Bun l'avviso alla persona quando l'attesa è lunga.
- Chiuso: **dispositivi abbinati** senza Bun. HEAD, richieste firmate, `touch` e `markNode` non finiscono nel 501. Prova: `cargo test --manifest-path server-rs/Cargo.toml --test solo_gate`.
- Chiuso: **comandi degli agenti al governor e congelatore di memoria**. Il governor riceve i comandi (`GovernorHost::agent_commands`) e il congelatore ha il suo `FreezerWorld` con il battito di 10 s (`wire/system_around/jobs/freezer.rs`), che chiama `work_frozen` e `work_thawed`. Prova: `the_governor_is_given_the_commands_of_the_agents` e `swap_stops_the_command_of_a_card_until_it_is_released` (`server-app`, su Linux con impronta di memoria e connessioni finte: il comando va davvero in stato `T`). L'orologio fermato dal governor: `a_frozen_command_of_a_card_stops_its_work_clock_until_it_is_let_go` (`server-metering`). Non provati: macOS vero, e l'orologio fermato dal congelatore di memoria (il dispatcher ferma solo le card che ha in volo). Manca il freno dei giri di check sotto swap: in Rust non gira, il congelatore agisce senza aspettarlo.
- Chiuso: **risveglio per esito di una card** (`wire/chat_around/card_wake.rs`). Un frame di card sveglia la chat che l'ha aperta, una volta per consegna, e il risveglio dei sotto-agenti non la ripete. Prova: `a_card_in_review_wakes_the_chat_that_opened_it_once` (`server-app`).

- Chiuso il 26/12: **riferimenti inesistenti** (#5698, ROUTE-ACCESS-02). Prova: `tests/contract/references.test.ts`, verde sui due server; la condivisione di card o chat assenti in `server-people/tests/solo.rs`.
- Chiuso il 26/12: **chi può chiamare le rotte che scrivono** (ROUTE-ACCESS-01). Prova: `tests/contract/person-routes.test.ts` e `tests/unit/route-access.test.ts`, che ora legge anche le rotte montate in Rust.
- Chiuso il 26/12: **le domande alla persona dichiarano la classe** (#5615, OPENQ-12). Prova: `tests/contract/slices/s11.ts`.
- Chiuso il 26/12: **ripresa dei turni dopo un riavvio**. Riprodotto sul solo Rust: motore nativo 0 su 4, riga ferma a `partial=1`; ora 4 su 4. Mancavano il riaggancio al boot (`wire/chat/reattach.rs`), l'ordine con i provider, lo spegnimento ordinato (un gestore di segnale usciva prima) e `chatTakesTurns` (#5599, #5651). Prova: `server-rs/tests/resume_after_restart.rs` (5 casi, riavvia il binario vero). Diverso da Bun: un turno di un motore interno al server, tagliato da un arresto pulito, qui si riprende; in Bun, dalla lettura del codice, resta «interrotto». Non provati: riaggancio nativo con un test committato, CLI ferma su una domanda, turni di card.
- Chiuso il 26/12: **un consenso salvato non salta la revisione di PowerShell** (#5725). Prova: `server-native-agent/tests/guard_powershell.rs` e i test di `server-chat-api/src/approvals`.
- Chiuso il 26/12: **registro delle azioni sulle card** senza Bun: nessuno lo scriveva, e nessuna riga `[HTTP]` finiva nel log (`wire/request_log.rs`). Prova: `tests/contract` sul solo Rust, `card-actions`.
- Chiuso il 26/12: **feed delle board ed elenco dei progetti** (`dispatchAttempts`, `orphanedMembers`, `linkedCheckout`). Prova: `bun run test:contract` sul solo Rust.
- Chiuso il 26/12: **ritorno a Bun** (`bun run server:bun`). La voce diceva che il server Rust non sa aspettare i turni: falso, `restart-when-idle` risponde 202 (voce sopra). A mentire era lo strumento, che chiedeva `shutdown`: ora aspetta i turni, `--now` li taglia, e se il server non risponde lo ferma. L'andata chiede a Bun `?zeroTurns=1`. Prova: `bun test ./scripts/server-sentinel.test.ts` («the way back by hand»). La copia del database (`~/.topics/backups/before-rust.db`) non viene ripristinata da sola.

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

- **«Approva per me» è collegato.** La CLI parte sul modo della politica in vigore (`review` → `default`): `the_cli_permission_mode_follows_the_policy_in_force` (`server-claude-code`). Selettore (`PATCH /api/topics/{id}` scrive `permission_policy`), `run_command` con `command_start_refusal`, chat figlia con `child_policy_pin`, motore nativo con `policy_autonomy`, e allargamento rifiutato a un agente su chat, progetto e default dell'app (le rotte che in Bun usano `permission-widening.ts` e `loosensAgentGuard`): `the_level_picker_run_command_child_chats_and_the_native_engine_read_the_policy` (`server-app`, sulle rotte vere e su un database migrato). Archiviare, eliminare, ripristinare o registrare un progetto passa da `world_refusal` (`server-projects/src/writes.rs`), giudicato da `world_widens`: `a_world_that_loosens_a_chat_is_seen` (`server-shared`).
- **Spostare una card non allarga i permessi di una chat.** `move_to_project` scrive `topics` dentro `write_keeping_policies`. Prova: `moving_a_card_to_a_looser_board_keeps_the_policy_of_its_chats` (`server-tasks`), rossa senza la correzione.
- **Preferenze avvisi.** Le rotte leggono e scrivono (a un agente no), la notifica di prova risponde, e la scrittura vale per la persona (`person_for_own_setting`): `the_persons_notice_preferences_are_written_read_and_tried` (`server-app`). Il push guarda tipo e canale di ogni dispositivo: `a_push_follows_the_preferences_of_each_persons_channel` (`server-attention`); l'avviso di `person-key` passa di lì come `Decide` (`wire/chat_around/person_key.rs`).
- **Cloud: una sessione avviata prima di un riavvio si raccoglie (#5433).** Prova: `after_a_restart_whoever_only_reads_collects_the_delivery` e gli altri casi di `server-remote-agents/tests/cloud_resume.rs`.
- **Guardia: la grammatica di shell di #5438 e #5454.** Prova: `more_of_the_grammar_is_read` e `text_a_shell_reads_on_stdin_is_judged_as_commands` (`server-native-agent/tests/guard_shell_grammar.rs`).
- **Una mail interrotta a metà invio non si rimanda da una copia con `TOPICS_QUIET=1` (#5445).** Prova: `a_quiet_copy_neither_checks_nor_resends_a_mail_cut_mid_send` (`server-attention`).
- **L'aiutante di traduzione finisce con il server che l'ha avviato (#5455).** Il sorgente Swift è quello di Bun, byte per byte: `the_translation_helper_is_the_one_bun_ships` (`server-system-around`). Il comportamento su macOS non è provato.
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

- **Tetto ai turni che partono da soli** (card a355f1c8): attesa alla porta della chat, risvegli (sotto-agenti, processi, lavori programmati, posta), ripresa dopo un riavvio, sotto-agenti nativi, dispatcher, slot pesanti per numero di core. Prova: `turn_ceiling::tests` e `turn_ceiling_door::tests` (`server-shared`), `over_the_machine_ceiling_a_turn_nobody_typed_waits_and_a_persons_message_starts` e `a_dispatched_turn_waits_only_when_no_person_wrote_it` (`server-chat-api`), `places_follow_the_cores_and_a_loaded_machine_admits_nobody` (`server-app`).
- **Prompt in coda di un sotto-agente nativo** (a355f1c8): sta sulla riga finché la chat non apre il turno, e dopo un riavvio si rimanda. Prova: `a_task_that_never_opened_a_turn_is_sent_again_after_a_restart` e `the_task_of_a_child_is_on_its_row_only_until_the_route_answers` (`server-native-agent/tests/subagent.rs`).
- **Anteprime che dormono** (a355f1c8): dopo 30 minuti senza nessuno collegato l'anteprima si chiude, la porta la tiene un ascoltatore e la prima richiesta la riaccende. Prova: `a_preview_nobody_opens_sleeps_and_the_first_request_wakes_it_on_its_port` (`server-review`). Non riportato: lo script di un solo file lanciato senza `bun run`.
- **Anteprime rimaste delle chat** (a355f1c8): ogni 10 minuti, ciò che una chat ferma ha lasciato in ascolto da 12 ore senza visite si chiude, con la riga per riaprirlo. Prova: `a_listener_left_by_a_still_chat_is_closed_after_twelve_unused_hours` e `a_visitor_is_somebody_else_connected_to_the_port` (`server-system-around`). Il collegamento (`wire/system_around/jobs/leftovers.rs`) è compilato, non provato dal vivo.
- **CPU dei processi staccati** (a355f1c8): ciò che una chat lascia staccato resta sul suo conto, e il tempo dei processi già finiti conta come della flotta. Prova: `what_a_chat_left_detached_stays_on_it_until_it_ends`, `an_orphan_never_seen_under_a_chat_is_named_by_its_environment`, `a_child_born_and_gone_between_two_readings_is_counted_once` (`server-metering`). La lettura su macOS non è provata. Le sessioni della flotta ora sono registrate, ma senza il nome del progetto.
- **`TOPICS_HEAVY_SLOT_PRESSURE=off`** spegne le letture della macchina per `/api/heavy-slot`.
- **`GET /api/topics`** conta i progetti registrati fra quelli noti. Prova: `a_registered_project_claims_its_worktrees_and_keeps_its_own_row_when_it_stands_alone` (`server-chat-api`).
- Già nel ramo: gusci in attesa (#5482, `drain.sh` identico allo script di main), attesa del PTY bridge (#5493), `channelChats` (#5350).

## Portando main, dal 24/12

- Chiuso il 25/12: **migrazioni** allineate a main, con il passo in codice di `20261223074137` portato in `server-db`. Prova: `bun test server/db/migrations-embedded.test.ts server/db/migration-registry-integrity.test.ts`.
- Chiuso il 25/12: **accessi stretti da main** (ruoli `owner`, appaiamento, connessioni, il cookie di un dispositivo appaiato che non firma più, passkey approvata dal Mac). Rust resta più stretto in due punti: con l'ancora di root e nessuna chiave rifiuta anche se `person-protection` dice `off`, e il proprietario dell'installazione è rinominato solo da sé.
- Chiuso il 25/12: **chi fa i passi di una card**, le regole di main (`server-core/src/step_owners.rs`): card presa in mano o lavoro a una persona non partono e non riprendono, `ai_ask` non è più letto come `board`, approvazione e merge automatico chiedono la persona dove la chiede main. Le scritte le fa solo Bun; le rotte in Rust non ci sono. Prova: `cargo test --manifest-path native/server-core/Cargo.toml step_owners` e `every_protection_alone_keeps_the_card_in_review` (`server-landing`).
- Chiuso il 26/12: **guardia sui comandi allineata a main**. `server-native-agent` compila i file di guardia di `turn-host` (find, git, cartella protetta, spostamenti, rm, kill) e tiene il porting di `unbash` come secondo parere: un comando passa solo se passa entrambi. Portati anche `inline-scripts`, `shell-inline-code`, la riscrittura PowerShell, il controllo dei comandi programmati (`scheduled_command_refusal`), `watchTurnCreations` e la cartella occupata di `production-isolation`. Prova, con `TOPICS_BUN_ROOT` su un checkout di main fuori da `/tmp`: `bun test ./native/server-native-agent/parity-review.test.ts` 6/6 e, copiato in quel checkout, `parity-guard.test.ts` 20/20, nessun caso più permissivo (Rust è più severo su stringhe rotte o annidate a fondo); `cargo test --manifest-path native/server-native-agent/Cargo.toml` exit 0.
- Chiuso il 26/12 (#5615): **`/api/home-files` e `?latest=1`** sono in Rust (`server-files/src/home`, `wire/files/home.rs`). Prove: `cargo test --manifest-path native/server-files/Cargo.toml --lib home`, `bun test ./native/server-files/parity-secrets.test.ts` (contenuti segreti e nomi giudicati come in Bun) e `parity.test.ts` per `latest`. Non provati: macOS (cestino, Quick Look, Spotlight, scambio e clone dei file), Windows (lì il file si riconosce dal percorso, non dal numero), e una sessione vera dell'app con la firma.
- **Turni programmati senza firma** (`commandStartRefusal`, `unsigned-start.ts`): Rust scrive `unsigned_start` e `switched_off_by` come Bun (`provenance_tests`, `server-metering`, dal 26/12) e solo la persona accende o cambia un lavoro acceso, ma non rilegge il giudizio dei lavori avviati da un agente sotto Bun. Prima di accendere devono essere zero (`switch-on.md`, riga 8).
- **Funzioni di main del 24 e 25/12**: ciò che manca è fra i bloccanti aperti. Con `bun` nel PATH `server-worktrees` `parity_on_the_disk` e `parity_of_the_collector` erano rossi (consegna precedente, non rilanciati).
- Chiuso il 26/12: **righe di main dal 26/12**: #5730, #5737, #5711, #5712, #5747, #5777, #5806, #5816, #5787, #5745 con la sua migrazione, ognuna con un test che porta il nome della regola (`git log --grep '#NNNN'`). #5720 non serve (l'icona si ricontrolla ogni 2 s); #5774 vale per lo script MCP di Bun, che il server Rust avvia. #5731, #5717 e #5773 sono complete dal 26/12.
- **Senza Bun**: il `get_task` di `server-mcp` stampa i commenti senza i tag di #5774, e il confronto del catalogo MCP con Bun ha rossi (strumenti di Bun che Rust non ha).

## Entrato in `server/` su main e non portato

Elenco del 26/12 a fine lavoro (`git log HEAD..origin/main -- server shared server.ts`, main a fe3280a30). Il ramo contiene main fino a 07f46fa92.

| PR | cosa | in Rust |
| --- | --- | --- |
| #5825 | una card con la PR non basata sul ramo principale non si integra, e il motivo è detto | portata: `other_base` in `server-app` |
| #5775 | Health segnala la porta Rust che non resta su | la parte è di Bun con la porta accesa; `rust-front` in `/api/system/health` di Rust da controllare |
| #5822 | l'elenco delle migrazioni incorporate di Bun non sta più in git | niente da portare: `server-db` legge la cartella |

## Da misurare

- Ogni crate su macOS e Windows, non solo compilato. Ultima CI finita (d9d1bb484, 26/12): Ubuntu, Windows e arm64 (solo compilato) verdi, Mac Intel 1870 verdi e 6 rossi (`the_real_live_checkout_guard_judges_git_commands`, `a_change_reaches_the_windows_and_noise_does_not`, `the_gestures_that_remove_files_are_the_persons`, `a_stage_outside_the_app_is_told_once`, `a_connection_is_added_by_the_person_only`, `viewers_downloads_mirror_and_state`).
- La parità di ogni crate sull'albero unito: la CI fa `cargo test`, la parità con Bun oggi si lancia a mano.
- Misurato il 26/12 su Linux, sull'albero unito: contratto senza Bun 1796 verdi, 91 rossi, tutti ganci di prova (`s6-test`); con `TOPICS_RUST_GATE=1 TOPICS_RUST_SLICES=all` 1888 verdi e 0 rossi. `cargo test --workspace` aveva tre rossi: uno vero (un secondo scrittore di `tasks`, corretto), uno che vuole il turn host compilato e uno instabile; gli ultimi due passano rilanciati da soli.
- Migrazione su una copia del database vero, confrontata riga per riga: lo strumento c'è (`scripts/rust-port/db-check.ts`), la copia sta sul Mac.
- Una giornata su una copia, con turni veri, riavvii a metà e terminali aperti.
- Chiuso il 27/12: il test instabile `a_card_on_a_github_repository_lands_through_its_pull_request`. I `gh` finti dei test aspettavano tutti lo stesso ritmo verso GitHub; ora no, e la suite di `server-app` passa intera (con il turn host compilato).
- Misurato il 27/12 su Linux dopo consegna-unione: contratto senza Bun, rossi solo i 91 ganci di prova (`s6-test`). Parità di `server-landing` con Bun: `auto_merge` 53/53; in `flow` 1 differenza, del mondo di prova (la guardia «land già in coda» sta un passo prima); in `github` 1 per il campo `base` di #5825, che in `server/` di questo ramo non c'è ancora, e 2 già rosse prima; in `history` 10 sul testo di una query, su codice non toccato.

## Database, dalla verifica del 24/12

- Chiuso: **due server sullo stesso database**. Il lucchetto `daemon-process.lock` è lo stesso di Bun e si prende prima di aprire il file. Prova dal vivo il 26/12: con Bun acceso il server Rust esce 1 con «Another Topics server is already running», e al contrario lo stesso. Due home diverse sulla stessa cartella dati non sono coperte, in nessuno dei due.
- Chiuso: **testo non UTF-8**. Le migrazioni leggono come Bun (`server-db/tests/bun_inputs.rs`). Altrove non c'è un `get::<String>` seguito da `unwrap`: una cella guasta dà un errore alla richiesta, non ferma il processo. `db-check.ts` dice se una copia ne ha (`scripts/rust-port/db-check.test.ts`), e il piano lo chiede a zero.
- Da fare sul Mac (`switch-on.md`, prova sulla copia): un database vero, le migrazioni su macOS e Windows.

## Accesso e segreti, dalla verifica ostile del 24/12

- Chiuso: il server senza Bun ricorda che un dispositivo è un nodo (la prova si fermava all'avvio: due server nella stessa home). Prova: `python3 native/gate/tests/live_parity.py node-memory`, verde il 26/12.
- Chiuso: un cookie ripetuto in due intestazioni viene unito dal cancello per tutte le rotte. Prova: `two_cookie_lines_become_one` in `server-rs/src/gate.rs` e `solo_gate`.
- Chiuso il 26/12: il token del profilo pubblico si confronta a tempo costante. Prova: `only_the_shared_token_matches` (`server-system-around`). In Bun resta com'era.
- Corretti undici difetti, tutti con la loro prova; 360.000 richieste al cancello senza differenze con Bun.
- Non blocca l'accensione perché è identico nei due: riportando indietro l'orologio una licenza scaduta torna valida (`security/license.rs`, `from_payload`; serve un segno del tempo salvato, da decidere per entrambi).
- Non provati, per la prova sul Mac: portachiavi vero, permessi su Windows, tutto macOS.

## Guardia sulle cancellazioni, dalla verifica ostile del 24/12

- In Rust ferma tutto ciò che ferma Bun: 315.000 comandi, nessuno più permissivo.
- La cura di main (`find -delete`, `git clean -d -f`, `mkdir -p` su una cartella esistente) è in Rust dal 26/12: 20 prove di `native/server-native-agent/tests/guard_holes.rs` sono riaccese. Le 11 ancora ignorate passano in tutti e due i server.
- Chiuso: il controllo sul checkout di produzione è collegato. Prova: `the_real_live_checkout_guard_judges_git_commands` (`server-native-agent`).
- Chiuso: `native/turn-host` passa il contratto `turn-host-guards-contract` di main (22/22, il 26/12, da un checkout fuori da `/tmp`). Rispetto a main ha in più: tetto alle graffe e al codice riletto (`{a,b}{a,b}…` esauriva la memoria, `eval eval …` faceva abortire il processo) e la sostituzione attaccata a una parola (`foo:a=(<(…))`), che mancava.
- Un comando con 1 MB di heredoc supera i 60 secondi.
