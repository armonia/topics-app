# Barra — ti-aspetta-un-solo-conto

Ciò che è verde resta verde: i test dei file toccati e chi li importa. Ogni traccia ha il suo comando; i file di test nuovi nascono con la traccia, quindi prima il comando è rosso.

## T1 · Meno card, meno righe
- `bun test server/routes/tasks.automation-gate.test.ts server/services/topics-check-cures.test.ts`
- Replay a secco sui dati (copia del DB): una card nata da un messaggio di persona non viene mai rifiutata. `scripts/replay-automation-gate.ts <copia.db> --days 8`, exit 1 se una lo sarebbe.
- Un commento di sistema ripetuto sulla stessa card si sostituisce e non si aggiunge: dopo due giorni, per ogni card, il conto dei commenti di «tetto», «card incompleta» e «sessioni esterne vive» è al massimo uno ciascuno.

## T2 · Una definizione
- `bun test shared/waits-on-person.test.ts shared/ask-class.test.ts server/mcp/human-ask-class.test.ts server/attention/card-sync.test.ts server/services/machine-agents.test.ts server/services/plan.test.ts`
- `! git grep -nE 'needsYou|needOf|PlanNeed' -- server/services/plan.ts shared/plan.ts` e `! git grep -n parent_review -- shared client/src`.
- Mutazione: senza la regola «un giudizio oltre il doppio dell'intervallo conta come una persona», un test diventa rosso.

## T3 · Un elenco e un numero
- `bun test server/routes/needs-you.test.ts server/attention/dock-badge.test.ts server/attention/aging.test.ts client/src/lib/dockCount.test.ts client/src/lib/bellGroups.test.ts client/src/components/Board/deferredCards.test.ts`
- `bun run check:untraced-tests`
- `GET /api/needs-you` risponde un array, senza righe con motivo «automazione».
- e2e con video: un elemento della campanella si apre dalla campanella, e la riga «più avanti» raccoglie i promemoria futuri e le card bloccate; foto prima e dopo.

## T4 · Una cosa, una riga
- `bun test server/attention/waiting-items.test.ts server/attention/waiting-items-lifecycle.test.ts`
- Nell'elenco nessun `taskId` compare due volte e al più una riga riguarda un accesso.
- Una voce senza `ttl` di 60 giorni è ancora aperta; la chiusura della card chiude la voce.

## T5 · Un revisore
- `bun test server/services/scheduled-review.test.ts server/routes/tasks.scheduled-review.test.ts server/services/scheduled-review-replay.test.ts`
- Replay a secco su 14 giorni: exit 1 se gli esiti «persona» superano il 15%, o se una card con una risposta di persona dopo la consegna verrebbe chiusa o unita.
- Su ogni board accesa, dopo 7 giorni nessuna card in review senza domanda è ferma da più di quattro ore.
