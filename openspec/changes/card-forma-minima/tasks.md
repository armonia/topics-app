# Tracce

Lo stato lo dice git e il test, non la casella.

## T1 La barra arriva a chi lavora
- [x] 1.1 `taskFramingBlock` in `server/services/task-dispatcher-kickoff.ts`: la barra dentro la cornice dei dati, condivisa da kickoff e fan-out.
- [x] 1.2 `callGetTask` e `callGetGlobalTask` in `server/mcp/board-tools.ts`: la barra sotto la testata.
- [x] 1.3 `nodeRunDescription` in `server/services/node-run-brief.ts`: a un nodo arriva solo la descrizione, la barra viaggia lì dentro.
- [x] 1.4 `ACCEPTANCE_BAR_RULE` in `shared/board-base.ts`: cosa farne, fuori dalla cornice (kickoff, fan-out, ripresa) e nel brief del nodo, solo sulle card che hanno una barra.
- [x] 1.5 La stessa regola in `docs/board-protocol.md`.
- **Barra**: le tre righe T1 di `specs/acceptance.md`.

## T2 La barra si vede
- [x] 2.1 `client/src/components/Board/TaskMetadata.tsx`: la barra per prima, senza piega; scrittura dalla PATCH che c'è già.
- [x] 2.2 `client/src/components/Shared/InlineTextArea.tsx`: un campo solo per barra e descrizione. Esc annulla e non chiude la card, un campo aperto e non toccato non scrive niente.
- [x] 2.3 `client/src/components/Board/TaskHeadStrip.tsx`: in review la barra accanto ai bottoni.
- [x] 2.4 Skill `ui-design`, prima e dopo affiancati; si chiude con la conferma di chi usa l'app.
- **Barra**: la riga T2 di `specs/acceptance.md`.

## T3 Via le tabelle morte
- [x] 3.1 Migration `DROP TABLE IF EXISTS` per `task_dependencies`, `scheduled_cards`, `scheduled_card_instances`.
- [x] 3.2 Rigenerare `server/db/migrations-embedded.ts` con `bun run scripts/gen-migrations-manifest.ts`: contiene le CREATE in base64, un grep non le vede.
- [x] 3.3 `server/schedule/migration.test.ts` resta verde: applica a mano le migration di travaso, precedenti alla DROP.
- **Barra**: le righe T3 di `specs/acceptance.md`.

## Ordine
T1 e T3 sono indipendenti, T2 dopo T1. Nessuna traccia tocca la creazione delle card.
