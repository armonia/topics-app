# Tracce

## T1 Prezzo misurato
- [x] 1.1 `liveCandidateGB` e riserva sul picco proprio in `server/services/dispatch-card-price.ts`.
- [x] 1.2 Registro dei picchi per card in `server/lib/card-memory-peaks.ts`, cablato in `server/boot/dispatcher.ts`.
- **Barra**: test `peso misurato dal vivo` in `dispatch-card-price.test.ts`.

## T2 Peso visibile
- [x] 2.1 `cardWeights` nel payload di capacità; chip `card-live-weight` su `Card.tsx`.

## T3 Fasi successive (card a parte)
- [x] 3.1 Finding of the 50 MB process (stdio MCP server per CLI session) and CPU, disk, net sampler (`card-resource-sampler.ts`); the HTTP-served tools alternative is a separate decision.
- [x] 3.2 Placement rule (`checkRoute`) wired into `runReviewChecks`: heavy checks go through offload without a local memory seat, light ones stay local; queue weight in the capacity payload and a chip in the In progress column.
