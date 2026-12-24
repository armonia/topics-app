# Design: peso vivo per card

## Contesto e misure (host Linux, 32 GB, 16 core, 17/12/2026)
| | prima | dopo |
|---|---|---|
| Riserva per card CLI in volo | 4 GB (listino vuoto) | max(picco − ora, burst locale): ~0,1 GB più il picco dei check, 4 GB se mai misurati |
| Card in parallelo per la memoria (23 GB disponibili, pavimento 6) | ~4 | ~25+: il limite torna la CPU (5 consigliate) |
| RSS a riposo per card CLI (processi propri) | 420 e 338 MB (media 379) | invariato in questa change; −45 MB con l'MCP via HTTP |
| Costo della misura | non misurato | vedi «Costo» sotto |

Le card in parallelo del «dopo» sono calcolate dalla formula d'ammissione con gli input misurati, non osservate dal vivo: il server di produzione non è stato riavviato.

## Costo della misura (17/12/2026, host Linux, 16 core, 421 processi, 1 sessione)
- Attribuzione, contatori disco e registro dentro il server: 0,85 ms di CPU per lettura (max 6,4), cioè 0,0085% di un core ogni 10 s (banco `scripts/card-live-weight-bench.ts 30`).
- Il `ps` della tabella, figlio del server e quindi fuori da `process.cpuUsage`: 19,5 ms di CPU per giro (30 giri). Lo paga già il battito della flotta, il campionatore non ne lancia uno suo; contato per intero anche così la misura vale 0,2% di un core, 0,013% della macchina: sotto l'1%.
- NON MISURATO sul Mac: qui è Linux. Lì il percorso vero (`ps` e `consumption.read()` con i contatori `proc_pid_rusage`) lo cronometra il campionatore a ogni battito e lo espone `GET /api/usage/live-weights` (campo `cost`), da leggere dopo il riavvio del server.

## Il peso vivo
- **Da dove**: la tabella dei processi che il battito del dispatcher già prende (`getFleetUsage`, un `ps` per battito, qualunque sia il numero di card), attribuita alle sessioni da `session-attribution.ts`. Nessun `ps` in più.
- **Cosa aggiunge**: una lettura dei contatori disco per ogni pid della card (`/proc/<pid>/io` su Linux, `proc_pid_rusage` v2 su macOS, offset 144 e 152) e la contabilità del registro.
- **Costo dichiarato**: il campionatore cronometra la CPU del server lungo tutta la lettura (`process.cpuUsage`), un limite superiore; il registro tiene le ultime 30 letture e la board le mostra. Il banco `scripts/card-live-weight-bench.ts` misura la stessa cosa sulla tabella vera: 457 processi, 2 sessioni, 1,0 ms.
- **Rete, non campionata**: nessuna piattaforma dà byte per processo a buon mercato. Su macOS serve `nettop`, un processo per lettura (più costoso di tutto il resto della misura); su Linux `/proc/<pid>/net/dev` è il namespace intero, non il processo. Il traffico di una card è l'API del modello: non pesa sulla memoria né sulla CPU di questo Mac, quindi non cambierebbe nessuna decisione d'ammissione.
- **Memoria**: un riavvio svuota il registro e la card torna al prezzo di prima: la direzione prudente.

## L'ammissione
Riga: disponibile tenuto ≥ pavimento + prezzo della card nuova + Σ riserve delle card in volo.
- Card letta: riserva max(picco − ora, burst). Ciò che tiene ora è già fuori dal «disponibile»; il picco è quanto ha già mostrato di poter riprendere; il burst è il picco dei suoi check completati, poi quello del giro in corso.
- Burst sconosciuto (nessun giro di check misurato): la mediana dei picchi registrati su questa macchina, mai sotto il pavimento di 4 GB; senza picchi, il prezzo della card. Mai zero. Fa eccezione la board che non dichiara nessun check locale (in worktree o no), non ancora pesata e con card non pesante: il server non lancia niente, quindi il burst è il solo agente.
- Sotto 3 letture, o con l'ultima più vecchia di 2 minuti (il campionatore si è fermato), la card tiene il prezzo come su main.
- Un solo registro dei picchi (il ledger del peso vivo) per sessione e albero dei check; un GB sono sempre 1024 MB, dal KB del kernel al chip.
- Card non ancora letta: il prezzo di prima meno il suo albero di check osservato.
- Prezzo della card nuova: il metro per board vota il picco vivo della sessione alla fine del turno, oltre all'albero del server, che non vede una sessione CLI (non è figlia del server).

## I ~50 MB a riposo per card
Misurato: ogni card CLI porta un `bun` da 44,9-45,5 MB RSS, `server/mcp/topics-mcp-server.ts`, il server MCP stdio che la CLI lancia per sessione. Il runtime nativo non lo lancia. Il resto del peso a riposo è la CLI stessa (295-345 MB).

| Alternativa | MB per card | Costo |
|---|---|---|
| Oggi: MCP stdio per sessione (bun) | ~45 | - |
| MCP servito via HTTP dal server principale (`type: "http"` in `--mcp-config`, sessione per header) | ~0 (una sola istanza) | identità della card per richiesta invece che per processo; auth locale |
| Riscrittura del server stdio in un binario nativo (Rust/Go) | ~5-8 | un secondo linguaggio nel repo, doppia manutenzione degli strumenti |
| `bun --smol` sul processo stdio | ~35-40 | quasi niente, guadagno piccolo |

Consigliata: HTTP dal server principale. Toglie il processo invece di dimagrirlo, e gli strumenti restano in TypeScript nello stesso processo che già ha lo stato. Va in una change a parte (card di seguito), perché tocca l'identità delle chiamate MCP.

## Rischi
- Una card il cui albero di check è attribuito al server e non alla card: il burst misurato per comando lo copre.
- Un picco vivo letto prima del primo check: il burst entra comunque nel max.
