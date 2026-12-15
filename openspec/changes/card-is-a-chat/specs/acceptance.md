# Barra eseguibile

I file segnati (nuovo) nascono con la loro fase. Ogni comando esce non-zero se la regola non regge.

| Fase | Comando |
|---|---|
| F1a copia e schema | `bun test ./server/db/task-topic-id-backfill.test.ts` (nuovo) `./server/db/migration-registry-integrity.test.ts ./tests/unit/migration-manifest-drift.test.ts` |
| F1a dispatcher | `bun test ./server/services/task-dispatcher-topic-id.test.ts` (nuovo) e `./server/routes/tasks-board.signer.test.ts ./server/services/tasks.parked-requeue.test.ts ./server/services/task-dispatcher-fanout.test.ts` |
| F1a ok d'agente | `bun test ./server/routes/tasks-board.agent-ok-refused.test.ts` (nuovo) |
| F1a drawer | `bun test ./client/src/components/Board/taskSessionSource.test.ts` (nuovo). Del drawer cambia solo la fonte della sessione, non la forma: l'e2e con video arriva con la UI nuova della F1b |
| F2 firma | `bun test ./server/lib/request-signer.person-credential.test.ts` (nuovo) `./server/routes/tasks-board.signer.test.ts` |
| F2 shell | `cd desktop-tauri/src-tauri && cargo test person_credential` (nuovo) |
| F2 canali e localhost | `bun test ./server/lib/request-signer.channel-owner.test.ts ./server/lib/request-signer.localhost-owner.test.ts` (nuovi) |
| F1b ok in chat | `bun test ./server/routes/chat-sight-ok.test.ts ./server/routes/chat-agent-in-card-chat.test.ts` (nuovi) |
| F1b domanda con card | `bun test ./server/mcp/ask-user-question-task-ids.test.ts` (nuovo) |
| F1b UI | `pw-remote -- npx playwright test tests/e2e/board-card-chat-ok.spec.ts` (nuovo, con `.webm`; l'ok si scrive dal composer vero) |
| F3 stessa chat | `bun test ./server/services/task-dispatcher-same-chat.test.ts ./server/providers/native/context-boundary.test.ts` (nuovi) `./server/services/task-dispatcher-fanout.test.ts ./server/services/task-dispatcher-remote-node.test.ts` |
| F4 stato su una chat | `bun test ./server/routes/topic-work-state.test.ts ./server/mcp/board-tools.chat-id.test.ts` (nuovi) e `pw-remote -- npx playwright test tests/e2e/sidebar-chat-state.spec.ts tests/e2e/sidebar-project-island.spec.ts` (il primo nuovo, con `.webm`) |
| F5 la card apre la chat | `pw-remote -- npx playwright test tests/e2e/board-card-opens-chat.spec.ts` (nuovo, con `.webm`) e le e2e `tests/e2e/board-*.spec.ts` che toccano il drawer |
| F6 pulizia | `bun run check:deadcode` |
| Tutte | `bun run typecheck && bun run lint && bun run check:deadcode && bun run test:touched` |

## Mutazioni (devono diventare rosse)

### F1a
- Fare la migration senza la copia del DB.
- Svuotare `topic_id` in una rimessa in coda o in un parcheggio.
- Leggere la sessione del drawer da `assigned_topic_id`.
- Nel backfill di un fan-out, prendere l'`idx` più alto invece del tentativo con `selected_at`.
- Dare la stessa chat a due card.
- Scrivere `topic_id` quando si riusa la chat della card bloccante, anche quando nessuno la possiede ancora.
- Non scriverlo al lancio con una chat nuova.
- Far tornare in lavorazione una card su un «ok» d'agente invece di rispondere 409.
- Salvare quel commento.
- Esentare dal 409 una card che gira su un nodo.

### F2
- Firmare la persona col solo segno dell'interfaccia, anche dal loopback.
- Scrivere la credenziale della shell in `daemon-state.json`, in un file o nell'ambiente di un agente.
- Leggere il segreto dal Keychain senza ACL sull'eseguibile della shell.
- Firmare la persona da un canale con `sender` ignoto o con la sola credenziale del ponte.
- Firmare il proprietario su localhost con una credenziale d'agente nella richiesta.
- Lasciare che un ospite firmi un ok.
- Confrontare la stringa `user` invece del ruolo.

### F1b
- Il composer non firma come persona (togliere il segno da `chatApi.sendMessage`).
- La risposta ad `ask_user_question` non firma.
- Sostituire `sentByAgent` con la firma, per cui un messaggio della persona in un progetto in pausa viene fermato.
- Contare un sì scritto da un agente (`send_chat_message`) o da un ospite.
- Far muovere lo stato della card a un messaggio d'agente che non è un sì.
- Contare un sì fuori dalla review o prima di `review_at`.
- Lasciare che il commento-specchio risvegli l'agente (due turni).
- Accettare `task_ids` di un'altra board.
- Non scrivere il commento su una card che gira su un nodo.

### F3
- Creare una chat nuova a una rimessa in coda.
- Mandare al modello nativo messaggi da prima del confine.
- Cancellare messaggi al confine.
- Per Codex, mandare `/clear` nel thread vecchio invece di aprirne uno nuovo.
- Scrivere il kickoff come `user`.

### F4
- Dare uno stato a una chat di un'altra sessione via `chat_id`.
- Mostrare nella sidebar una chat con stato `done`.

### F5
- Aprire il drawer invece della chat per una card che ha `topic_id`.
