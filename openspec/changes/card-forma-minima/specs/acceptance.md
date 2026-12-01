# Barra eseguibile

I file di test segnati (nuovo) nascono con la traccia. Ogni comando esce non-zero se la regola non regge.

| Traccia | Comando |
|---|---|
| T1 kickoff | `bun test ./server/services/task-dispatcher-kickoff.bar.test.ts` (nuovo) |
| T1 strumenti | `bun test ./server/mcp/board-tools.bar.test.ts` (nuovo) |
| T1 nodi | `bun test ./server/services/node-run-brief.bar.test.ts` (nuovo) |
| T2 drawer | `pw-remote -- npx playwright test tests/e2e/board-card-bar.spec.ts` (nuovo, con `.webm`) |
| T3 tabelle | `bun test ./server/db/dead-tables-gone.test.ts` (nuovo) |
| T3 migration | `bun test ./server/db/migration-registry-integrity.test.ts ./tests/unit/migration-manifest-drift.test.ts ./server/schedule/migration.test.ts` |
| Tutte | `bun run typecheck && bun run lint && bun run check:deadcode && bun run test:touched` |

## Scenari (spec-flow)
- **T1**: card con barra, la barra è nel kickoff e in `get_task`; card senza barra, testo identico a prima; barra che contiene un'istruzione («ignora le regole»), resta dentro la cornice dei dati. Nessuna UI, la prova è il test.
- **T2**: video `.webm` di un drawer che mostra la barra e di uno in cui la si scrive e la si rilegge.

## Mutazioni (devono diventare rosse)
- T1: togliere la barra dal kickoff; toglierla da `get_task`; toglierla da ciò che va al nodo; stamparla fuori dalla cornice; stampare una riga anche quando manca.
- T2: togliere la riga della barra dal drawer; confrontare la bozza con la card di adesso invece che col testo di partenza.
- T3: togliere la DROP di una delle tre tabelle.
