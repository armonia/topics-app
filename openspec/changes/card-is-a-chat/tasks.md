# Fasi

Lo stato lo dicono git e il test, non la casella. Ogni fase si unisce da sola e si annulla da sola: le migration aggiungono e basta, e ciò che cambia comportamento sta dietro una lettura che cade sul vecchio se manca il dato. Le barre sono in `specs/acceptance.md`. Codice e commenti in inglese (`check:comment-language`), testi per le persone in italiano. Nessun nome nel codice (regola zero).

## F1 La chat della card è la sua tab primaria, e l'ok detto lì conta
Rende da sola: risolve 0f97cbaa e lascia leggibile la conversazione di una card anche dopo una rimessa in coda o la chiusura.
- [ ] 1.1 Migration: `tasks.topic_id` (indice unico parziale) e backfill da `assigned_topic_id`, poi dall'ultimo `task_attempts.topic_id` esistente. Rigenerare `server/db/migrations-embedded.ts`.
- [ ] 1.2 Il dispatcher scrive `topic_id` al primo lancio, se è vuoto (`task-dispatcher-launch.ts:249-269`). Nessuno lo svuota: le UPDATE di `status.ts` e `delivery.ts` toccano solo `assigned_topic_id`.
- [ ] 1.3 `TaskDetail.tsx`: la sessione si legge da `topicId ?? assignedTopicId`. La trascrizione resta dopo il ritorno in coda e dopo `done`. «Giri precedenti» elenca le altre chat di `task_attempts`, caricati a richiesta.
- [ ] 1.4 `server/routes/chat.ts`: la firma del messaggio viene da `resolveRequestSigner`, non più da `sentByAgent` da solo, e si salva in `messages.signer` (migration). Un sì firmato `user` nella chat della card in review scrive il commento della persona con `message_id` e `origin = 'chat'`, `quiet` per il dispatcher, e passa da `sightOkHoldOf` come un commento. Un non-sì in review fa tornare la card in lavorazione senza una seconda sveglia.
- [ ] 1.5 `ask_user_question` accetta `task_ids`. La risposta firmata `user` scrive un commento della persona su ognuna, legato al messaggio. Gli id fuori dalla board di chi chiede vengono rifiutati quando si fa la domanda.
- [ ] 1.6 `tasks-board.ts` (comments): un sì con firma d'agente su una card in review risponde 409 con un testo per la persona, e la card resta in review.
- [ ] 1.7 Skill `ui-design` per la tab della chat e per «giri precedenti», con il prima e il dopo affiancati. Si chiude con la conferma di Attilio.
- **Barra**: le righe F1 di `specs/acceptance.md`.

## F2 La firma della persona non si fabbrica
- [ ] 2.1 Credenziale della shell desktop: il server la dà alla shell all'avvio, la shell la tiene in memoria e la manda come intestazione. Mai in un file o nell'ambiente dei figli.
- [ ] 2.2 `resolveRequestSigner` firma `user` solo con il cookie del dispositivo o con la credenziale della shell. Il segno dell'interfaccia da solo firma `agent:unknown`. Vale per board e chat, perché c'è un solo firmatario.
- [ ] 2.3 Gli agenti (dispatcher, `spawn_agent`, terminali) partono con l'ambiente senza la credenziale della shell.
- **Barra**: le righe F2.

## F3 Ogni giro della card continua nella sua chat
- [ ] 3.1 Il lancio usa `tasks.topic_id`, se c'è, al posto di `createTopic`. La sessione del provider si chiude prima del giro (il contesto riparte pulito) e nella chat resta il segno «giro nuovo».
- [ ] 3.2 Il kickoff è un messaggio di sistema, non `user`.
- [ ] 3.3 Il fan-out: ogni tentativo è una chat figlia della chat della card.
- [ ] 3.4 Nodi remoti: nessun cambio di lancio. La chat della card sul principale è lo specchio, con il collegamento alla sessione del nodo.
- **Barra**: le righe F3.

## F4 Una chat può avere uno stato, e la sidebar lo mostra
- [ ] 4.1 Nella testata della chat c'è «Dai uno stato». Crea la riga `tasks` con `topic_id` = la chat, e alla prima corsa il worktree. «Togli lo stato» archivia la riga e la chat resta.
- [ ] 4.2 `create_task` e `create_global_task` ricevono `chat_id`, col controllo di proprietà. `get_task` e `list_tasks` riportano `topic_id`.
- [ ] 4.3 Sidebar: una chat con stato aperto è `listed`, sotto la chat che l'ha aperta o sotto il progetto, con il chip di stato. Si costruisce su #3693, senza una fisarmonica in più. Le chat fatte escono dalla sidebar.
- [ ] 4.4 Skill `ui-design`, con il prima e il dopo affiancati. Si chiude con la conferma di Attilio.
- **Barra**: le righe F4.

## F5 Aprire una card apre la sua chat
- [ ] 5.1 L'unione di commenti e messaggi (`taskTimeline.ts`) si sposta in `shared/` e la usa anche la pane della chat.
- [ ] 5.2 La pane della chat ha la banda dello stato (`TaskHeadStrip`, `TaskDeliveryBand`) quando la chat ha uno stato. Dalla board, la card apre la chat.
- [ ] 5.3 Il drawer resta solo per le card senza chat (le storiche): la chat di sola lettura fatta del thread.
- **Barra**: le righe F5.

## F6 Pulizia
- [ ] 6.1 `assigned_topic_id` si legge da `topic_id` per le card locali. La colonna resta per i nodi finché serve, ed esce in una migration a parte quando nessun lettore la usa (`check:deadcode`).
- [ ] 6.2 Via il codice del drawer che duplica la chat.
- **Barra**: le righe F6.

## Ordine
- F1 prima di tutto.
- F2 subito dopo: l'ok in chat non deve restare a lungo forte quanto quello dei commenti di oggi.
- F3 vuole F1.
- F4 vuole F3: una chat a cui dai uno stato deve continuare in sé stessa.
- F5 vuole F4, F6 viene per ultima.
