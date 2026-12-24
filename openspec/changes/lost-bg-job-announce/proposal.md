# Lavoro in background perso: si rilancia da solo

## Perché
- Due lavori in background sono andati persi in 14 giorni senza che nessuno lo dicesse in chat: il giro in più all'agente poteva chiudersi con NO_REPLY o non partire.
- L'avviso che chiedeva di scrivere una parola per farlo ripartire lasciava il lavoro fermo finché la persona non rispondeva (decisione del 21/12: il lavoro perso si rilancia da solo).

## Cosa cambia
- Alla perdita, in ogni chat, un solo giro all'agente: guarda se il lavoro ha già avuto effetto; se sì manda l'esito con `jc s` (se chi l'ha chiesto non l'ha già) e risponde FATTO, se gira ancora risponde ANCORA IN CORSO, se no lo rilancia una volta e risponde RILANCIATO. Della perdita in chat non scrive niente.
- Come si lega il rilancio al lavoro perso: un comando con `run_command` e `retry_of` (letto dove Topics mette l'esito, `detail.output`), oppure con lo stesso identico comando; un agente con un solo `spawn_agent` nella risposta, perché `spawn_agent` non ha `retry_of`: l'unico agente nuovo nato in quella risposta è il rilancio.
- Prima di dare per perso un comando confermato assente dall'elenco, il tick chiede a Topics come è finito (`GET /api/scripts/<id>/end`): l'elenco tiene solo gli ultimi dieci finiti, e Topics ricorda l'esito di quelli che ne escono. Se è finito, segue il normale giro degli esiti.
- I lavori persi già gestiti prima di questa versione (avvisati o chiusi) non ricevono la riga nuova: una correzione una tantum, al primo avvio, li segna come già detti.
- Il codice scrive una riga sola nella chat d'origine (`bg:<id>:perso_detto`), scelta da ciò che è successo davvero: «⚠️ «X» si era perso dalle HH:MM: l'ho rilanciato.» (c'è un rilancio nella catena o l'agente l'ha detto), «…: non sono riuscito a rilanciarlo.» (né l'uno né l'altro). Con FATTO o ANCORA IN CORSO nessuna riga; FATTO vale anche se un sotto-agente lanciato per controllare è entrato nella catena. HH:MM è l'ora della perdita, nel fuso del Mac.
- Se si perde anche il rilancio: un giro che controlla soltanto, nessun altro lancio; se non risulta fatto, «⚠️ «X» si è perso di nuovo dalle HH:MM: non sono riuscito a rilanciarlo.»
- Rete di sicurezza: se il giro non è mai partito (riavvio, giro cancellato), dopo trenta minuti la riga la scrive il tick dallo stato della catena. Mai di notte fuori dal privato del proprietario, mai con la quota ferma.
- Tolti l'avviso con la parola da scrivere e il blocco dei lavori persi nel contesto del turno.

## Prova
- `cargo test --test tick` in `services/channels`: `a_lost_job_is_relaunched_once_and_the_chat_reads_one_line`, `a_lost_job_that_already_did_its_work_is_closed_as_done_without_a_loss_line`, `a_finished_command_that_left_the_list_is_not_announced_as_lost`, `a_finished_third_attempt_that_left_the_list_gets_no_final_notice`, `a_lost_relaunch_is_checked_first_and_stays_silent_when_it_had_its_effect`, `a_checking_agent_does_not_turn_done_into_relaunched`, `a_one_off_fix_that_fails_leaves_no_done_marker`, `a_lost_relaunch_gets_the_final_notice_and_no_other_relaunch`, `a_lost_job_whose_agent_stays_silent_is_announced_in_its_chat_once`, `no_word_to_type_and_no_lost_jobs_block_are_left_in_the_sources`, `a_lost_agent_is_relaunched_with_spawn_agent_and_linked_without_retry_of`, `lost_jobs_handled_before_the_install_are_not_announced_again`.
- `bun test server/routes/processes.forgotten-end.test.ts`: l'esito di un comando uscito dall'elenco.
- `cargo test --test launch`: `a_retry_is_read_from_run_command_as_topics_serves_it`, `the_only_new_agent_in_the_answer_to_a_lost_agent_is_its_relaunch`; `cargo test --test wake`: `the_declared_relaunch_is_read_from_the_result_wherever_topics_puts_it`.
