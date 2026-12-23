## 1. Peso vivo
- [x] 1.1 Registro del peso vivo per card: memoria, CPU, disco, picchi, costo (`server/lib/card-live-weight.ts`)
- [x] 1.2 Campionatore sul battito del dispatcher (`server/services/card-live-sampler.ts`, `server/boot/governor.ts`)
- [x] 1.3 Banco del costo sulla tabella vera (`scripts/card-live-weight-bench.ts`)

## 2. Ammissione
- [x] 2.1 Riserva = max(picco − ora, burst) per le card lette 3+ volte e non scadute (`dispatch-card-price.ts`)
- [x] 2.2 Il metro per board vota anche il picco vivo (`dispatch-card-weight.ts`)
- [x] 2.3 Test con mutazione: prezzo fisso → rosso

## 3. Board
- [x] 4.1 `GET /api/usage/live-weights`
- [x] 4.2 Chip sulla riga della card e somma nei dettagli del carico
- [x] 4.3 Spec e2e (`tests/e2e/board-card-live-weight.spec.ts`)
