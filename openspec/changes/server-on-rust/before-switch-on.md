# Da chiudere prima di accendere il server Rust

Raccolto dalle consegne delle card. Una riga esce solo con la prova accanto.

## Bloccanti

Nessuno aperto fra quelli raccolti fino al 26/12. Le condizioni per accendere
(funzioni mancanti, rotte a 501, Mac) stanno in `switch-on.md`.
- **Turni programmati senza firma** (`server/schedule/unsigned-start.ts`, PERSON-SIG-16 e PERMPOL-08): il giudizio non è portato. Oggi Rust è più stretto di Bun su ciò che nasce o cambia lì: senza firma un lavoro nasce spento, e accenderlo, cambiarlo da acceso o lanciarlo da spento risponde 403 (`server-metering/src/schedule/routes.rs`), quindi `agentJobs: auto` non ha effetto. Resta scoperto ciò che arriva da Bun: un lavoro già acceso senza firma (`unsigned_start` pieno) riparte senza guardare se la politica si è stretta o se l'azione è quella giudicata, e la sua chat non è fissata a quella politica; restano le regole fisse sui comandi. Manca anche `contentDigest` rimandato come `seen`: un lavoro riscritto mentre la persona conferma si accende lo stesso. Letto nel codice, non provato con un test.

- Chiuso il 26/12: **un solo scrittore**. Le scritture sciolte di `tasks` del cablaggio sono in `server-tasks` (`rows.rs` e i metodi del servizio); erano doppie, e ora sono una sola, l'avvio delegato, il freno di spesa di un progetto, la riscrittura dei pannelli all'avvio e lo stato del browser di una chat. La chiusura di un merge usa `release_waits_on_blocker` e `child_left_flight`, che prima non chiamava. Per le sei tabelle i file che scrivono sono elencati con il motivo, e uno nuovo fa rosso: `cargo test --manifest-path native/server-core/Cargo.toml --test single_writer`. Restano più file per tabella (colonne e gesti diversi), ognuno nell'elenco.
- Chiuso il 26/12: **`/__daemon/idle` e `restart-when-idle` rispondevano 501** senza Bun: nessun aggiornamento senza tagliare un turno. Il conteggio include card, merge, chat con un turno aperto e chat ferme su una domanda; l'attesa non ha tetto, perché nessun turno sopravvive al riavvio. Anche il censimento dei timer ora conta le card. Prova: `the_wait_ends_only_when_nothing_is_in_flight`, `a_parked_question_holds_the_restart_and_is_not_work` (`server-app`), e dal vivo 200 e 202 con uscita 0. Manca rispetto a Bun l'avviso alla persona quando l'attesa è lunga.
- Chiuso: **dispositivi abbinati** senza Bun. HEAD, richieste firmate, `touch` e `markNode` non finiscono nel 501. Prova: `cargo test --manifest-path server-rs/Cargo.toml --test solo_gate`.
- Chiuso: **comandi degli agenti al governor e congelatore di memoria**. Il governor riceve i comandi (`GovernorHost::agent_commands`) e il congelatore ha il suo `FreezerWorld` con il battito di 10 s (`wire/system_around/jobs/freezer.rs`), che chiama `work_frozen` e `work_thawed`. Prova: `the_governor_is_given_the_commands_of_the_agents` e `swap_stops_the_command_of_a_card_until_it_is_released` (`server-app`, su Linux con impronta di memoria e connessioni finte: il comando va davvero in stato `T`). L'orologio fermato dal governor: `a_frozen_command_of_a_card_stops_its_work_clock_until_it_is_let_go` (`server-metering`). Non provati: macOS vero, e l'orologio fermato dal congelatore di memoria (il dispatcher ferma solo le card che ha in volo). Il freno dei giri di check sotto swap gira e il congelatore lo aspetta (chiuso il 26/12): `the_beat_interrupts_a_heavy_round_of_checks_under_sustained_swap` (`server-app`).
- Chiuso: **risveglio per esito di una card** (`wire/chat_around/card_wake.rs`). Un frame di card sveglia la chat che l'ha aperta, una volta per consegna, e il risveglio dei sotto-agenti non la ripete. Prova: `a_card_in_review_wakes_the_chat_that_opened_it_once` (`server-app`).

- **Riferimenti inesistenti** (main, #5698, ROUTE-ACCESS-02): Bun ora rifiuta, Rust ha portato solo l'import dei transcript. Da portare: indice di ramo senza messaggio, pin di un messaggio che la chat non ha, handoff per una card che non esiste, archiviazione di una memoria assente, condivisione di card o chat assenti, indice di checkpoint come `0junk`.
- **Ritorno a Bun** (`bun run server:bun`): il server Rust non sa aspettare i turni (`restart-when-idle` risponde 501), quindi il ritorno taglia quelli in volo. La copia del database fatta all'accensione (`~/.topics/backups/before-rust.db`) non viene ripristinata da sola.

## Difetti di Bun riprodotti, da correggere nei due server

- Corretto in Rust, aperto in Bun: `isPrivateHost` del ponte del Mac lascia passare `[::ffff:127.0.0.1]`. Prova: `server-agents-around/tests/private_host.rs`.
- Corretto (main per Bun): `framable` risolveva il nome due volte. In Rust il controllo è alla connessione. Prova: `the_connection_refuses_a_name_that_resolves_inside` (`server-browser-api`).
- Corretto: chiave Ed25519 di ordine piccolo (main per Bun; Rust: `security_low_order_keys`, `person_key_small_order`).
- Corretto in Rust, aperto in Bun: un `admin` di un'organizzazione può diventare `owner` e retrocedere il proprietario. Prova: `an_admin_neither_becomes_owner_nor_touches_one` (`server-people/tests/solo.rs`).
- Corretto in Rust, aperto in Bun: un'identità non ospite può cambiare nome ed email di chiunque. Prova: `a_name_and_address_are_changed_by_the_person_or_by_who_administers_them`.
- Corretto in Rust, aperto in Bun: `POST /api/connections` salva comandi eseguiti dal server senza chiedere una persona. Prova: `solo_gate` e `tests/contract/divergences.test.ts`.
- Corretto in Rust, aperto in Bun: due approvazioni creano due dispositivi, e un `personId` sconosciuto ne crea uno `owner` senza persona. Prova: `a_pairing_is_decided_once_and_an_unknown_person_gets_no_device` e `tests/contract/divergences.test.ts`.
- Corretto in Rust, aperto in Bun: il webhook di pagamento accetta firme con data nel futuro. Prova: `a_delivery_is_judged_by_its_signature_then_its_installation` (`server-system-around`).
- Corretto in Rust, aperto in Bun: una copia con `TOPICS_QUIET=1` chiude le anteprime orfane del server vero (`sweepOrphans` in `server/boot/preview-delivery.ts` non passa da `quietSkip`; ci passa solo la spazzata accanto), e «liberate le porte» si scrive senza rileggerle.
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


## Chiusi il 26/12, senza Bun

Contract intero senza Bun: `bun tests/contract/solo-count.ts` (tutte le fette e tutti gli altri file, non solo i gruppi della CI): 2013 su 2013, zero rossi, un caso saltato in `ws` perché chiede le fette accese davanti a Bun (misurato di nuovo il 26/12 su Linux, dopo l'unione con `topics/rust-port` ae1e34a5). `solo-count.ts` ora stampa il caso che cade.

- **Rotte che rispondevano 501** (`/api/system/health`, `external-sessions`, `hub-live`, `tabs/resolve`). Stesso stato e stessa forma di Bun, confrontati richiesta per richiesta, e dentro il contract (`http`, `s6-test`).
- **Rotte di test** (il gruppo `s6-test`, 92 rossi). Prova: fetta `s6-test`, 136/136.
- **Card rimandate che non si risvegliavano** e **strumenti del turno in corso spariti rileggendo la chat**, due difetti trovati misurando. Prova: il contract intero.
- **Chiusura delle chat** (`close-state`). Prova: fetta `s14-close-state`, 65/65.
- **Chi fa i passi di una card** (prendi, ridai, scelta per passo, stop). Prova: fetta `s13-step-owners`, 36/36.
- **Card grandi e previsione del piano.** Prova: fetta `s15-big-cards`, 36/36, e `the_pass_counts_mothers_and_dates_a_big_card_with_history` (`server-app`).
- **Accensione dei lavori programmati dalla chat.** Prova: fetta `s16-chat-jobs`, 18/18.
- **Pausa per carico della macchina** (`machine-heat`). Prova: fetta `s17-machine-heat`, 8/8, e `a_hot_machine_climbs_the_ladder_pauses_once_and_gives_everything_back` (`server-metering`). L'attesa a macchina calda della prova visiva di una consegna dal nodo non c'è: i check di quella consegna ora girano (`measure_node_delivery`, arrivato con `topics/rust-port`), la prova visiva no (`prove_delivery` in `wire/dispatcher/remote/delivery.rs` scrive sulla card che manca). macOS vero non provato.
- **Una finestra appena aperta perdeva ciò che si diceva subito dopo la risposta** (`/ws`): Rust la contava solo dopo il 101, Bun nello stesso passo. Cadeva a volte il caso `ws` del trascinamento. Prova: `a_window_hears_what_is_said_between_its_answer_and_its_first_byte` (`server-hub`) e il contract `ws` ripetuto.
- **Albero dei consumi.** `GET /api/usage/consumption/tree`, nella versione della card ceb54e2d arrivata con `topics/rust-port`, che ha anche il registro dei comandi del server già finiti (quella di questo ramo è stata revocata). Prova: `cargo test --manifest-path native/server-app/Cargo.toml --test consumption_tree_sources` e `bun test ./native/server-chat/parity_consumption_tree.test.ts`.
- **Sotto-agente isolato** (`isolation: "worktree"`, WORKTREE-14): rispondeva 501. Ora il worktree nasce con `server-worktrees` prima del figlio, che riceve cartella e ramo; senza un progetto risponde 400 come Bun. Prova: `an_isolated_child_works_in_a_worktree_of_its_own` (`server-subagents`, rossa prima), `an_isolated_child_gets_a_worktree_of_the_project_of_its_folder` (`server-app`, git vero) e i quattro casi nuovi della fetta `s5`, registrati su Bun. Il motore nativo in un worktree non è provato: chiamerebbe un modello.
- **Copia quieta che chiudeva anteprime vere.** Con `TOPICS_QUIET=1` la pulizia d'avvio delle anteprime orfane girava lo stesso: i percorsi del database copiato sono quelli del server vero, e così le sue anteprime. Ora non parte, e «freed» si scrive solo per le porte che, rilette, non tiene più nessuno; quelle ancora occupate si dicono a parte. Prova: `the_orphan_sweep_closes_nothing_it_cannot_tell_from_a_claimed_server` e `a_port_is_said_to_be_freed_only_once_nobody_holds_it` (`server-app`, rosse prima).
- **`/api/system/presence`**: mancavano `stale` e `ageMs`, e le sessioni fuori da Topics erano sempre zero, anche nella card di Discord. Ora risponde con l'ultimo conteggio e lo rinfresca dietro, come Bun (2 s), e legge lo stesso censimento di `/api/external-sessions`. Prova: `an_old_presence_count_says_so_with_its_age` (`server-app`, rossa prima); dal vivo, con una sessione esterna finta, Rust e Bun danno lo stesso conteggio e gli stessi campi.
- **Passo del conflitto del riconciliatore** (KANBAN-RECON-07). Prova: `a_conflict_goes_back_with_files_cards_and_a_new_branch_and_stops_at_the_cap`, `a_conflict_on_the_generated_list_alone_is_cured_without_an_agent` (`server-review`), `a_conflicting_land_sends_the_card_back_when_an_agent_can_be_resumed` (`server-app`).
- **Preferenze avvisi e `sendNotice`.** Chiuso da una card precedente, riga sopra («Preferenze avvisi»).
- **Pulizia dei worktree a tre modi.** Arrivata con `topics/rust-port`. Prova: `cargo test --manifest-path native/server-worktrees/Cargo.toml` con `bun` nel PATH, `parity_on_the_disk` e `parity_of_the_collector` compresi, e `the_collectors_notes_and_the_branch_stamp_reach_the_card` (`server-app`).
- **Cartella dei segreti.** Ai terminali e alle chat Claude mancava la regola che la fa saltare a Read, Grep e Glob (`Read(//**/.topics-secrets/**)`). Prova: `bun test ./native/server-chat/parity/checks.test.ts`, 33/33.
- **Testo degli obiettivi, forma delle impostazioni, esito di un avviso di sistema.** Prova: parità `server-chat-around` `goals` (52/52) e `runtime` (22/22), `server-attention` (13/13).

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
- Chiuso il 25/12: **chi fa i passi di una card**, le regole di main (`server-core/src/step_owners.rs`): card presa in mano o lavoro a una persona non partono e non riprendono, `ai_ask` non è più letto come `board`, approvazione e merge automatico chiedono la persona dove la chiede main. Prova: `cargo test --manifest-path native/server-core/Cargo.toml step_owners` e `every_protection_alone_keeps_the_card_in_review` (`server-landing`). Le rotte sono chiuse sotto, il 26/12.
- Chiuso il 26/12: **guardia sui comandi allineata a main**. `server-native-agent` compila i file di guardia di `turn-host` (find, git, cartella protetta, spostamenti, rm, kill) e tiene il porting di `unbash` come secondo parere: un comando passa solo se passa entrambi. Portati anche `inline-scripts`, `shell-inline-code`, la riscrittura PowerShell, il controllo dei comandi programmati (`scheduled_command_refusal`), `watchTurnCreations` e la cartella occupata di `production-isolation`. Prova, con `TOPICS_BUN_ROOT` su un checkout di main fuori da `/tmp`: `bun test ./native/server-native-agent/parity-review.test.ts` 6/6 e, copiato in quel checkout, `parity-guard.test.ts` 20/20, nessun caso più permissivo (Rust è più severo su stringhe rotte o annidate a fondo); `cargo test --manifest-path native/server-native-agent/Cargo.toml` exit 0.
- **Arrivato con main il 26/12 (#5615), non portato**: le rotte `/api/home-files` («i file di questo Mac», con il riconoscimento dei contenuti segreti), il rifiuto di `ask_user_question` quando una domanda non dichiara una classe da persona (`permission.ts`) e `?latest=1` nell'elenco dei file. A server Rust acceso il client nuovo le chiede e non le trova. Il contratto registra la classe (`tests/contract/golden/s11.json`): senza Bun i casi «pin a question» e le due letture che lo seguono restano rossi finché non è portata.
- Chiuso il 26/12: **rami rimasti senza cartella (#5787)**. Il ramo di una PR unita con squash si giudica dai file della PR, nella pulizia, dopo un merge e nella passata sui rami `topics/*` senza worktree (al massimo 100 a giro, solo in `remove`, con la ref di custodia). Prova: `parity_of_the_collector`, `parity_of_the_preview` e `parity_of_merged_pull_requests` (`server-worktrees`), con i casi «leftover branch» e «the merged pull request of a branch». La lettura vera da GitHub (`merged_pulls`, `server-app`) è collegata, non provata dal vivo.
- **Turni programmati senza firma** (`commandStartRefusal`, `unsigned-start.ts`): Rust scrive `unsigned_start` e `switched_off_by` come Bun (`provenance_tests`, `server-metering`, dal 26/12) e solo la persona accende o cambia un lavoro acceso, ma non rilegge il giudizio dei lavori avviati da un agente sotto Bun. Prima di accendere devono essere zero (`switch-on.md`, riga 8).
## Entrato in `server/` su main dopo l'ultima fusione (45feeab08), non portato

Elenco del 26/12 (`git log 45feeab08..origin/main -- server shared server.ts`).

| PR | cosa | in Rust |
| --- | --- | --- |
| #5698 | ogni rotta che scrive dice chi può chiamarla, con un test; riferimenti inesistenti rifiutati | da portare (accessi) |
| #5725 | rifiuti fissi su una riga PowerShell, e il consenso salvato non salta la revisione | da portare (guardia) |
| #5730 | un ramo vuoto su una board senza repo non blocca la consegna | da portare |
| #5731 | sotto-agenti: il lancio su un nodo prova il successivo e dice perché ha fallito | da portare |
| #5737, #5711 | la consegna in review non trattiene l'agente; un rifiuto lo sveglia una volta | da portare |
| #5712 | il ciclo obiettivo legge le card aperte della chat dalla board | da portare |
| #5717 | il verificatore cerca nella cartella `dir:` della card | da portare |
| #5743 | una chat senza finestra ha una pagina nativa | da portare |
| #5747 | una card si integra in un checkout senza `main` locale | da portare |
| #5773 | il revisore automatico parte solo su una PR verde | da portare |
| #5774 | `get_task` stampa i tag del feedback | da portare (script MCP di Bun) |
| #5777 | il limite di sessione del cloud non è pagato dal Mac | da portare |
| #5720 | un'icona di progetto cambiata si vede in pochi secondi | da portare |
| #5745 e la migrazione `20261226090000-task-fault-reporters` | arrivati durante il lavoro | da portare |
| #5775 | lo stato del server davanti nella Salute | solo in Bun: con Rust da solo non c'è un davanti da dichiarare |
| #5806 | il limite di sessione del cloud tiene il costo misurato e usa la quota rimasta | da portare |
| #5816, #5825 | conflitto e coda di merge letti sulla card | da portare |
| #5822 | l'elenco delle migrazioni non è più nel repo | in Rust le migrazioni si leggono già dalla cartella; il riallineamento cerca ancora il file generato |

## Da misurare

- Ogni crate su macOS e Windows, non solo compilato. Ultima CI finita (d9d1bb484, 26/12): Ubuntu, Windows e arm64 (solo compilato) verdi, Mac Intel 1870 verdi e 6 rossi (`the_real_live_checkout_guard_judges_git_commands`, `a_change_reaches_the_windows_and_noise_does_not`, `the_gestures_that_remove_files_are_the_persons`, `a_stage_outside_the_app_is_told_once`, `a_connection_is_added_by_the_person_only`, `viewers_downloads_mirror_and_state`).
- Rosso nei test di `server-app`, area del landing: `a_card_on_a_github_repository_lands_through_its_pull_request` passa da solo e cade con gli altri test del landing («Land accodato» oltre i 30 s). Cade allo stesso modo su `topics/rust-port` a bfcff301 (26/12). Causa non cercata.
- Parità di crate rossa per il banco di prova, non per il server: `server-claude-code/parity-engine.test.ts` manda un modo di permesso vuoto (sostituito `default` a mano: 79/79), e `server-chat-around/parity.routes.test.ts` non parte: il suo finto `server/db.ts` non esporta `bestEffortWrite`.

- La parità di ogni crate sull'albero unito: la CI fa `cargo test`, la parità con Bun oggi si lancia a mano.
- Migrazione su una copia del database vero, confrontata riga per riga: lo strumento c'è (`scripts/rust-port/db-check.ts`), la copia sta sul Mac.
- Una giornata su una copia, con turni veri, riavvii a metà e terminali aperti.
- Test instabile, anche prima del 26/12: `a_card_on_a_github_repository_lands_through_its_pull_request` passa da solo e fallisce insieme agli altri tre di `landing::tests::pulls`.

- Un messaggio per tutte le finestre può mancare a una appena aperta: `server-hub` risponde 101 al client e solo dopo registra la finestra presso Bun (`Hub::serve`), dove Bun da solo fa le due cose insieme. Visto due volte il 26/12, a macchina carica, nei casi `app socket` di `tests/contract/ws.test.ts` con `TOPICS_RUST_SLICES=all`. Da correggere registrandola prima della risposta.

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
