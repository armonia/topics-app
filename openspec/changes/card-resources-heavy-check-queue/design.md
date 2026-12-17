## Context

Seguito di `measured-card-weight-balancer` (card 709a23c4). Misura da lì: una card a riposo ~50 MB, quasi tutti di un processo `bun` nel suo worktree; picco ~1,5 GB in uno shard di `test:unit`.

## Il processo `bun` da ~50 MB: chi è e perché resta vivo

È il **turn host** del runtime nativo (`server/providers/native/turn-host.ts`). `detached-turn.ts` lo fa partire dal broker AI (`ai-bridge.mjs`) con `cwd = worktree della card`, e vive per tutto il turno: anche mentre l'agente aspetta il modello, cioè "a riposo" dal punto di vista della memoria. Sta in un processo suo apposta, per sopravvivere a un riavvio del server; esce con `process.exit` alla fine del turno. Non è figlio del server, per questo nessun albero dei check lo vedeva.

Il peso non è il turno, è il **grafo dei moduli**: `agent-loop.ts` tira dentro 284 moduli, fra cui `server/db.ts` (via `provider-hold` → `device-time-zone` → `app-settings`), `worktree-manager`, `dispatch-capacity`.

Misure (`bench/card-rest-weight.ts`, Linux 4 core, Bun 1.4.4, 17/12/2026; `bench/results/card-rest-weight-linux.json`):

| Processo | RSS | di cui anonima |
|---|---|---|
| `bun` vuoto | 14,5 MB | 2,1 MB |
| `bun` + solo `server/db.ts` | 23,1 MB | — |
| `bun` + grafo di `turn-host.ts` | 45,0 MB | 17,9 MB |

| Card in parallelo | Somma RSS | Calo memoria libera |
|---|---|---|
| 1 | 45 MB | 14 MB |
| 2 | 91 MB | 28 MB |
| 3 | 136 MB | 49 MB |
| 4 | 182 MB | 65 MB |

L'RSS sommato conta più volte le pagine del binario `bun`, che sono condivise: il costo marginale vero di una card a riposo su Linux è ~16 MB, non 45. Su macOS `phys_footprint` conta solo le pagine private; la misura della card 709a23c4 (~50 MB) va rifatta sul Mac con lo stesso script (`bun bench/card-rest-weight.ts --json …`): da qui non c'era un Mac collegato.

### Alternative, con il numero che le decide

1. **Potare il grafo del turn host** (raccomandata per prima). Il turno non usa il DB, il worktree manager né la capacità: arrivano per import transitivi. Tetto del risparmio misurato: da 45 a 14,5 MB di RSS (bare `bun`), ~16 MB di memoria privata per card. Nessun cambio di protocollo col broker.
2. **Un host condiviso** per tutti i turni: 45 MB una volta sola più il heap di ogni turno; a 4 card risparmia ~3 × 16 MB privati. Costo: un crash ferma tutti i turni, e il broker oggi tiene un processo per sessione. Solo se la 1 non basta.
3. **Nessun processo a riposo** (`TOPICS_NATIVE_DETACHED=0`, turno dentro il server): 0 MB per card, ma il turno muore a ogni riavvio del server. Non raccomandata.

## Decisions

1. **Attribuzione per cwd.** Un processo è della card nel cui worktree sta; i discendenti seguono il padre anche se cambiano cartella; worktree annidati: vince il più profondo. Il server stesso non è mai di una card. Così l'albero c'è anche senza check (turn host, comando in background, anteprima).
2. **Un campione unico.** Ogni 10 s: tabella `ps` condivisa da 2 s di `process-tree.ts`, poi una lettura del kernel per processo (`/proc/<pid>/{cwd,stat,io,status,comm}` su Linux; `proc_pid_rusage` v2 + `proc_pidinfo(PROC_PIDVNODEPATHINFO)` + `proc_name` su macOS). Mai un processo di monitoraggio per card. La mappa worktree → card si rilegge una volta al minuto.
3. **CPU e disco sono tassi** fra due campioni sui contatori cumulativi; un pid nuovo conta la sua vita intera (nata nell'intervallo). Disco: byte arrivati allo storage (`read_bytes`/`write_bytes`, `ri_diskio_*`).
4. **La rete è della macchina.** Nessun kernel la conta per processo per un lettore non root: `/proc/net/dev` su Linux, `netstat -ibn` su macOS (un solo spawn per campione), loopback esclusa. Non è mai divisa fra le card.
5. **Costo dichiarato.** Ogni campione si cronometra; il payload porta ultimo, mediana, processi letti e quota di un core. Misurato: p50 2,9 ms su 90 processi = 0,03% di un core a 10 s (Linux). Su un Mac con ~600 processi la stima lineare è ~20 ms, 0,2%: il numero vero lo mostra la board.
6. **Coda dei check pesanti.** Soglia 1 GB (`TOPICS_HEAVY_CHECK_LOCAL_MAX_GB`), confrontata col picco mediano di almeno 3 giri completati e verdi del comando su questa macchina (registrati da `runReviewChecks`). Unit/e2e/build non misurati: pesanti per presunzione (si protegge il Mac); gli altri: leggeri per presunzione e misurati al primo giro. Un pesante va SOLO alla riga CI del suo tipo che la board dichiara già (`unit-ci`, `e2e-ci`): push e PR in bozza sono una scelta della board, non di questo modulo. Senza riga resta locale, dietro il pavimento di memoria esistente. La card aspetta il verdetto CI senza processi vivi fra due letture (`ci-evidence.ts`), e una nota dice cosa è uscito e perché.
7. **Peso della coda visibile.** `heavyCheckQueue` nel payload: le esecuzioni locali col loro albero (dal registro `freezableRuns`, ora con il comando) e i check passati alla CI; il chip `board-test-queue` nella barra della board.

## Risks

- Il registro dei picchi per comando è in memoria: dopo un riavvio i check unit/e2e tornano "pesanti per presunzione" fino a tre giri, cioè vanno in CI. È il lato sicuro.
- Un check presunto pesante e sempre in CI non viene mai misurato in locale: la soglia lo riporta qui solo con misure (fissate a mano o da un giro locale su una board senza riga CI).
- Offset FFI di macOS non provati da questo container (Linux): seguono `sys/resource.h` e `sys/proc_info.h`, e ogni lettura fallita dà `null`, mai un'eccezione. Da verificare sul Mac con il bench.
- Nodi: l'offload ai nodi (`node-check-worktree.ts`) non è cablato qui; la CI è l'unica destinazione.
