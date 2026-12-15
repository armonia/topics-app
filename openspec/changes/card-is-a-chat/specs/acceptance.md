# Barra eseguibile

I file segnati (nuovo) nascono con la loro fase. Ogni comando esce non-zero se la regola non regge.

| Fase | Comando |
|---|---|
| F1 schema | `bun test ./server/db/task-topic-id-backfill.test.ts` (nuovo) `./server/db/migration-registry-integrity.test.ts ./tests/unit/migration-manifest-drift.test.ts` |
| F1 dispatcher | `bun test ./server/services/task-dispatcher-topic-id.test.ts` (nuovo) |
| F1 ok in chat | `bun test ./server/routes/chat-sight-ok.test.ts` (nuovo) `./server/routes/tasks-board.agent-ok-refused.test.ts` (nuovo) |
| F1 domanda con card | `bun test ./server/mcp/ask-user-question-task-ids.test.ts` (nuovo) |
| F1 UI | `pw-remote -- npx playwright test tests/e2e/board-card-chat-tab.spec.ts` (nuovo, con `.webm`) |
| F2 firma | `bun test ./server/lib/request-signer.person-credential.test.ts` (nuovo) `./server/routes/tasks-board.signer.test.ts` |
| F3 stessa chat | `bun test ./server/services/task-dispatcher-same-chat.test.ts` (nuovo) `./server/services/task-dispatcher-fanout.test.ts ./server/services/task-dispatcher-remote-node.test.ts` |
| F4 stato su una chat | `bun test ./server/routes/topic-work-state.test.ts` (nuovo) `./server/mcp/board-tools.chat-id.test.ts` (nuovo) e `pw-remote -- npx playwright test tests/e2e/sidebar-chat-state.spec.ts tests/e2e/sidebar-project-island.spec.ts` (il primo nuovo, con `.webm`) |
| F5 la card apre la chat | `pw-remote -- npx playwright test tests/e2e/board-card-opens-chat.spec.ts` (nuovo, con `.webm`) e le e2e `tests/e2e/board-*.spec.ts` che toccano il drawer |
| F6 pulizia | `bun run check:deadcode` |
| Tutte | `bun run typecheck && bun run lint && bun run check:deadcode && bun run test:touched` |

## Mutazioni (devono diventare rosse)
- **F1**:
  - svuotare `topic_id` in una rimessa in coda;
  - leggere la sessione del drawer da `assigned_topic_id`;
  - contare un sì scritto con firma d'agente o da un ospite;
  - contare un sì fuori dalla review o prima di `review_at`;
  - lasciare che il commento-specchio risvegli l'agente (due turni);
  - accettare `task_ids` di un'altra board;
  - far tornare in lavorazione una card su un «ok» d'agente invece di rispondere 409.
- **F2**:
  - accettare il segno dell'interfaccia senza credenziale di persona;
  - passare la credenziale della shell nell'ambiente di un agente.
- **F3**:
  - creare una chat nuova a una rimessa in coda;
  - non chiudere la sessione del provider prima del giro;
  - scrivere il kickoff come `user`.
- **F4**:
  - dare uno stato a una chat di un'altra sessione via `chat_id`;
  - mostrare nella sidebar una chat con stato `done`.
- **F5**: aprire il drawer invece della chat per una card che ha `topic_id`.
