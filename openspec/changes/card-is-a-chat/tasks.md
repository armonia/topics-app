# Fasi

Lo stato lo dicono git e il test, non la casella. Ogni fase si unisce da sola e si annulla da sola: le migration aggiungono e basta, e ciò che cambia comportamento sta dietro una lettura che, se manca il dato, cade sul vecchio. Le barre sono in `specs/acceptance.md`. Codice e commenti in inglese (`check:comment-language`), testi per le persone in italiano. Nessun nome nel codice (regola zero).

Ordine: **F1a → F2 → F1b → F3 → F4 → F5 → F6**.

## F1a La chat della card resta, e un ok d'agente non rimanda indietro nessuna card
Rende da sola e si unisce senza l'occhio di Attilio (niente UI nuova, solo dati che restano e un rifiuto). Il 409 della 1.6 da solo avrebbe evitato l'incidente del 15/12 (7 card rimandate). Risolve **in parte** 0f97cbaa: l'ok in chat arriva con la F1b.
- [ ] 1.0 Copia del DB prima della migration (`VACUUM INTO` nella cartella delle copie), scritta dal passo di migration e verificata dal test.
- [ ] 1.1 Migration: `tasks.topic_id`, indice unico parziale, e backfill nell'ordine:
  1. `assigned_topic_id`;
  2. il tentativo con `selected_at`;
  3. il tentativo più recente per `created_at`.

  Una chat già presa da un'altra card (`reuse_blocker_context`) resta a chi l'ha aperta per prima. Rigenerare `server/db/migrations-embedded.ts`.
- [ ] 1.2 Il dispatcher scrive `topic_id` al primo lancio, se è vuoto (`task-dispatcher-launch.ts:249-269`).
  - Se riusa la chat di un'altra card (`:109-110`), non lo scrive.
  - Nessuno lo svuota: le UPDATE di `status.ts` e `delivery.ts` toccano solo `assigned_topic_id`.
- [ ] 1.3 `TaskDetail.tsx` legge la sessione da `topicId ?? assignedTopicId`, quindi la trascrizione resta dopo il ritorno in coda, il parcheggio e `done`. «Giri precedenti» elenca le altre chat di `task_attempts`, caricate a richiesta. Il drawer cambia solo nella fonte, non nella forma.
- [ ] 1.6 `tasks-board.ts` (comments): un sì con firma d'agente su una card in review risponde 409 con un testo per la persona. Il commento non si salva, la card resta in review e nessun agente riparte. Vale anche per le card che girano su un nodo: la rotta è sul principale.
- **Barra**: le righe F1a di `specs/acceptance.md`.

## F2 La firma della persona non si fabbrica
Prima della F1b: l'ok in chat nasce già con una firma che un agente non legge.
- [ ] 2.1 La shell Tauri si associa come un dispositivo (`device-auth`): abbinamento al primo avvio, segreto di dispositivo suo.
- [ ] 2.2 Il segreto sta nel Keychain di macOS (o nel portachiavi del sistema) con una ACL limitata all'eseguibile firmato della shell. Mai in `daemon-state.json`, in un file o nell'ambiente dei figli. Senza portachiavi, nessun segreto.
- [ ] 2.3 `resolveRequestSigner` firma la persona solo col segreto di un dispositivo associato (shell, telefono, browser associato) o con l'identità di persona verificata di un canale (2.5). Il segno dell'interfaccia da solo, anche dal loopback, firma `agent:unknown`.
- [ ] 2.4 Il firmatario porta l'identità: `{ kind: "human", personId, role: owner | member | guest }`, letta dalla credenziale e non dalle intestazioni (`request-signer.ts:34-42`). `hasSightOk` legge il ruolo invece di confrontare la stringa `user` (`visual-ok-gate.ts:81`): un ospite non firma. Le firme vecchie restano valide come oggi.
- [ ] 2.5 Canali: la risposta firma la persona quando il ponte del canale, con la sua credenziale, dichiara un `sender` che il server riconosce come l'identità di una persona dell'organizzazione (`person-identities.ts:75-77`). Un mittente ignoto resta `agent:unidentified`, un ospite `guest`.
- [ ] 2.6 Browser su localhost: è il proprietario (`device-auth.ts:174-176`) solo col segno della persona, senza nessuna credenziale d'agente e con un dispositivo associato. Il loopback da solo non firma più.
- [ ] 2.7 Gli agenti (dispatcher, `spawn_agent`, terminali) firmano sempre `agent:<id>` con la loro credenziale di sessione.
- **Barra**: le righe F2.

## F1b L'ok detto nella chat conta
- [ ] 1.4 Firma e turno, due regole separate:
  - il composer (`chatApi.sendMessage`, `client/src/lib/apiChat.ts:146-153`) e la risposta a `ask_user_question` mandano il segno della persona, più la credenziale della F2;
  - `server/routes/chat.ts` salva la firma di `resolveRequestSigner` in `messages.signer` (migration);
  - `sentByAgent` (`chat.ts:895`) **resta** e classifica il turno: sostituirlo farebbe dei messaggi della persona un'automazione fermata da `turn-gate.ts:9-12`.
- [ ] 1.4b Nella chat della card in review:
  - un sì firmato da una persona scrive il commento della persona (`message_id`, `origin = 'chat'`, `quiet` per il dispatcher) e passa da `sightOkHoldOf` come un commento;
  - un altro testo della persona fa tornare la card in lavorazione, senza una seconda sveglia;
  - un messaggio d'agente (`send_chat_message`, `fromAgent`) non muove lo stato e, se è un sì, riceve 409.
- [ ] 1.5 `ask_user_question` accetta `task_ids`:
  - la risposta firmata da una persona scrive un commento della persona su ognuna delle card, legato al messaggio;
  - vale anche per le card che girano su un nodo, senza chat sul principale;
  - gli id fuori dalla board di chi chiede vengono rifiutati quando si fa la domanda.
- [ ] 1.7 Skill `ui-design` per la tab della chat e per «giri precedenti», con il prima e il dopo affiancati. Si chiude con la conferma di Attilio.
- **Barra**: le righe F1b. L'e2e scrive l'ok **dal composer vero**.

## F3 Ogni giro della card continua nella sua chat
- [ ] 3.1 Il lancio usa `tasks.topic_id`, se c'è, al posto di `createTopic`.
- [ ] 3.2 Il confine di contesto (`messages.role = 'system'`, tipo `context-boundary`):
  - il motore nativo manda al modello solo ciò che viene dopo l'ultimo confine;
  - Claude Code CLI ottiene un id di sessione nuovo (`resetSession`);
  - Codex ottiene un thread nuovo (riga di `codex_sessions` cambiata), perché `/clear` non lo fa dimenticare (`topics-commands.ts:78`);
  - un provider senza nessuna delle due strade non lavora card in questa forma.

  Niente cancella messaggi, a differenza di `/clear` (`:65`).
- [ ] 3.3 Il kickoff è un messaggio di sistema, non `user`.
- [ ] 3.4 Fan-out: ogni tentativo è una chat figlia della chat della card. `reuse_blocker_context`: la card bloccata nasce come ramo (chat-fork) della chat della bloccante.
- [ ] 3.5 Nodi remoti: nessun cambio di lancio. La chat della card sul principale è lo specchio, con il collegamento alla sessione del nodo.
- **Barra**: le righe F3.

## F4 Una chat può avere uno stato, e la sidebar lo mostra
- [ ] 4.1 Nella testata della chat c'è «Dai uno stato»: crea la riga `tasks` con `topic_id` = la chat, e alla prima corsa il worktree. «Togli lo stato» archivia la riga e la chat resta.
- [ ] 4.2 `create_task` e `create_global_task` ricevono `chat_id`, col controllo di proprietà. `get_task` e `list_tasks` riportano `topic_id`.
- [ ] 4.3 Sidebar: una chat con stato aperto è `listed`, sotto la chat che l'ha aperta o sotto il progetto, con il chip di stato. Si costruisce su #3693, senza una fisarmonica in più. Le chat fatte escono dalla sidebar.
- [ ] 4.4 Skill `ui-design`, con il prima e il dopo affiancati. Si chiude con la conferma di Attilio.
- **Barra**: le righe F4.

## F5 Aprire una card apre la sua chat
- [ ] 5.1 L'unione di commenti e messaggi (`taskTimeline.ts`) si sposta in `shared/` e la usa anche la pane della chat.
- [ ] 5.2 Quando la chat ha uno stato, la sua pane ha la banda dello stato (`TaskHeadStrip`, `TaskDeliveryBand`). Dalla board, la card apre la chat.
- [ ] 5.3 Il drawer resta solo per le card senza chat (le storiche): la chat di sola lettura fatta del thread.
- **Barra**: le righe F5.

## F6 Pulizia
- [ ] 6.1 `assigned_topic_id` si legge da `topic_id` per le card locali. La colonna resta per i nodi finché serve, ed esce in una migration a parte quando nessun lettore la usa (`check:deadcode`).
- [ ] 6.2 Via il codice del drawer che duplica la chat.
- **Barra**: le righe F6.
