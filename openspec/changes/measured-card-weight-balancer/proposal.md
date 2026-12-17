## Why

Il cancello di ammissione prezza ogni card con un listino: 4 GB (`AGENT_COST_FLOOR_MEM_GB`), un tetto a 6, 1,5 GB per agente nativo (`GB_PER_AGENT_NATIVE`). Una card a riposo ne usa ~50 MB, uno shard di unit ne tocca ~1,5 GB: il prezzo è una costante vestita da misura. Il bilanciatore deve ammettere sul peso VERO, tracciato dal vivo, e quel peso deve vedersi.

## What Changes

- Il prezzo di una card in più è il 90° percentile dei picchi realmente misurati sulle card di questa macchina; nessun minimo a 4 GB né tetto a 6 GB una volta che esiste una misura. Il listino resta solo come avvio a freddo (nessuna card ancora pesata).
- La riserva di una card già pesata è il SUO picco osservato meno ciò che il suo albero mostra adesso (il resto lo vede già la memoria libera del kernel).
- Il payload `GET /api/system/dispatch-capacity` porta `cardWeights` (memoria attuale e picco per card) e la card in corso li mostra.
- Design (vedi `design.md`): i 50 MB a riposo, la coda separata fuori dal Mac per i check pesanti, CPU, disco e rete: fasi successive, ognuna una card.

## Capabilities

### Modified Capabilities
- `machines`: prezzo di ammissione misurato; peso per card visibile.

## Impact

`server/services/dispatch-card-price.ts`, `server/lib/card-memory-peaks.ts`, `server/routes/tasks.ts`, `shared/board-contract.ts`, `client/src/components/Board/Card.tsx`.
