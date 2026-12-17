# Tracce

## T1 Prezzo misurato
- [x] 1.1 `liveCandidateGB` e riserva sul picco proprio in `server/services/dispatch-card-price.ts`.
- [x] 1.2 Registro dei picchi per card in `server/lib/card-memory-peaks.ts`, cablato in `server/boot/dispatcher.ts`.
- **Barra**: test `peso misurato dal vivo` in `dispatch-card-price.test.ts`.

## T2 Peso visibile
- [x] 2.1 `cardWeights` nel payload di capacità; chip `card-live-weight` su `Card.tsx`.

## T3 Fasi successive (card a parte)
- [x] 3.1 Albero di processi per card anche senza check (bun per card); CPU, disco, rete: `card-resources-heavy-check-queue`.
- [x] 3.2 Coda separata fuori dal Mac per i check pesanti: `card-resources-heavy-check-queue`.
