# Una card è una chat con uno stato

## Decisioni prese
Nessuna scelta resta aperta.
1. **Ogni giro di una card continua nella stessa chat** (deciso: sì). Oggi ogni rimessa in coda apre una chat nuova: in media 2,06 chat per card, fino a 55, e 606 card ne hanno più di una. Così la conversazione col lavoro si spezza. Nella stessa chat il contesto del modello riparte pulito a ogni giro, dietro un confine di contesto (design, F3), e la persona legge tutto in un posto.
2. **Regola: un «ok» detto in una chat che non è quella della card conta solo come risposta a una domanda con le card allegate.** In una chat di coordinamento un «ok» libero non dice su quali card, e indovinarlo vuol dire atterrare codice che nessuno ha guardato.
3. **L'ok lo firma solo chi è dell'organizzazione, mai un ospite** (deciso: sì). Se `TOPICS_SIGHT_OK_APPROVERS` è impostata, la firma solo chi è in quella lista. Oggi un commento di un ospite conta come ok (`isPersonSpeech` accetta `guest`). Le parole di un ospite restano un parere per l'agente.
4. **Da dove arriva la firma della persona** (deciso da Jarvis, scelta tecnica, regola zero):
   - (a) dal browser su localhost come proprietario (`server/lib/device-auth.ts:174-176`), purché con il segno della persona e mai da una richiesta con una credenziale d'agente;
   - (b) dalle risposte sui canali (Discord, WhatsApp), quando il mittente è l'identità del proprietario verificata dal canale e non il generico `agent:unidentified` (`server/lib/request-signer.ts:38-39`).

## Perché
Attilio, 15/12 sera: «una card diventa una chat con uno stato». Oggi gli oggetti sono tre, e la persona deve sapere quale sta guardando:
- **Chat** (`topics`): ci si parla.
- **Sotto-agente** (`spawn_agent`): una chat figlia, annidata sotto la madre, che dura poco.
- **Card** (`tasks`): ha uno stato (backlog → todo → in_progress → review → done), un agente con la sua chat **nascosta** (le 1.729 chat ancora collegate sono tutte `archived = 1`), un worktree, la CI, il land su main e il cancello dell'ok a vista.

Cosa si è rotto stasera (15/12):
- **L'ok sta sulla card, la conversazione nella chat.** Un «ok» scritto in chat non conta: `hasSightOk` legge solo `task_comments` (`server/services/visual-ok-gate.ts:80-84`). Nella card 0f97cbaa Attilio smistava le review in chat col coordinatore. Ne è uscito di peggio: l'«ok» scritto dal pannello browser aveva una firma d'agente, è stato letto come correzione e ha rimandato **7 card** agli agenti.
- **La chat della card si perde.** Il drawer legge la sessione da `assigned_topic_id` (`client/src/components/Board/TaskDetail.tsx:1104`), che si svuota a ogni rimessa in coda dalla consegna (`server/services/tasks/delivery.ts:92,180,236`) e a ogni parcheggio in backlog (`status.ts:261`). Il risultato: delle 8.778 card fatte, 7.107 non hanno più una chat collegata. Le chiusure recenti la tengono più spesso: 413 delle 1.374 card fatte dal 1/12 ce l'hanno ancora (misura del 16/12; il revisore, contando in un altro modo, ne ha trovate 422 su 1.388). Ma non c'è una regola che la tenga.
- **Le card che girano su un nodo non hanno nessuna chat locale.** Per 2 delle 7 card dell'incidente non c'era una chat in cui dire l'ok.
- **Il ridisegno della sidebar (#3026) ha tolto le card da sotto le chat.** La #3693, aperta, le rimette con un oggetto in più accanto ai sotto-agenti, e la persona confonde le due cose.

## Cosa cambia
- **La chat è l'unico oggetto. Lo stato di lavoro è opzionale**: nessuno, oppure todo → in lavorazione → review → main (`done`). La riga `tasks` resta, ma diventa **lo stato di una chat**, con `tasks.topic_id`: una chat, stabile, mai svuotata.
- **L'agente della card è la chat stessa.** I giri successivi parlano nella stessa chat (Decisione 1). I tentativi in parallelo e i sotto-agenti sono **aiutanti** dentro la chat: chat senza stato, figlie.
- **Una chat con uno stato si sposta come le altre** (CHAT-MOVE-01, card 43ff321b): sotto un'altra chat, in un altro progetto o di nuovo da sola. Lo spostamento cambia solo dove la chat sta, mai `tasks.topic_id` né lo stato della card.
- **La board è una vista delle chat che hanno uno stato.** Aprire una card apre la sua chat, con in alto la banda dello stato (CI, barra, bottoni di review e land).
- **Un «ok» con firma d'agente su una card in review viene rifiutato** con un 403 chiaro, e la card resta dov'è. Da solo avrebbe evitato l'incidente del 15/12 (F1a).
- **L'ok detto dalla persona nella chat conta.** È firmato dalla richiesta, mai dal testo: lo stesso firmatario dei commenti (`resolveRequestSigner`), con il segno della persona che oggi il composer non manda. **Da F2** un agente non lo può fabbricare: la firma vuole una credenziale di persona che nessun agente legge. Per questo l'ok in chat (F1b) arriva solo dopo la F2.
- **Nella chat di una card solo un messaggio firmato da una persona muove lo stato.** Le parole di un agente lì dentro (`send_chat_message` scrive «as the user» in qualunque chat) restano pareri e non muovono la card. Un «ok» d'agente riceve 403.
- **Il lavoro è diviso in sette passi piccoli, ognuno con la sua barra.** Il primo (F1a) rende da solo: la chat della card diventa la tab primaria e stabile, e l'ok d'agente non rimanda più indietro nessuna card. Risolve **in parte** 0f97cbaa (`tasks.md`).

## Fuori
- **Rinominare `tasks` o spostarne le colonne in `topics`.** Sono 123 colonne di stato di consegna. Spostarle non dà niente a chi usa l'app e non si annulla.
- **Copiare i 149.056 commenti in `messages`.** La chat di una card unisce i due elenchi al momento di leggerli, come fa già `taskTimeline.ts`.
- **Creare chat per le card storiche che non ne hanno.** Sono 7.107 fatte senza chat: si leggono come chat di sola lettura fatta dei loro commenti.
- **Cambiare i cancelli di land, CI e revisore.** Cambia solo **da dove** può arrivare l'ok della persona.

## Barra
`specs/acceptance.md`: un comando per fase, ognuno con la sua mutazione. Ciò che è verde resta verde: typecheck, lint, deadcode, `test:touched`, e le e2e della board che le fasi toccano.

## Stato dell'arte (16/12/2026)
| Prodotto | Oggetto principale | Conversazione | Stato e approvazione | Sotto-agenti |
|---|---|---|---|---|
| [Devin](https://docs.devin.ai/work-with-devin/advanced-capabilities.md) | sessione | è la sessione (messaggi, [ripresa se sospesa](https://docs.devin.ai/api-reference/v3/sessions/post-organizations-sessions-messages.md)) | `status` della sessione (working, blocked, finished…); l'approvazione è la review della PR | «managed Devins»: sessioni figlie, il coordinatore viene svegliato quando finiscono |
| [OpenAI Codex cloud](https://learn.chatgpt.com/docs/cloud.md) | task = una chat con un workspace | la stessa chat («request follow-up changes in the same chat») | diff nel task, commit o PR quando la persona decide | nessun oggetto a parte |
| [GitHub Copilot cloud agent](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/about-cloud-agent) | issue → sessione → PR | session log, guidabile a metà | sulla PR; [l'agente non può approvare né unire, e chi l'ha chiesta non può approvarla](https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations) | agenti custom, sessioni parallele |
| [Linear](https://linear.app/developers/agent-interaction) | issue (resta della persona, l'agente è «delegate») | Agent Session sull'issue, fatta di attività (thought, action, elicitation, response) | 6 stati della sessione (pending, active, awaitingInput, error, complete, stale) separati dallo stato dell'issue | sessioni di altri agenti sulla stessa issue |
| [Cursor cloud agents](https://cursor.com/docs/cloud-agent.md) | agente = thread | il thread, guidabile da Slack, Linear e GitHub | PR pronta; ogni messaggio porta le approvazioni e il credito di **chi lo manda** | agenti in parallelo |
| [Jules](https://jules.google/docs/review-plan/) | task | chat del task | piano approvato nella chat (o in automatico a tempo), poi PR | nessuno |

**Cosa ne prendo.** Codex e Copilot «in the cloud» sono già arrivati a «il compito è la conversazione». Linear tiene separato lo stato dell'issue da quello della sessione, che è ciò che qui fa `tasks` accanto alla chat. GitHub e Cursor legano l'approvazione all'**identità di chi scrive**, mai al testo: è la regola dell'ok in chat. Devin fa dei sotto-agenti sessioni figlie senza stato proprio, come gli aiutanti qui.
