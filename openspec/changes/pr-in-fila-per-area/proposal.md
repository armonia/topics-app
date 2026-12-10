# PR in fila per area

## Perché
Il 10/12 #2817 #2818 #2819 #2768 toccavano gli stessi file del telefono (MobileChromeBar, SidebarStatusBar, Inbox) e due aggiungevano MOBILE-CHROME-14: ogni merge rompeva le altre, con rebase e CI rifatta. Lo si scopriva al merge.

Stato dell'arte: GitHub merge queue e Aviator serializzano al merge (tardi: il lavoro doppio è già fatto); Graphite impila le PR della stessa area su un ramo solo; i "conflitti predetti" (Graphite, Mergify, gh-conflict-check) confrontano i file delle PR aperte. Qui serve la versione più semplice: avviso subito, rosso solo sull'id doppio, e in fila a monte nel dispatch.

## Cosa cambia
1. Workflow `PR overlap` (hosted, ~20 s): a ogni apertura/push confronta la PR con tutte le altre aperte per file, capability OpenSpec e id di requisito aggiunti. Commento fisso sulla PR, label `sovrapposizione` su entrambe. Rosso solo se due PR aperte aggiungono lo stesso id.
2. `check:req-ids`: rosso se un id è definito due volte nelle spec, o una change attiva aggiunge un id già esistente o aggiunto da un'altra change.
3. Dispatch: skill master e orchestrator (fuori repo) mettono in fila con `blockedByTaskId` le card della stessa area; riga nello swarm prompt di jcode. Il gate esiste già nel dispatcher, nessun codice server.

## BARRA
- `bun test ./scripts/pr-overlap-lib.test.ts` verde; mutazione (findOverlaps che non segnala, o reqIdCollisions senza il caso "due change") la fa diventare rossa.
- `bun run check:req-ids` verde su main.
- Due PR aperte sugli stessi file: il job `PR overlap` della seconda commenta entro un minuto dall'apertura.

## FUORI
Merge queue, PR impilate, card automatiche sul board dalla CI (il board vive sul Mac, la CI non lo raggiunge: il segnale è la label, che il master legge).
