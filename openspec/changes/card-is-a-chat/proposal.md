# Una card è una chat con uno stato

## Da decidere
1. **Ogni giro di una card continua nella stessa chat.** Consigliata: **sì**. Oggi ogni rimessa in coda apre una chat nuova (in media 2,06 chat per card, fino a 55, 606 card con più di una), e la conversazione col lavoro si spezza. Con la stessa chat il contesto del modello riparte pulito a ogni giro (un segno «giro nuovo» nella chat), ma la persona legge tutto in un posto. L'alternativa (una chat per giro, raccolte sotto la card) tiene la forma di oggi e lascia il problema.
2. **Un «ok» detto in una chat che non è quella della card conta solo come risposta a una domanda con le card allegate.** Consigliata: **sì, solo la domanda**. In una chat di coordinamento un «ok» libero non dice su quali card, e indovinarlo vuol dire atterrare codice che nessuno ha guardato. L'alternativa (capire dal testo quali card intendeva) è più comoda e sbaglia in silenzio.
3. **Nelle chat condivise l'ok lo firma solo chi è dell'organizzazione, non un ospite.** Consigliata: **solo l'organizzazione** (o la lista `TOPICS_SIGHT_OK_APPROVERS`, se impostata). Oggi un commento di un ospite su una card conta già come ok (`isPersonSpeech` accetta `guest`). Sulla card un ospite ci arriva poco, in una chat condivisa capita spesso. Le parole di un ospite restano un parere per l'agente, mai un ok.

## Perché
Attilio, 15/12 sera: «una card diventa una chat con uno stato». Oggi gli oggetti sono tre, e la persona deve sapere quale sta guardando:
- **Chat** (`topics`): ci si parla.
- **Sotto-agente** (`spawn_agent`): una chat figlia, annidata sotto la madre, che dura poco.
- **Card** (`tasks`): ha uno stato (backlog → todo → in_progress → review → done), un agente con la sua chat **nascosta** (le 1.729 chat ancora collegate sono tutte `archived = 1`), un worktree, la CI, il land su main e il cancello dell'ok a vista.

Cosa si è rotto stasera (15/12):
- **L'ok sta sulla card, la conversazione nella chat.** Un «ok» scritto in chat non conta: `hasSightOk` legge solo `task_comments` (`server/services/visual-ok-gate.ts:80-84`). Nella card 0f97cbaa Attilio smistava le review in chat col coordinatore. Ne è uscito di peggio: l'«ok» scritto dal pannello browser aveva una firma d'agente, è stato letto come correzione e ha rimandato **7 card** agli agenti.
- **La chat della card si perde.** Il drawer legge la sessione da `assigned_topic_id` (`client/src/components/Board/TaskDetail.tsx:1104`), che si svuota a ogni rimessa in coda e a ogni chiusura (`server/services/tasks/delivery.ts:92`, `status.ts:261`). Il risultato: delle 8.778 card fatte, 7.107 non hanno più una chat collegata.
- **Il ridisegno della sidebar (#3026) ha tolto le card da sotto le chat.** La #3693, aperta, le rimette con un oggetto in più accanto ai sotto-agenti, e la persona confonde le due cose.

## Cosa cambia
- **La chat è l'unico oggetto. Lo stato di lavoro è opzionale**: nessuno, oppure todo → in lavorazione → review → main (`done`). La riga `tasks` resta, ma diventa **lo stato di una chat**, con `tasks.topic_id`: una chat, stabile, mai svuotata.
- **L'agente della card è la chat stessa.** I giri successivi parlano nella stessa chat (Da decidere 1). I tentativi in parallelo e i sotto-agenti sono **aiutanti** dentro la chat: chat senza stato, figlie.
- **La board è una vista delle chat che hanno uno stato.** Aprire una card apre la sua chat, con in alto la banda dello stato (CI, barra, bottoni di review e land).
- **L'ok detto dalla persona nella chat conta**, firmato dalla richiesta e mai dal testo: lo stesso firmatario dei commenti (`resolveRequestSigner`), poi rinforzato per entrambi (fase 2). Un agente non lo può fabbricare. Una firma d'agente che dice «ok» su una card in review viene **rifiutata** con un errore chiaro, e la card resta dov'è.
- **Il lavoro è diviso in sei fasi piccole, ognuna con la sua barra.** La prima rende già da sola: la chat della card diventa la tab primaria e stabile, e l'ok in chat conta (`tasks.md`).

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
