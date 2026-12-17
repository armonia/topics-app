# Design: peso vivo per card

## Contesto e misure (host Linux, 32 GB, 16 core, 17/12/2026)
| | prima | dopo |
|---|---|---|
| Riserva per card CLI in volo | 4 GB (listino vuoto) | max(picco − ora, burst locale): ~0,1 GB con i check in coda |
| Card in parallelo per la memoria (23 GB disponibili, pavimento 6) | ~4 | ~25+: il limite torna la CPU (5 consigliate) |
| RSS a riposo per card CLI (processi propri) | 420 e 338 MB (media 379) | invariato in questa change; −45 MB con l'MCP via HTTP |
| Costo della misura | non misurato | 1,0 ms di CPU per battito (max 5,8): 0,01% di un core, 0,0006% della macchina |

Le card in parallelo del «dopo» sono calcolate dalla formula d'ammissione con gli input misurati, non osservate dal vivo: il server di produzione non è stato riavviato.

## Il peso vivo
- **Da dove**: la tabella dei processi che il battito del dispatcher già prende (`getFleetUsage`, un `ps` per battito, qualunque sia il numero di card), attribuita alle sessioni da `session-attribution.ts`. Nessun `ps` in più.
- **Cosa aggiunge**: una lettura dei contatori disco per ogni pid della card (`/proc/<pid>/io` su Linux, `proc_pid_rusage` v2 su macOS, offset 144 e 152) e la contabilità del registro.
- **Costo dichiarato**: il campionatore cronometra la CPU del server lungo tutta la lettura (`process.cpuUsage`), un limite superiore; il registro tiene le ultime 30 letture e la board le mostra. Il banco `scripts/card-live-weight-bench.ts` misura la stessa cosa sulla tabella vera: 457 processi, 2 sessioni, 1,0 ms.
- **Rete, non campionata**: nessuna piattaforma dà byte per processo a buon mercato. Su macOS serve `nettop`, un processo per lettura (più costoso di tutto il resto della misura); su Linux `/proc/<pid>/net/dev` è il namespace intero, non il processo. Il traffico di una card è l'API del modello: non pesa sulla memoria né sulla CPU di questo Mac, quindi non cambierebbe nessuna decisione d'ammissione.
- **Memoria**: un riavvio svuota il registro e la card torna al prezzo di prima: la direzione prudente.

## L'ammissione
Riga: disponibile tenuto ≥ pavimento + prezzo della card nuova + Σ riserve delle card in volo.
- Card letta: riserva max(picco − ora, burst). Ciò che tiene ora è già fuori dal «disponibile»; il picco è quanto ha già mostrato di poter riprendere; il burst è quanto aggiungono i suoi check che restano qui (`localBurstGB`: il picco misurato dei check sotto la riga leggera, zero se vanno tutti in coda).
- Burst sconosciuto (un check locale mai misurato): la mediana dei picchi dei check registrati su questa macchina, e solo se non ce n'è nessuno il prezzo della card.
- Card non ancora letta: il prezzo di prima meno il suo albero di check osservato.
- Prezzo della card nuova: il metro per board vota il picco vivo della sessione alla fine del turno, oltre all'albero del server, che non vede una sessione CLI (non è figlia del server).

## La coda dei check pesanti
- `TOPICS_HEAVY_CHECK_QUEUE`: riga di comando con `{cwd}` e `{cmd}`, sostituiti tra apici singoli. Vuota = coda spenta, tutto qui come prima. Cosa raggiunge (nodo, runner CI, macchina in LAN) è affare dell'adattatore, mai nominato nel repo.
- Riga leggera: 512 MB e 60 s (`TOPICS_LIGHT_CHECK_MAX_MB`, `TOPICS_LIGHT_CHECK_MAX_S`). `gates:fast` misurato 0,2-0,4 GB per 10-40 s; uno shard unit o un `tsc` intero 1,5-4 GB per minuti.
- Un check mai misurato qui va in coda (sbaglia verso fuori dal Mac). Il peso si impara dalle corse locali.
- Il rapporto della corsa riporta il comando dichiarato, non quello della coda.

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
- Coda configurata ma irraggiungibile: il check fallisce rosso con l'errore dell'adattatore e la card rimbalza; si annulla svuotando la variabile.
