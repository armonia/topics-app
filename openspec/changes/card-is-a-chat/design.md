# Design: una card è una chat con uno stato

## 1. Il modello di oggi (letto sul sorgente il 16/12, `e1c4d9779c`)

### Schema
- **Chat**: `topics` (`server/db/migrations/001-initial.sql:9-24`). La chiave della conversazione è `session_key` (`topic:<8 caratteri dell'id>`). Colonne aggiunte dopo che contano qui: `worktree_id`, `machine_id`, `standalone` (044), `agent_team_role` (026), `listed` (`20261214203457-topic-listed.sql:12`: le chat di card e dei sotto-agenti restano a 0).
- **Messaggi**: `messages` (`001-initial.sql:69-82`), legati per `session_key`. Chi scrive: `author_person_id` e `author_device_id` (`095-message-author.sql:21-22`). Nel loopback senza cookie l'autore ricade sul proprietario predefinito (`server/lib/message-author.ts:28-34`), quindi **oggi l'autore di un messaggio non è una firma**.
- **Card**: `tasks` (`001-initial.sql:134-149`, più 123 colonne aggiunte in 63 migration). I legami con le chat sono quattro, e nessuno è stabile:
  - `assigned_topic_id`: la chat dell'agente **di questo giro** (`026-master-topic-mode.sql:20`). Si svuota a ogni rimessa in coda e chiusura (`server/services/tasks/status.ts:261,1187,1237,1266,1337`, `delivery.ts:92,180,236`).
  - `created_by_topic_id` (093): la chat che l'ha aperta, scritta dal server.
  - `origin_topic_id` (`20261103130000-task-card-origin.sql:14`): la stessa cosa, solo da mostrare.
  - `channel_topic_id` (`20261115120000-task-channel-topic.sql:12`): il canale Jarvis.
- **Tentativi**: `task_attempts` (`065-task-fanout.sql:16-32`), una riga per giro o tentativo, con la sua `topic_id`, il ramo e il worktree.
- **Thread della card**: `task_comments` (`001-initial.sql:186`, più `kind`, `origin`, `message_id`, `quiet`).
- **Sotto-agenti**: `subagents` (`20261001203100-subagents.sql:20-37`), legati alla madre per `parent_session_key`. Il motore nativo li fa chat (`subagents.session_key`, `20261004180000-subagents-native-runtime.sql:17`), il CLI terminali (`terminal_sessions.parentSessionKey`).

### Misure sul DB vivo (sola lettura, 16/12)
| | numero |
|---|---|
| card | 8.982 (done 8.778, review 48, in_progress 22, todo 70, backlog 64) |
| card con `assigned_topic_id` | 1.729, tutte su chat `archived = 1` |
| card fatte senza chat collegata | 7.107 |
| chat per card (da `task_attempts`) | 2,06 in media, massimo 55; 606 card ne hanno più di una |
| commenti | 149.056 (service 53.146, comment 45.611, status 43.590, delivery 5.482) |
| card su un nodo (`machine_id`) | 485 |
| chat in tutto | 12.009, di cui 11.469 archiviate |

### Come una card ha la sua chat
- Il dispatcher crea una chat a ogni lancio (`server/services/task-dispatcher-launch.ts:249-268`). Ne riusa una sola cosa: la chat della card che la bloccava, se `reuse_blocker_context` (`:110`).
- La chat nasce `background: true` (archiviata, senza tab) e `standalone` per le card senza progetto (`server/boot/dispatcher.ts:262-282`).
- Il primo messaggio è il kickoff (`buildKickoff`, `server/services/task-dispatcher-kickoff.ts:155`), mandato come turno `user` (`task-dispatcher-launch.ts:400`): nella chat il kickoff è un messaggio «dell'utente» che nessuna persona ha scritto.

### Come si annidano i sotto-agenti
- `spawn_agent` (`server/mcp/tool-catalog.ts:628`) fa nascere un figlio col `parentSessionKey` della madre.
- La sidebar li raccoglie per chiave della madre (`client/src/lib/buildSidebarItems.ts:416-445`) e li mostra nella fisarmonica `SubagentsToggle` (`client/src/components/Sidebar/TopicTree.tsx:1178-1195,1260-1270`).

### Sidebar e board
- Il ridisegno #3026 (12/12) ha tolto la fisarmonica «N card» sotto ogni chat e ha messo la sotto-tab Board nella card del progetto.
- La #3693 (aperta) rimette le card aperte sotto la chat che le ha aperte (`TopicCardsNest.tsx`, `topicCards.ts`).
- Il drawer della card (`client/src/components/Board/TaskDetail.tsx`) mette già insieme commenti e trascrizione in un solo elenco (`taskTimeline.ts:1-30`), ma solo per la sessione di `assigned_topic_id` (`TaskDetail.tsx:1104-1115`). Quando quella si svuota, la trascrizione sparisce dalla card.

### Review, land e ok
- Rotte: review `server/routes/tasks-board.ts:934`, land `:1223` e `server/routes/tasks-land.ts:756`, commenti `tasks-board.ts:1377`.
- Chi firma una scrittura sulla board si decide in un posto solo, `resolveRequestSigner` (`server/lib/request-signer.ts:33-41`):
  - una credenziale di sessione firma l'agente con il suo id;
  - le altre credenziali firmano `agent:unidentified`;
  - il segno dell'interfaccia senza credenziale firma `user`;
  - il resto firma `agent:unknown`.
- Ok a vista (`server/services/visual-ok-gate.ts`):
  - serve se la card tocca `client/src` o se il brief lo chiede (`:70-74`);
  - vale una parola di persona nel thread dopo l'entrata in review (`:80-84`);
  - un «ok» semplice scritto da una persona atterra la card (`tasks-board.ts:1386-1392`).
- La chat ha un'altra regola di firma, `sentByAgent` (`server/routes/chat.ts:895`), e un altro autore, `authorFor` (`chat.ts:378-380`). Le due non si parlano, e da qui nasce la card 0f97cbaa.

### Nodi remoti
- Una card con `machine_id` gira sul nodo. Qui resta una maniglia sulla corsa, i commenti del nodo si rispecchiano sulla card (`server/services/task-dispatcher-remote-node.ts:1-20,150-165`) e la chat dell'agente vive sul nodo.

## 2. Il modello unificato

### Identità: una chat, uno stato opzionale
- **`tasks.topic_id`** (nuova, `TEXT`, indice unico parziale `WHERE topic_id IS NOT NULL`) è **la chat della card**. Si scrive al primo lancio o quando una chat riceve uno stato, e non si svuota più.
- `assigned_topic_id` resta per ciò che è oggi, «chi sta girando adesso». Dopo la fase 3 coincide con `topic_id` per tutte le card locali, e allora diventa una colonna da ritirare (fase 6).
- **Una chat senza riga in `tasks` è una chat.** Con una riga è una chat con uno stato, cioè una card. «Dai uno stato a questa chat» crea la riga con `topic_id` = la chat. «Togli lo stato» archivia la riga, e la chat resta.
- **Niente spostamento di colonne.** `tasks` è lo stato di lavoro (barra, CI, consegna, land) e resta dov'è. La parola «card» sopravvive solo nella UI della board, come nome di una chat vista dalla board.

### Card esistenti
- **Il backfill di `topic_id`** si fa in una migration idempotente, in quest'ordine:
  1. `assigned_topic_id`, se la chat esiste;
  2. altrimenti la chat dell'ultimo tentativo (`task_attempts` con `idx` più alto e topic esistente);
  3. altrimenti resta `NULL`.
- **Nessuna chat inventata.** Una card senza chat (le 7.107 fatte, le todo mai partite) si apre come chat di sola lettura fatta del suo thread. Una card aperta senza chat la riceve al primo lancio o alla prima parola di una persona.
- **Le chat precedenti di una card** (i 606 casi con più di una) restano dove sono. La chat della card le elenca come «giri precedenti» (`task_attempts`), apribili. Non si fondono: i messaggi hanno ordini e rami propri, e fonderli non si annulla.

### Le chat di card nascoste
- Oggi nascono archiviate (`background: true`). Dalla fase 4, **una chat con uno stato aperto (todo, in lavorazione, review) è `listed`** e si vede nella sidebar sotto la chat che l'ha aperta (`created_by_topic_id`) o sotto il progetto. La forma è quella della #3693, con il chip di stato: un oggetto solo, non una fisarmonica «card» accanto a quella dei sotto-agenti.
- Fatte e archiviate escono dalla sidebar e restano sulla board.
- I sotto-agenti (chat senza stato) restano nella loro fisarmonica.

### L'agente della card è la chat
- Dalla fase 3 il dispatcher, al lancio, usa `tasks.topic_id` se c'è (il riuso esiste già, `task-dispatcher-launch.ts:249-251`) invece di `createTopic`.
- Il contesto del modello riparte pulito a ogni giro, come oggi: si chiude la sessione del provider legata alla chat (`claude_code_sessions`, `codex_sessions`, motore nativo) e nella chat resta un segno «giro nuovo».
- Il kickoff diventa un messaggio **di sistema** visibile, non più un `user` che sembra della persona.
- I tentativi paralleli (fan-out) sono chat figlie della chat della card, con `parent_session_key` = quella della card. Il vincitore consegna, come oggi.

### I sotto-agenti
- Non cambiano: aiutanti senza stato, dentro la chat che li ha lanciati.
- Se un aiutante deve diventare lavoro con worktree, CI e land, gli si dà uno stato: diventa una card figlia, con `parent_task_id` se la madre è una card. La differenza per la persona è una sola e si vede: **ha un chip di stato o no**.

### L'ok della persona nella chat
- **Chi firma.** Un messaggio è della persona quando la richiesta che l'ha scritto passa da `resolveRequestSigner` come `human`: la stessa regola dei commenti, scritta in un posto solo e letta da `chat.ts` invece di `sentByAgent`/`authorFor`. La firma si salva sulla riga (`messages.signer`, nuova: `user` o `agent:<id>`), perché un messaggio ripreso da un journal o rimandato dopo un riavvio la deve conservare.
- **Cosa conta come ok.**
  - Nella chat della card, su una card in review: un sì semplice firmato da una persona (`isSightOkYes`) entra nella stessa strada di un commento «ok» (`tasks-board.ts:1386-1392`). Il server scrive un commento della persona con `message_id` = il messaggio e `origin = 'chat'`; il cancello legge il thread come oggi e non cambia.
  - Un messaggio non-sì è un parere: la card torna in lavorazione. Il turno che quel messaggio apre **è** la ripresa, quindi non si sveglia l'agente una seconda volta.
  - In un'altra chat: conta solo la risposta a `ask_user_question` con `task_ids` (nuovo campo, gli id li valida il server). La risposta della persona scrive un commento della persona su ognuna delle card nominate, legato al messaggio (Da decidere 2). Un agente può fare la domanda, non risponderla.
- **Chi non firma.**
  - Un «ok» con firma d'agente su una card in review **non è un parere**: la rotta risponde 409 con «solo una persona dà l'ok» e la card non si muove. Oggi la rigetta e risveglia l'agente (0f97cbaa: 7 card rimandate).
  - Un ospite non firma (Da decidere 3).
- **Il rinforzo (fase 2).** Oggi il segno dell'interfaccia è un'intestazione che un processo locale senza credenziale può mandare, e il loopback senza cookie fa del proprietario l'autore. Quindi sulla stessa macchina l'ok di un commento è fabbricabile da un `curl`, ed è così già oggi. La fase 2 lo chiude per commenti e chat insieme:
  - la firma `user` vuole una **credenziale di persona**: il cookie del dispositivo (telefono, LAN), oppure una credenziale della shell desktop che il server dà alla shell all'avvio e che la shell tiene solo in memoria, mai in un file o nell'ambiente dei figli;
  - un processo agente gira con l'ambiente ripulito da quella credenziale e con la sua credenziale di sessione, che firma sempre `agent:<id>`.
  - Il test che lo prova è una richiesta col segno dell'interfaccia, senza credenziale di persona, dal loopback: deve firmare `agent:unknown`.

### La board come vista
- Dalla fase 5, `GET /api/boards/:projectId/tasks` resta com'è (le e2e della board sono il contratto) e ogni card porta `topicId`.
- Aprire una card apre **la chat**, cioè la pane della chat, con sopra la banda dello stato: stato, barra, CI, bottoni di review e land, anteprime. È ciò che oggi fanno `TaskHeadStrip` e `TaskDeliveryBand`.
- Il drawer smette di avere una sua conversazione: la sua parte di thread (commenti di servizio, consegne) entra nella chat come righe di sistema, con la stessa unione di `taskTimeline.ts`, spostata in `shared/` perché la usano chat e board.

### Nodi remoti
- La chat della card sul principale è uno **specchio**: mostra i commenti rispecchiati, come oggi, e un collegamento alla chat sul nodo.
- Le parole della persona nello specchio vanno al nodo come commenti, come oggi.
- L'ok si firma **solo sul principale**, dove si fa il land. Un nodo non firma mai per una persona: un commento rispecchiato da un nodo porta la firma `agent:<nodo>`.
- Portare la trascrizione del nodo nella chat del principale è fuori da questa change: costa banda e non serve all'ok.

### CLI e MCP degli agenti
- `create_task` e `create_global_task` restano e creano una chat con uno stato. Il campo nuovo, opzionale, è `chat_id`, per dare lo stato a una chat esistente. Lo può usare solo la sessione di quella chat o una persona: lo stesso controllo di proprietà di `send_to_agent`.
- `get_task`, `get_global_task` e `list_tasks` riportano `topic_id`. `update_task` e `comment_task` non cambiano, e un `comment_task` resta un commento.
- `ask_user_question` riceve `task_ids` (sopra).
- `spawn_agent` non cambia.
- Niente strumenti nuovi: un nome in più è contesto in più a ogni chiamata per tutte le sessioni.

### Regola zero
- Niente nomi, host o account nel codice. Chi può firmare l'ok viene da `TOPICS_SIGHT_OK_APPROVERS` (vuoto = ogni persona dell'organizzazione) e dalla tabella `people` e `orgs`, mai da un nome scritto.
- Le parole del «sì» restano in `visual-ok-gate.ts`, in più lingue, come oggi.

## 3. Rischi
- **Doppia ripresa.** Una parola della persona nella chat della card in review apre un turno e, come commento, risveglierebbe l'agente. La regola è che il commento-specchio di un messaggio è `quiet` rispetto al dispatcher. Mutazione in `acceptance.md`.
- **Atterrare per sbaglio.** Un «ok» detto a una domanda diversa, nella chat della card, atterrerebbe. Vale solo su una card in **review** e dopo `review_at`, come per i commenti. In ogni altro stato è testo.
- **Card con 55 chat.** La lista dei giri precedenti si carica a richiesta, non all'apertura.
- **Le sessioni cambiano chat a metà della transizione.** Fino alla fase 3 `topic_id` e `assigned_topic_id` possono essere diversi: la UI legge `topic_id ?? assigned_topic_id`.
