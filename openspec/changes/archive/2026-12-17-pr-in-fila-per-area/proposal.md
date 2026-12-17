# PR in fila per area

## Perché
Il 10/12 #2817 #2818 #2819 #2768 toccavano gli stessi file del telefono (MobileChromeBar, SidebarStatusBar, Inbox) e due aggiungevano MOBILE-CHROME-14: ogni merge rompeva le altre, con rebase e CI rifatta. Lo si scopriva al merge.

Stato dell'arte: GitHub merge queue e Aviator serializzano al merge (tardi: il lavoro doppio è già fatto); Graphite impila le PR della stessa area su un ramo solo; i "conflitti predetti" (Graphite, Mergify, gh-conflict-check) confrontano i file delle PR aperte. Qui serve la versione più semplice: avviso subito, rosso solo sull'id doppio, e in fila a monte nel dispatch.

## Cosa cambia
1. Workflow `PR overlap` (pool light, ~20 s): a ogni evento di PR (anche chiusura e passaggio a bozza) ricalcola le sovrapposizioni fra tutte le PR aperte non bozza, per area (cartella componente/schermata, capability, altrimenti file; rename sui due lati; package.json, lockfile, changelog e helper di test sono rumore) e per id di requisito aggiunto, letto dal testo intero della spec (il `patch` manca sui diff grandi). Allinea label `sovrapposizione`, commento fisso e status `pr-overlap/req-id` su ogni PR dove sono cambiati: sovrapposizione d'area solo avviso, id doppio rosso su entrambe. Letture: una query GraphQL paginata + una per i testi (prima: 1 REST per ognuna delle 44 PR a ogni push). Label, testi, rumore e aree in `.github/pr-overlap.json`, il nucleo è generico per spec-flow.
2. `check:req-ids`: rosso se un id è definito due volte nelle spec, o una change attiva aggiunge un id già esistente o aggiunto da un'altra change.
3. Dispatch: skill master e orchestrator (fuori repo) mettono in fila con `blockedByTaskId` le card della stessa area; riga nello swarm prompt di jcode. Il gate esiste già nel dispatcher, nessun codice server.

## BARRA
- `bun test ./scripts/pr-overlap-lib.test.ts` verde; mutazione (findOverlaps che non segnala, o reqIdCollisions senza il caso "due change") la fa diventare rossa.
- `bun run check:req-ids` verde su main.
- Due PR aperte sugli stessi file: il job `PR overlap` della seconda commenta entro un minuto dall'apertura.

## FUORI
Merge queue, PR impilate, card automatiche sul board dalla CI (il board vive sul Mac, la CI non lo raggiunge: il segnale è la label, che il master legge).
