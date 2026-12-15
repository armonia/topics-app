# Design: una card è una chat con uno stato

## 1. Il modello di oggi (letto sul sorgente il 16/12, `e1c4d9779c`)

### Schema
- **Chat**: `topics` (`server/db/migrations/001-initial.sql:9-24`). La chiave della conversazione è `session_key` (`topic:<8 caratteri dell'id>`). Colonne aggiunte dopo che contano qui: `worktree_id`, `machine_id`, `standalone` (044), `agent_team_role` (026), `listed` (`20261214203457-topic-listed.sql:12`: le chat di card e dei sotto-agenti restano a 0).
- **Messaggi**: `messages` (`001-initial.sql:69-82`), legati per `session_key`. Chi scrive: `author_person_id` e `author_device_id` (`095-message-author.sql:21-22`). Nel loopback senza cookie l'autore ricade sul proprietario predefinito (`server/lib/message-author.ts:28-34`), quindi **oggi l'autore di un messaggio non è una firma**.
- **Card**: `tasks` (`001-initial.sql:134-149`, più 123 colonne aggiunte in 63 migration). I legami con le chat sono quattro, e nessuno è stabile:
  - `assigned_topic_id`: la chat dell'agente **di questo giro** (`026-master-topic-mode.sql:20`). Si svuota:
    - quando la card torna in coda dalla consegna (`delivery.ts:92,180,236`);
    - nelle rimesse in coda di `status.ts` (`:1187,1237,1266,1337`);
    - nel parcheggio in backlog (`status.ts:261`, non una chiusura).

    Una chiusura non la svuota per regola, ma 7.107 card fatte non ce l'hanno più (sotto). Delle 1.374 fatte dal 1/12, 413 ce l'hanno ancora.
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
- La chat ha un'altra regola, `sentByAgent` (`server/routes/chat.ts:895`), che **classifica il turno**: persona o automazione (`server/lib/chat-turn-origin.ts:20-28`). Un turno d'automazione si ferma quando il progetto è in pausa (`server/services/turn-gate.ts:9-12`). L'autore viene da `authorFor` (`chat.ts:378-380`). Le due regole non si parlano, e da qui nasce la card 0f97cbaa.
- **Il composer non manda il segno della persona.** `chatApi.sendMessage` (`client/src/lib/apiChat.ts:146-153`) manda solo `Content-Type`. Passato da `resolveRequestSigner`, un messaggio scritto dalla persona oggi firmerebbe `agent:unknown` (`request-signer.ts:37-41`).
- **Un agente scrive in qualunque chat «as the user».** `send_chat_message` (`server/mcp/tool-catalog.ts:762-769`) manda `fromAgent: true` (`server/mcp/chat-tools.ts:36`), che fa un turno d'automazione e non una firma di persona. Ma il messaggio finisce comunque come `role: 'user'` nella chat di arrivo.
- **Chi ha le chiavi della macchina.** Il loopback è il proprietario per definizione (`server/lib/device-auth.ts:174-176`). Il token del daemon sta in `~/.topics/daemon-state.json` (`server/services/daemon-state.ts:8,35-36`): la shell Tauri lo legge da lì (`desktop-tauri/src-tauri/src/daemon_record.rs:6`), e può leggerlo ogni processo dello stesso utente, agenti compresi.
- **I canali.** Una risposta da Discord o WhatsApp arriva con una credenziale condivisa e firma `agent:unidentified` (`request-signer.ts:38-39`). Il mittente verificato dal canale (`sender`, `server/lib/person-identities.ts:75-77`) oggi decide l'autore del messaggio, non la firma.
- **Il confronto della firma.** Il firmatario porta solo una stringa: `user` o `agent:<id>`. `hasSightOk` confronta l'autore con `user`/`guest` (`visual-ok-gate.ts:81`, `isPersonSpeech`). Chi sia la persona, e se sia un ospite, il firmatario non lo sa.

### Nodi remoti
- Una card con `machine_id` gira sul nodo. Qui resta una maniglia sulla corsa, i commenti del nodo si rispecchiano sulla card (`server/services/task-dispatcher-remote-node.ts:1-20,150-165`) e la chat dell'agente vive sul nodo.
- **Sul principale una card del nodo non ha nessuna chat.** Per 2 delle 7 card dell'incidente del 15/12 non c'era dove dire l'ok, se non sulla card.

### /clear e contesto
- `/clear` cancella i messaggi della chat (`server/routes/topics-commands.ts:65`) e poi dice al provider di dimenticare (`:72-78`). Codex non sa dimenticare: la chat si svuota, il modello ricorda (`:78`, `clearPolicy.ts`). Oggi non esiste un modo di ripartire da zero **tenendo** la conversazione visibile.

## 2. Il modello unificato

### Identità: una chat, uno stato opzionale
- **`tasks.topic_id`** (nuova, `TEXT`, indice unico parziale `WHERE topic_id IS NOT NULL`) è **la chat della card**. Si scrive al primo lancio o quando una chat riceve uno stato, e non si svuota più.
- `assigned_topic_id` resta per ciò che è oggi, «chi sta girando adesso». Dopo la fase 3 coincide con `topic_id` per tutte le card locali, e allora diventa una colonna da ritirare (fase 6).
- **Una chat senza riga in `tasks` è una chat.** Con una riga è una chat con uno stato, cioè una card. «Dai uno stato a questa chat» crea la riga con `topic_id` = la chat. «Togli lo stato» archivia la riga, e la chat resta.
- **Niente spostamento di colonne.** `tasks` è lo stato di lavoro (barra, CI, consegna, land) e resta dov'è. La parola «card» sopravvive solo nella UI della board, come nome di una chat vista dalla board.

### Card esistenti
- **Prima della migration si fa una copia del DB** (`VACUUM INTO`, accanto alle altre copie). La migration aggiunge solo una colonna e un indice: per annullarla basta smettere di leggerli, e la copia serve se il backfill sbaglia.
- **Il backfill di `topic_id`** si fa in una migration idempotente, in quest'ordine:
  1. `assigned_topic_id`, se la chat esiste;
  2. altrimenti il tentativo **scelto** (`task_attempts.selected_at` non nullo, il più recente). In un fan-out è la consegna; l'`idx` più alto è solo l'ultimo lanciato, spesso un perdente;
  3. altrimenti il tentativo più recente per `created_at`, con topic esistente (giri in sequenza, senza fan-out);
  4. altrimenti resta `NULL`.
- **L'indice unico e `reuse_blocker_context`.** Oggi una card bloccata può girare **nella chat della card che la bloccava** (`task-dispatcher-launch.ts:109-110,249-250`), quindi una chat può essere stata di due card.
  - Nel backfill la chat va alla card che l'ha aperta per prima (`created_at` più vecchio). L'altra resta `NULL` e la elenca fra i giri precedenti.
  - Da F3, una card che riusa il contesto della bloccante **non entra in quella chat**: nasce come **ramo** della chat della bloccante (le chat-fork che esistono già, `20260928203249-chat-forks.sql`). Eredita la conversazione, ha la sua chat, e l'indice resta 1:1.
  - Fino a F3 il dispatcher, quando riusa la chat di un'altra card, non scrive `topic_id`: scrive solo `assigned_topic_id`, come oggi.
- **Nessuna chat inventata.** Una card senza chat (le 7.107 fatte, le todo mai partite) si apre come chat di sola lettura fatta del suo thread. Una card aperta senza chat la riceve al primo lancio o alla prima parola di una persona.
- **Le chat precedenti di una card** (i 606 casi con più di una) restano dove sono. La chat della card le elenca come «giri precedenti» (`task_attempts`), apribili. Non si fondono: i messaggi hanno ordini e rami propri, e fonderli non si annulla.

### Le chat di card nascoste
- Oggi nascono archiviate (`background: true`). Dalla fase 4, **una chat con uno stato aperto (todo, in lavorazione, review) è `listed`** e si vede nella sidebar sotto la chat che l'ha aperta (`created_by_topic_id`) o sotto il progetto. La forma è quella della #3693, con il chip di stato: un oggetto solo, non una fisarmonica «card» accanto a quella dei sotto-agenti.
- Fatte e archiviate escono dalla sidebar e restano sulla board.
- I sotto-agenti (chat senza stato) restano nella loro fisarmonica.

### L'agente della card è la chat
- Dalla fase 3 il dispatcher, al lancio, usa `tasks.topic_id` se c'è (il riuso esiste già, `task-dispatcher-launch.ts:249-251`) invece di `createTopic`.
- **Il contesto del modello riparte pulito a ogni giro, dietro un confine di contesto**, senza cancellare niente. Il confine è un messaggio di sistema (`messages.role = 'system'`, tipo `context-boundary`) che la persona vede come «giro nuovo». Diverso da `/clear`, che cancella i messaggi (`topics-commands.ts:65`). Per provider:
  - **motore nativo**: la storia mandata al modello parte dall'ultimo confine. È una regola sola, nel punto in cui il motore costruisce la richiesta, con un test che la tiene;
  - **Claude Code CLI**: `resetSession`, cioè un id di sessione nuovo legato alla stessa chat;
  - **Codex**: `/clear` non fa dimenticare (`topics-commands.ts:78`), quindi il confine è un **thread nuovo** del provider (si cambia la riga di `codex_sessions` della chat), non un comando dentro il thread vecchio.

  Un provider che non sa né ripartire né aprire una sessione nuova non può lavorare card in questa forma, e il dispatcher sceglie un altro esecutore.
- Il kickoff diventa un messaggio **di sistema** visibile, non più un `user` che sembra della persona.
- I tentativi paralleli (fan-out) sono chat figlie della chat della card, con `parent_session_key` = quella della card. Il vincitore consegna, come oggi.

### I sotto-agenti
- Non cambiano: aiutanti senza stato, dentro la chat che li ha lanciati.
- Se un aiutante deve diventare lavoro con worktree, CI e land, gli si dà uno stato: diventa una card figlia, con `parent_task_id` se la madre è una card. La differenza per la persona è una sola e si vede: **ha un chip di stato o no**.

### L'ok della persona nella chat
- **Due domande diverse, due regole.**
  - **Chi apre il turno** (persona o automazione) resta `sentByAgent` (`chat.ts:895`), come oggi. Se la si sostituisse con la firma, i messaggi della persona senza segno diventerebbero automazione e un progetto in pausa li fermerebbe (`turn-gate.ts:9-12`).
  - **Chi firma il messaggio** è `resolveRequestSigner`, lo stesso firmatario dei commenti. La firma si salva sulla riga (`messages.signer`, nuova: `user:<persona>`, `guest:<persona>` o `agent:<id>`), perché un messaggio ripreso da un journal o rimandato dopo un riavvio la deve conservare.
- **Il segno della persona dal composer.** `chatApi.sendMessage` e la risposta a `ask_user_question` mandano `X-Topics-Action-Origin: interface`, come fanno già le azioni della board. Senza, il composer firmerebbe `agent:unknown` (`apiChat.ts:146-153`, `request-signer.ts:37-41`). L'e2e scrive l'ok **dal composer vero**, non con una richiesta finta.
- **L'identità nel firmatario.** `RequestSigner` di tipo `human` porta la persona (`personId`) e il suo ruolo (`owner`/`member`/`guest`), letti dalla credenziale: il cookie del dispositivo, la credenziale della shell, l'identità verificata del canale. Non più solo dalle intestazioni (`request-signer.ts:34-42`). `hasSightOk` smette di confrontare la stringa `user` (`visual-ok-gate.ts:81`) e legge il ruolo: `guest` non firma un ok (Decisione 3). I commenti già scritti con `user` restano validi come oggi: le firme vecchie non si riscrivono.
- **Da dove firma la persona** (Decisione 4, regola zero, niente nomi nel codice):
  - **app desktop**: la credenziale della shell (F2);
  - **telefono e LAN**: il cookie del dispositivo associato, come oggi;
  - **browser su localhost**: è il proprietario (`device-auth.ts:174-176`), ma firma solo con il segno della persona e senza nessuna credenziale d'agente nella richiesta. Da F2 vuole anche la credenziale della shell o un dispositivo associato, perché il segno da solo lo manda anche un `curl`;
  - **canali** (Discord, WhatsApp): la risposta firma la persona solo quando il ponte del canale dichiara un mittente (`sender`) che il server riconosce come l'identità di una persona dell'organizzazione (`person-identities.ts:75-77`), e la richiesta porta la credenziale del ponte. Un mittente ignoto o un ospite resta `agent:unidentified` o `guest`.
- **Cosa conta come ok.**
  - **Nella chat della card, su una card in review**: un sì semplice (`isSightOkYes`) firmato da una persona entra nella strada di un commento «ok» (`tasks-board.ts:1386-1392`). Il server scrive un commento della persona con `message_id` = il messaggio e `origin = 'chat'`; il cancello legge il thread come oggi.
  - **Un messaggio della persona che non è un sì** è un parere: la card torna in lavorazione. Il turno che quel messaggio apre **è** la ripresa, quindi l'agente non si sveglia una seconda volta.
  - **In un'altra chat**: conta solo la risposta a `ask_user_question` con `task_ids` (nuovo campo, validato dal server), firmata dalla persona. Scrive un commento della persona su ognuna delle card nominate, legato al messaggio (Decisione 2). Vale anche per le card che girano su un nodo, che sul principale non hanno chat. Un agente può fare la domanda, non risponderla.
- **Nella chat di una card solo un messaggio firmato da una persona muove lo stato.** Un messaggio d'agente lì dentro (`send_chat_message`, che scrive «as the user» in qualunque chat, `tool-catalog.ts:762-769`) è un turno d'automazione e resta un parere per l'agente della card: non sposta la card, non scrive commenti di persona. Se è un sì su una card in review, la rotta della chat risponde 409, come quella dei commenti.
- **Chi non firma.**
  - Un «ok» con firma d'agente su una card in review **non è un parere**: la rotta dei commenti risponde 409 con «solo una persona dà l'ok» e la card non si muove. Oggi la rigetta e risveglia l'agente (0f97cbaa: 7 card rimandate, 2 delle quali su un nodo, dove questo 409 vale lo stesso perché la rotta è sul principale).
  - Un ospite non firma (Decisione 3).
- **F2: la credenziale della persona, che un agente non legge.** Oggi il segno dell'interfaccia è un'intestazione che ogni processo locale può mandare, e il token del daemon sta in `daemon-state.json`, leggibile da ogni agente. Sulla stessa macchina l'ok di un commento è quindi fabbricabile da un `curl`, già oggi. La F2 lo chiude per commenti e chat insieme:
  - **La shell si associa come un dispositivo.** Al primo avvio la shell Tauri fa lo stesso abbinamento di un telefono (`device-auth`), con l'approvazione a sei caratteri già esistente o, sul Mac, con la conferma dentro la shell stessa. Riceve un **segreto di dispositivo suo**.
  - **Il segreto sta nel Keychain di macOS** (su Windows e Linux nel portachiavi del sistema), con una ACL che lo dà **solo all'eseguibile firmato della shell**. Un altro processo dello stesso utente, `security find-generic-password` compreso, riceve un rifiuto o una richiesta di conferma che vede la persona. Non sta in nessun file, né in `daemon-state.json`, né nell'ambiente dei figli.
  - **Firma.** La shell manda il segreto in un'intestazione sua solo sulle richieste dell'interfaccia. Il server firma `user:<persona>` solo col segreto di un dispositivo associato (shell o telefono). Il segno dell'interfaccia da solo, anche dal loopback, firma `agent:unknown`.
  - **Gli agenti** (dispatcher, `spawn_agent`, terminali) girano con la loro credenziale di sessione, che firma sempre `agent:<id>`. Non ereditano niente della shell, perché non c'è niente da ereditare.
  - **Dove il Keychain con ACL non c'è** (Linux senza portachiavi): la shell resta senza segreto. Chi lavora lì firma dal telefono o dal browser di un dispositivo associato. È una scelta che si sbaglia verso «non firma», mai verso «firma».

### La board come vista
- Dalla fase 5, `GET /api/boards/:projectId/tasks` resta com'è (le e2e della board sono il contratto) e ogni card porta `topicId`.
- Aprire una card apre **la chat**, cioè la pane della chat, con sopra la banda dello stato: stato, barra, CI, bottoni di review e land, anteprime. È ciò che oggi fanno `TaskHeadStrip` e `TaskDeliveryBand`.
- Il drawer smette di avere una sua conversazione: la sua parte di thread (commenti di servizio, consegne) entra nella chat come righe di sistema, con la stessa unione di `taskTimeline.ts`, spostata in `shared/` perché la usano chat e board.

### Nodi remoti
- **Oggi una card su un nodo non ha una chat sul principale**, e F1a non gliene dà una. Per quelle card l'ok passa:
  - dal commento sulla card (F1a, con il 409 all'ok d'agente);
  - dalla risposta a una domanda con le card allegate (F1b, 1.5).
- Da F3 la chat della card sul principale è uno **specchio**: mostra i commenti rispecchiati, come oggi, e un collegamento alla chat sul nodo.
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
- Niente nomi, host o account nel codice. Chi può firmare l'ok viene da `TOPICS_SIGHT_OK_APPROVERS` (vuoto = ogni persona dell'organizzazione, mai un ospite) e dalle tabelle `people`, `orgs` e delle identità dei canali, mai da un nome scritto.
- Le strade della firma (shell, dispositivo, localhost, canali) sono le stesse per chiunque installi Topics: nessuna è legata a una persona o a un canale in particolare.
- Le parole del «sì» restano in `visual-ok-gate.ts`, in più lingue, come oggi.

## 3. Rischi
- **Doppia ripresa.** Una parola della persona nella chat della card in review apre un turno e, come commento, risveglierebbe l'agente. La regola è che il commento-specchio di un messaggio è `quiet` rispetto al dispatcher. Mutazione in `acceptance.md`.
- **Atterrare per sbaglio.** Un «ok» detto a una domanda diversa, nella chat della card, atterrerebbe. Vale solo su una card in **review** e dopo `review_at`, come per i commenti. In ogni altro stato è testo.
- **Card con 55 chat.** La lista dei giri precedenti si carica a richiesta, non all'apertura.
- **Le sessioni cambiano chat a metà della transizione.** Fino alla fase 3 `topic_id` e `assigned_topic_id` possono essere diversi: la UI legge prima il giro di adesso, poi la chat della card (`assignedTopicId || topicId`).
