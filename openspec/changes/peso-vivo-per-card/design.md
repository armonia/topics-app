# Design: peso-vivo-per-card

Ogni numero porta la sua fonte. **Misurato** = comando eseguito, risultato in
`bench/results/`. **Dedotto** = ragionamento non ancora provato sul Mac. Le misure di
questa change sono state prese in un container Linux a 4 core, non sul Mac: le
proporzioni valgono, i valori assoluti sul Mac vanno riletti (tasks §4).

## D1. Da dove si legge il peso di una card

- **La tabella è quella della sonda della flotta.** `getFleetUsage()` esegue
  `ps -axo pid=,ppid=,rss=,pcpu=,time=,command=` una volta per finestra di 4 s
  (`server/lib/fleet-usage.ts`) e la tiene in `lastFleetTable()`, già arricchita col
  `phys_footprint` per pid su macOS. Il giro del dispatcher (10 s,
  `server/boot/governor.ts`) la rinfresca prima di ammettere. Il misuratore campiona
  subito dopo, sulla stessa tabella: nessun `ps` in più e la stessa istantanea su cui
  decide l'ammissione. Senza card in volo il campione salta: una board ferma costa zero.
- **Attribuzione.** Il perimetro è il sottoalbero delle nostre radici
  (`resolveFleetRoots`: il server e i suoi sidecar, compreso il broker che ospita i turn
  host). Si scende dall'alto. Un processo è della card la cui cartella (worktree o
  progetto, `getTopicWorkspaceForSession(sessionKey)`) contiene il suo cwd, e vince la
  cartella più profonda. Se il cwd non è di nessuna card, il processo eredita la card
  del padre: un test runner che entra in una cartella temporanea resta della card. Le
  radici non sono mai di una card, perché il cwd del server può essere la cartella di
  una board. Il `cwdOf` (FFI `proc_pidinfo` su macOS, `readlink /proc/<pid>/cwd` su
  Linux) si chiede solo ai processi che nessun padre ha già attribuito.
- **Due card nella stessa cartella** (board in place): il cwd non le distingue. I loro
  processi si dividono a metà e la lettura dice `ambiguous`; la riga lo mostra con «≈».
- **Memoria** = somma di `footprintKB ?? rssKB`. **Picco** = massimo della memoria nel
  volo della card. **CPU** = delta di `ps time` sulla finestra, diviso il tempo e i
  core, in percento della macchina. Un pid nato nella finestra conta per intero. La
  prima lettura ha CPU `null`. **Disco** = delta dei byte letti e scritti
  (`proc_pid_rusage` v2, offset 144 e 152 su macOS; `/proc/<pid>/io` su Linux): una
  chiamata per processo della card, senza fork.

## D2. Il costo della misura, misurato

`bench/card-live-weight-cost.ts`, risultati in `bench/results/card-live-weight-cost.json`
(misurato, container Linux, 4 core):

| scenario | righe `ps` | ms per campione (mediana / max) | quota di un core a 10 s |
|---|---|---|---|
| 6 card × 5 processi | 118 | 0,36 / 1,52 | **0,0036%** |
| 12 card × 11 processi | 245 | 0,95 / 5,77 | **0,0095%** |

La `ps` della sonda, già pagata, costa 6-11 ms per finestra di 4 s (0,15-0,28% di un
core). Anche se fosse tutta a carico del misuratore resterebbe sotto l'1%. Sul Mac la
tabella ha circa 900 righe (`ps` circa 0,1 s, misurato il 21/09 in `fleet-usage.ts`):
il misuratore scala con i processi delle card, non con la tabella, salvo la mappa
padre→figli (dedotto: sotto 1 ms). Il costo vivo è pubblicato dal server
(`liveWeights.cost`) e mostrato nel tooltip della board, così la barra «sotto l'1%» si
legge sul Mac vero e non solo qui.

## D3. La rete non si misura per processo

macOS non espone un contatore di byte per pid senza lanciare `nettop`, cioè un processo
per lettura, più pesante delle card che misurerebbe. Linux non ne ha fuori da eBPF. Il
traffico di una card è lo stream del modello (kilobyte al secondo) più qualche fetch o
install: non decide mai un'ammissione. La lettura dice `netBps: null`, NON MISURATO, e la
board lo scrive nel tooltip. Se servirà, la strada a costo zero è un contatore nel
livello dell'app (byte dello stream del provider per sessione), non il kernel.

## D4. L'ammissione: somma vera più picco osservato

La memoria disponibile del kernel esclude già le pagine che le card tengono adesso.
Quello che va riservato è solo la crescita ancora possibile di ciascuna:

    riserva(card) = max(0, piccoAtteso(card) − memoriaOra(card))
    piccoAtteso   = max(picco osservato della card, peso misurato della sua board)

Il peso misurato della board è la mediana dei picchi delle sue ultime card
(`dispatch-card-weight.ts`). Il voto di una card ora è il suo picco vivo (`observe`), non
`(albero − baseline) / N`, che spalmava il picco di una card su tutte quelle in volo. Una
board ancora senza card misurate si aspetta il suo prezzo (listino o leggero): è l'unico
punto in cui una cifra che non è della card entra ancora, e solo finché le sue prime card
non sono state pesate. Una card senza lettura viva resta sulla strada di prima.

La nuova card da ammettere si prezza col peso misurato della sua board
(`priceFor`, invariato). Test della mutazione: `dispatch-live-admission.test.ts` e
l'ultimo blocco di `task-dispatcher-admission.test.ts`. Con `liveReserveGB` sostituita da
0,1 GB fissi, o dal prezzo di listino, diventano rossi 4 test su 34 (misurato).

## D5. I 50 MB a riposo: cosa sono e cosa costerebbero le alternative

Il processo bun nel worktree è `server/providers/native/turn-host.ts`: un runtime Bun
intero, uno per turno, che tiene il grafo dei moduli del loop dell'agente mentre aspetta
il modello. `bench/turn-host-rest-rss.ts`, risultati in
`bench/results/turn-host-rest-rss.json` (misurato, RSS su Linux; sul Mac 46-58 MB di
footprint per lo stesso processo):

| | RSS |
|---|---|
| Bun nudo (solo il runtime) | 14,4 MB |
| turn host a riposo, in attesa della spec | **45,2 MB** |
| un processo che importa `agent-loop.ts` una volta | 44,3 MB |
| un Worker per turno dentro un solo processo, costo marginale | **14,1 MB** per card |
| sessione nativa dentro un processo già acceso (`bench/results/session-memory.json`, 16/08) | **2,3 MB** per card |

Quindi dei 45 MB, 14 sono il runtime e circa 30 il grafo dei moduli. Le strade:

| | per card a riposo | 10 card | sopravvive al riavvio | isolamento |
|---|---|---|---|---|
| A. oggi: un processo per turno | 45 MB | 450 MB | sì | per processo |
| B. import pigri nel turn host | 15-25 MB (dedotto) | 150-250 MB | sì | per processo |
| C. un Worker per turno in un host condiviso | 14 MB | 45 + 140 MB | sì | per thread |
| D. **un host condiviso multiplex** (turni come task async) | **circa 2,3 MB** | 45 + 23 MB | sì | per turno con AbortController; i comandi restano processi propri |
| E. di nuovo dentro il server | 2,3 MB | 23 MB | **no** | nessuno |

**Raccomandazione: D.** Il broker (`ai-bridge.mjs`) ospita già i turni e il loro
giornale; invece di lanciare un processo per sessione lancia un host per macchina che
legge spec e controlli multiplexati per `sessionKey` e scrive un giornale per sessione.
Il costo: un crash dell'host interrompe tutti i turni nativi (oggi ne interrompe uno), e
la ripresa dal giornale esiste già (`reattachDetachedTurn`). E è scartata: è il motivo
per cui il turn host staccato esiste. È nel blocco «Da decidere» della proposta: niente
codice prima del sì.

Con D l'attribuzione per cwd non vede più il turno (l'host è uno): il peso a riposo
diventa la quota dell'host (2,3 MB misurati), e i comandi dei tool restano processi con
il cwd della worktree, quindi attribuiti come oggi.

## D6. La coda dei check pesanti

- **Leggero, misurato.** Un check è leggero quando ognuna delle sue ultime 5 corse
  (registro per comando, non per nome) ha avuto il picco sotto il **tetto leggero**, che
  è anch'esso una misura: quanto pesa una card a riposo (mediana del peso più basso nel
  volo delle card in volo e delle ultime 9 uscite, `restingCardGB`). Un check che non
  tiene più di quanto tiene già l'agente non è il picco da cui il pavimento protegge.
  Un check mai misurato, o senza tetto misurato, è pesante.
- **Dove va un pesante.** Al primo runner fuori dal Mac con un posto libero
  (`RemoteCheckRunner`: un nodo, la CI). Il picco che il runner riporta entra nel
  registro e classifica la corsa dopo. Se ci sono runner dichiarati ma nessuno è libero,
  il check **aspetta** (ogni 5 s); scaduto il suo tempo massimo torna NON MISURATO e
  `transient`, mai eseguito qui. La riga dice dove è girato (`ranOn`).
- **Nessun runner dichiarato.** Il check gira sul Mac come oggi, con una riga di log: è
  la stessa regola della decisione 3 di `cloud-nodes` (nessun nodo libero, coda del
  Mac). Oggi nessun runner è registrato, quindi in produzione niente cambia finché non
  ne nasce uno (tasks §3).
- **Coerenza con l'ammissione.** Quando i pesanti girano fuori, il picco locale di una
  card resta sotto il tetto leggero: il suo peso misurato scende, e con esso la riserva
  (D4), senza costanti.

## D7. Il peso nella board

`GET /api/system/dispatch-capacity` porta `liveWeights` (letture per card, somma, costo).
Il client lo legge dallo store che già interroga quella rotta ogni 15 s. Sulla riga di una
card in corso, nella fila del conto alla rovescia: «0,06 GB · 1%». Nell'intestazione di «In
corso», accanto all'anello del carico: la somma in GB, con CPU e costo della misura nel
tooltip. Screenshot (dati di prova della demo, non misure):
`evidence/board-live-weight.png`.
