# Lavoro in background perso: si rilancia da solo

## Perché
- Due lavori in background sono andati persi in 14 giorni senza che nessuno lo dicesse in chat: il giro in più all'agente poteva chiudersi con NO_REPLY o non partire.
- L'avviso che chiedeva di scrivere una parola per farlo ripartire lasciava il lavoro fermo finché la persona non rispondeva (decisione del 21/12: il lavoro perso si rilancia da solo).

## Cosa cambia
- Alla perdita, in ogni chat, un solo giro all'agente: guarda se il lavoro ha già avuto effetto; se sì risponde FATTO, se no lo rilancia una volta con `retry_of` e risponde RILANCIATO. In chat non scrive niente.
- Il codice scrive una riga sola nella chat d'origine (`bg:<id>:perso_detto`), scelta da ciò che è successo davvero: «⚠️ «X» si era perso dalle HH:MM: l'ho rilanciato.» (c'è un rilancio nella catena o l'agente l'ha detto), «…: era già fatto.» (FATTO), «…: non sono riuscito a rilanciarlo.» (né l'uno né l'altro). HH:MM è l'ora della perdita, nel fuso del Mac.
- Se si perde anche il rilancio: nessun giro e nessun altro lancio, solo «⚠️ «X» si è perso di nuovo dalle HH:MM: non sono riuscito a rilanciarlo.»
- Rete di sicurezza: se il giro non è mai partito (riavvio, giro cancellato), dopo trenta minuti la riga la scrive il tick dallo stato della catena. Mai di notte fuori dal privato del proprietario, mai con la quota ferma.
- Tolti l'avviso con la parola da scrivere e il blocco dei lavori persi nel contesto del turno.

## Prova
- `cargo test --test tick` in `services/channels`: `a_lost_job_is_relaunched_once_and_the_chat_reads_one_line`, `a_lost_job_that_already_did_its_work_is_closed_as_done_with_one_line`, `a_lost_relaunch_gets_the_final_notice_and_no_other_relaunch`, `a_lost_job_whose_agent_stays_silent_is_announced_in_its_chat_once`, `no_word_to_type_and_no_lost_jobs_block_are_left_in_the_sources`.
