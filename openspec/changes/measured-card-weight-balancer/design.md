## Context

Misure già in tavola (card 709a23c4, 17/12): una card a riposo ~50 MB, quasi tutti di un processo `bun` nel suo worktree; picco ~1,5 GB in uno shard di `test:unit`. Il cancello faceva pagare 4 GB fissi.

## Decisions

0. **Regole del prezzo.** Minimo 3 misure di giri completati (72 h), pavimento al peso dell'agente, classe leggera esclusa, giri interrotti scartati, file `card-memory-peaks.json` nella cartella dati per il riavvio.
1. **Peso misurato, non prezzi.** Il registro per card (`server/lib/card-memory-peaks.ts`) tiene lettura attuale e picco dell'albero di processi di ogni card. Prezzo del candidato = p90 dei picchi misurati (massimo per una card `heavy`). Riserva di una card esistente = suo picco - sua lettura attuale. Senza misure vale il listino (avvio a freddo): è dichiarato, non una scorciatoia.
2. **Mutazione.** Rimettere il prezzo fisso (ignorare `measuredPeaks`) rompe i test `peso misurato dal vivo`.
3. **Peso visibile.** `cardWeights` nel payload di capacità, chip sulla card in corso. Memoria ora; CPU, disco e rete restano fasi successive: campionamento unico per albero di processi (`proc_pid_rusage`: `ri_diskio_bytesread/written` su macOS, `/proc/<pid>/io` su Linux; la rete non è per processo su macOS, quindi si misura per interfaccia), una lettura ogni N secondi riusando lo snapshot condiviso da 2 s di `process-tree.ts`, mai un processo di monitoraggio per card. Il costo della misura va misurato e dichiarato.

## Alternatives (fasi successive, non implementate qui)

- **50 MB a riposo.** Alternative: processo condiviso fra card, avvio su richiesta, nessun processo a riposo. Da decidere con il numero del processo `bun` per card, misurato; si rifà da zero solo se il condiviso non basta.
- **Coda separata dei check pesanti.** Unit, e2e e build vanno su offload/nodi/CI; restano locali solo i check sotto una soglia misurata (picco p50 osservato). La card aspetta il risultato senza occupare il Mac. Aggancio: il governatore dei check in `review-checks.ts`.

## Risks

Con prezzo p90 basso un check pesante lanciato a mano può sforare: il pavimento sulla memoria libera vera resta il freno, e il picco della card sale al primo sforamento.
