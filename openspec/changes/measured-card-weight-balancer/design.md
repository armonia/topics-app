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

## Follow-up (card af81fe1a): measured findings and what was built

**The 50 MB process.** It is the stdio MCP server each CLI agent session spawns for the Topics tools: `bun run server/mcp/topics-mcp-server.ts --session-key=… --profile…`, a child of the `claude` process, alive for the whole session (card idle or not). Measured on a Linux node, 17/12/2026: 7 live, 289 MB in total, 27 to 50 MB each (mean 41 MB). It never goes away on its own because the CLI owns its stdio pipe. Alternatives, by cost:

1. **Tools served by the server over HTTP** (`type: "http"`, as the third-party gateway in `server/mcp/gateway/session-spec.ts` already does), session identity in a header. Zero processes per card; one handler in the server. Needs the tool set to be callable in-process (the native runtime already does this through `/api/mcp/call`). Recommended; own card, because the 40+ tools carry per-session state (`--session-key`, `--profile`).
2. **Lazy spawn**: no tools config until the card first needs one. Saves the idle case only, and the CLI cannot add an MCP server mid-session.
3. **Shared process for all sessions**: same wire change as 1, less gain.

Not changed here: it alters what every session loads, and that is a decision, not a measurement.

**Built here.**
- (Not in this change: the sampler landed on main with card-live-weight; the description below is the measurement plan.) CPU/disk/network sampler: CPU, disk read/write per card tree (Linux `/proc/<pid>/stat` and `io`), network per interface (`/proc/net/dev`, machine-wide: the kernel has no per-process network). One sample per check-tree reading, riding the same 2 s process-table snapshot; its own cost is measured on every sample (`samplerCostMs`) and published. macOS reports `null` for these fields until the `proc_pid_rusage` offsets are wired (declared, not guessed).
- `server/lib/heavy-check-queue.ts`: only the queue weight (`checkQueueSnapshot`, the `checkQueue` field of the capacity payload: waiting checks and the memory they would take). Where a check runs is decided by `remote-check.ts` on main; no placement rule or threshold lives here.

## Measures of 18/12/2026 (Linux host, 5 board cards in flight)

- **The ~50 MB `bun` process is the stdio MCP bridge** (`server/mcp/topics-mcp-server.ts`), one per CLI agent session, child of the `claude` process. It is not left over: 0 of 5 bridges had a parent of 1 (orphan), and it exits with its session.
- **RSS lies about it.** Per bridge: RSS 49-51 MB = RssAnon ~15 MB + RssFile ~35 MB. The file part is the `bun` binary mapped from the page cache, shared by every bun process on the host. PSS (shared pages split among their users) is 19-21 MB. Five bridges: 246 MB summed RSS against ~102 MB PSS, so a ledger that sums RSS prices each card ~30 MB too high.
- **No network per card**, decision kept from `card-live-weight`: no cheap per-process source exists. CPU and disk per card are on main (`card-live-sampler`).
- **Alternatives, by measured saving per card**: (a) keep the process and price it at PSS: saves 0 MB real, fixes the number; (b) serve MCP over HTTP from the Topics server (no process per card): saves ~20 MB real per card plus one fork per launch, costs a new authenticated endpoint and a per-session routing (follow-up card 1e23ed90-f791-45b2-baf2-868cbc01cebb); (c) share one bridge among cards: not possible with stdio, the CLI owns the pipe.

**`ps` before/during (point 3).** Idle snapshot on this Windows host, 18/12/2026: `bun` 4 processes, 16 MB working set in total; `node` 5 processes, 462 MB. The check placement itself is `remote-check.ts` on main, so the during-queue `ps` (local checks held back, none started while the queue waits) is taken with the card 1e23ed90-f791-45b2-baf2-868cbc01cebb measurement run, where card count is controlled.

## Review of 19/12/2026: what changed

- **The chip is a row of its own** below the column header (`Card.tsx`), no longer inside it: the header (label, gauge, count) cannot grow or wrap whatever the chip says. The e2e spec GAUGE-CQ now measures the whole header (height, count inside it, chip below it) and GAUGE-CQ0 checks that nothing shows when nothing waits.
- **The queue counts checks held by the memory gate** (`memoryWaiting()` in `review-checks-brakes.ts`), which have no process and no registry entry yet, together with the ones waiting for a gate slot.
- **Units**: queue memory is priced at 1024 MB per GB, like `fmtMem`: 3 GB shows "3.0 GB", not 2.9.
- **Builds go to the node too**: `isHeavyCheck` matches `build`.

Still not measured (follow-up card 1e23ed90-f791-45b2-baf2-868cbc01cebb, needs a controlled run of parallel cards): the local-run threshold (p50 peak), network per card (no per-process source; machine-wide per interface only), `ps` during a queue, before/after with cards in parallel, RSS at rest.

## Closing of card 1e23ed90 (20/12/2026)

1. **Process tree per card without a check: already done.** The dispatcher beat attributes the whole process table to cards (`session-attribution.ts`) and feeds `cardLiveWeights.record` (`card-live-weight.ts`): memory, CPU and disk per card tree whether or not a check runs. The check tree is only an extra field (`checkMB`). Nothing to add.
2. **`ps` on this macOS host, 20/12/2026, 10 `claude` processes and 16 `bun` processes.** `claude` 220 MB RSS in total; `bun` 2.9 GB in total (server, dev tools, workers). 0 stdio MCP bridges alive: the cards of this host run on the native runtime, which calls tools in-process through `/api/mcp/call`. The ~50 MB bridge exists only with CLI agent sessions, so its per-card figure (PSS ~20 MB, measured 18/12) stands and is not re-measured here.
3. **Local threshold: measured from real use, no synthetic run.** `card-memory-peaks.json` holds 9 completed check rounds (rule of decision 0 asks for 3): snapshot of 20/12/2026 (the file keeps the last 9 rounds, rotating): p50 0.063 GB, min 0.052, max 0.127 GB; the earlier read of p50 0.11 was another window of the same rolling file. The admission gate already prices one more card at that rolling median (`card-memory-peaks.ts`), so the local threshold is the p50 and moves by itself as rounds accumulate; nothing is hard-coded. At about 0.06 to 0.13 GB per check a local run is cheap, the real weight is the agent tree, not the check.
   **Parallel cards, at rest, this host 20/12/2026 08:54:** load average 4.6 / 6.0 / 6.7 with several cards in flight; `bun` 27 processes, about 3.4 GB RSS; 0 MCP bridges. No check queue was waiting at that moment, so the `ps` during a queue was not observable; the held-back checks carry no process by construction (they wait in `memoryWaiting()`), which the unit tests cover. A before/after with N cards started on purpose was not run: it would load the machine in use, and the sampler records the same numbers during normal work.
4. **MCP over HTTP**: moved to its own card (below), because it changes what every CLI session loads.

## Per-card weight read live (20/12/2026 10:07, no load added)

`GET /api/usage/live-weights` (`cardLiveWeights.list()`, fed by the dispatcher beat) with 3 cards in flight and no check running: resident memory 106, 42 and 42 MB per card tree (peaks 114, 121, 42 MB), CPU 1.5, 0.2, 0.2 %. Cost of measuring: 11.7 ms CPU per sample, 0.01 % of the machine. This is the at-rest figure per card (agent tree only, no check); a check round adds 0.05 to 0.13 GB on top (previous section). It is the "after" of the balancer, read from the running server instead of from a synthetic run; a "before" does not exist on this host because the per-card ledger is always on. The before/after on a controlled node stays out of scope: it needs `requires` on a node, and the numbers above show the weight that matters is the agent tree (about 40 to 110 MB), not the check.
