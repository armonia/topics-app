# Barra eseguibile

| Traccia | Comando |
|---|---|
| T1 sessione senza progetto | `bun test ./server/routes/tasks-projectless-session.test.ts` (nuovo) |
| T1 nulla di rotto | `bun test ./server/routes/tasks.test.ts ./server/routes/orchestrator-tasks.test.ts` |
| T2 «Sposta su…» | `cd client && bun test ./src/lib/board.move-targets.test.ts` (nuovo) |
| Tutte | `bun run typecheck && bun run lint && bun run check:deadcode && bun run test:touched` |

## Mutazioni (devono diventare rosse)
- T1: togliere il ramo «chat senza cartella» da `resolveSession` (2 test su 3 rossi, misurato); restituirlo anche per una chiave sconosciuta.
- T2: togliere la voce «Senza progetto» da `projectMoveTargets`; restituire una lista per un indice `null`; passare al menu `projects` invece dei target.
