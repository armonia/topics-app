## Why

Il bilanciatore misura il peso di una card solo mentre girano i suoi check (card 709a23c4). Una card a riposo però tiene processi suoi: sul runtime nativo il turno vive in un `bun` (`turn-host.ts`) con il worktree come cwd, figlio del broker e non del server, e fuori dai check nessuno lo vede. CPU, disco e rete non sono misurati per card. I check pesanti (unit, e2e, build) restano sul Mac anche quando la board legge già il loro verdetto dalla CI, e la board non mostra quanto pesa la coda dei test.

## What Changes

- Un campionatore unico (`server/services/card-resources.ts`), ogni 10 s sulla tabella `ps` condivisa da 2 s: ogni processo con cwd dentro il worktree di una card, più i suoi discendenti, è di quella card. Memoria, CPU e disco per card; la rete è della macchina e lo si dice. Il costo di ogni campione è misurato e viaggia nel payload.
- Letture per processo senza spawn (`server/lib/proc-resources.ts`): `/proc` su Linux, `proc_pid_rusage` e `proc_pidinfo` su macOS.
- Coda dei check pesanti (`server/services/heavy-check-route.ts`): un check resta locale solo se il suo picco mediano misurato (almeno 3 giri completati) è sotto 1 GB (`TOPICS_HEAVY_CHECK_LOCAL_MAX_GB`). Unit, e2e e build non ancora misurati si presumono pesanti. Un check pesante va alla riga CI del suo tipo solo se la board la dichiara già; altrimenti resta locale dietro il pavimento di memoria.
- `GET /api/system/dispatch-capacity` porta `cardResources` e `heavyCheckQueue`; il chip della card legge anche l'albero del worktree, la barra della board mostra il chip della coda dei test.

## Capabilities

### Modified Capabilities
- `machines`: peso per card anche senza check, CPU/disco/rete, coda dei check pesanti visibile.

## Impact

`server/lib/proc-resources.ts`, `server/lib/process-tree.ts`, `server/services/card-resources.ts`, `server/services/heavy-check-route.ts`, `server/services/review-checks.ts`, `server/routes/tasks-checks-delivery.ts`, `server/services/dispatch-capacity.ts`, `server/boot/governor.ts`, `shared/card-live-weight.ts`, `client/src/components/Board/{CardWeightChip,TestQueueChip,KanbanBoardPane}.tsx`, `bench/card-rest-weight.ts`.
