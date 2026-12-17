# Tasks: peso-vivo-per-card

Barra della change:
- `bunx --bun @fission-ai/openspec validate peso-vivo-per-card --strict` exit 0;
- `bun run typecheck:server` e `bun run typecheck:client` exit 0;
- i test elencati sotto verdi;
- ciò che è verde oggi resta verde.

## 1. Peso vivo per card

- [x] 1.1 Lettore dell'I/O disco per pid senza fork (`server/lib/proc-disk-io.ts`).
- [x] 1.2 Misuratore puro: attribuzione per cwd e per padre, memoria, picco, CPU, disco, costo proprio (`server/lib/card-live-weight.ts`, `card-live-weight.test.ts`).
- [x] 1.3 Istanza dell'host sulla tabella della sonda della flotta, campionata a ogni giro del dispatcher (`card-live-weight-host.ts`, `server/boot/governor.ts`).
- [x] 1.4 Costo misurato qui (`bench/card-live-weight-cost.ts`, `bench/results/card-live-weight-cost.json`).

## 2. Ammissione

- [x] 2.1 Riserva = picco atteso − memoria ora, per card con lettura viva (`dispatch-card-price.ts` `liveReserveGB`).
- [x] 2.2 Il voto di una card sulla sua board è il suo picco vivo (`dispatch-card-weight.ts` `observe`, `observeCardLiveWeights`).
- [x] 2.3 Test con mutazione (`dispatch-live-admission.test.ts`, `task-dispatcher-admission.test.ts`).

## 3. Coda dei check pesanti

- [x] 3.1 Registro dei pesi per comando, classificazione leggero/pesante sul tetto misurato, corsia che manda fuori o aspetta (`server/services/heavy-check-lane.ts`, `heavy-check-lane.test.ts`, con `ps` prima e durante).
- [x] 3.2 Il giro di consegna passa dalla corsia (`server/routes/tasks-checks-delivery.ts`).
- [ ] 3.3 Primo runner vero fuori dal Mac (decisione 2 della proposta): rotta sul nodo che esegue un comando su un commit del bundle e riporta riga e picco; registrazione con `registerRemoteCheckRunner`. Verifica: un check pesante di una card arriva al nodo e su Mac `ps` non mostra il comando.

## 4. Misure sul Mac (dopo il land)

- [ ] 4.1 Costo vivo del misuratore dal tooltip della board, o da `GET /api/system/dispatch-capacity` → `liveWeights.cost.percentOfOneCore`, con almeno 3 card in volo per 30 minuti. Verifica: sotto 1.
- [ ] 4.2 Prima e dopo: card in parallelo ammesse e RSS medio a riposo per card (`liveWeights.cards[].memGB` delle card senza check), su una sera di board al lavoro, confrontati con le righe `[memsig]` prima del land.

## 5. I 50 MB a riposo

- [x] 5.1 Misura del turn host a riposo e delle alternative (`bench/turn-host-rest-rss.ts`, `bench/results/turn-host-rest-rss.json`, design §D5).
- [ ] 5.2 Dopo il sì alla decisione 1: host condiviso multiplex nel broker; test di ripresa di due turni dopo un crash dell'host; misura del riposo per card con il misuratore.

## 6. Board

- [x] 6.1 `liveWeights` nella lettura della capacità (`shared/board-contract.ts`, `server/routes/tasks.ts`).
- [x] 6.2 Chip sulla riga e somma nell'intestazione di «In corso» (`client/src/components/Board/LiveWeight.tsx`, `LiveWeight.test.tsx`, `Card.tsx`); screenshot in `evidence/`.
