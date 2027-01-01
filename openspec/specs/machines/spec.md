## Purpose

Le macchine che partecipano a un'installazione: come si registrano, come si
rinominano, e cosa succede a ciò che le nominava quando spariscono.

## Requirements

### Requirement: MACHINE-01 — Registrarsi è IDEMPOTENTE, e cancellare non porta via ciò che la nominava

La registrazione della macchina locale SHALL essere IDEMPOTENTE: il primo giro
inserisce, i successivi AGGIORNANO. Un solo record per macchina.

Una macchina SHALL potersi RINOMINARE.

Cancellare una macchina ancora NOMINATA da un discorso SHALL essere un CONFLITTO
dichiarato; una volta sciolto il legame SHALL riuscire, e il riferimento SHALL
diventare ASSENTE — mai puntare a una macchina che non c'è.

Le macchine ferme da più di una soglia SHALL passare a NON DISPONIBILI, e questa
SHALL essere la macchina REMOTA vecchia, non quella LOCALE che sta rispondendo
adesso.

#### Scenario: una macchina ancora nominata
- **GIVEN** un discorso legato a quella macchina
- **THEN** la cancellazione SHALL essere un conflitto dichiarato

#### Scenario: la macchina locale
- **GIVEN** la spazzata delle macchine ferme
- **THEN** quella locale NON SHALL passare a non disponibile

### Requirement: CORES-01 — Una macchina non perde core perché una lettura è vuota

Il numero di core SHALL essere ALMENO uno, e SHALL essere quello VERO quando la
piattaforma sa dichiararlo.

**Una lettura VUOTA NON SHALL rimpicciolire la macchina.** È il difetto: un
ripiego che scatta su un'assenza di risposta trasforma una macchina da venti core
in una da uno, e ogni tetto che si dimensiona su quel numero si stringe insieme a
lui.

#### Scenario: una lettura vuota
- **GIVEN** la piattaforma non risponde
- **THEN** il numero NON SHALL scendere sotto quello reale già noto

#### Scenario: una piattaforma che dichiara i core
- **GIVEN** una risposta valida
- **THEN** SHALL essere quel numero

### Requirement: MACHINE-02 — Un nodo si accoppia come DISPOSITIVO del nodo, e il segreto non torna mai indietro

Questa macchina SHALL potersi accoppiare a una seconda macchina («il nodo»)
riusando l'appaiamento dei dispositivi che il nodo ha già: `POST
/api/auth/pair/request` verso l'indirizzo del nodo, il codice mostrato a chi
sta davanti al nodo, `GET /api/auth/pair/status?requestId&claim` fino
all'approvazione. NON SHALL esistere una seconda identità: il gettone che questa
macchina conserva è un gettone di dispositivo PROPRIETARIO emesso dal nodo.

Il gettone SHALL vivere in `<stateDir>/nodes/<machineId>.token` con permessi
`0600`, come il segreto del relay, e NON SHALL mai comparire nella riga
`machines` che il client riceve: la riga porta l'indirizzo, non la chiave.

Un appaiamento fallito SHALL dire QUALE dei due muri ha risposto: l'host non
ammesso (`host_not_allowed`) e il certificato non verificabile (`tls_untrusted`)
sono due guasti con due rimedi diversi, e «irraggiungibile» non è nessuno dei
due. Anche l'assenza di rete SHALL avere il suo nome (`unreachable`).

La riga `machines` SHALL portare l'indirizzo base del nodo (`base_url`), e
cancellare una macchina ancora NOMINATA da una card SHALL essere lo stesso
conflitto dichiarato di MACHINE-01, contato sui task oltre che sui discorsi.

MISURA: `bun test server/services/node-client.test.ts tests/integration/machines.test.ts`
verde: la stretta di mano legge il gettone dal `Set-Cookie`, il file del gettone
nasce a `0600`, `GET /api/machines` non espone nessun gettone, e i tre guasti
hanno tre nomi distinti.

#### Scenario: la stretta di mano riuscita
- **GIVEN** un nodo raggiungibile che approva la richiesta
- **WHEN** questa macchina attende l'esito con il proprio `claim`
- **THEN** il gettone SHALL essere letto dal `Set-Cookie` e scritto a `0600`
- **AND** la riga `machines` SHALL nascere con l'indirizzo del nodo

#### Scenario: il gettone non esce dal server
- **GIVEN** un nodo già accoppiato
- **WHEN** il client chiede l'elenco delle macchine
- **THEN** nessun campo della risposta SHALL contenere il gettone

#### Scenario: due muri, due nomi
- **GIVEN** un nodo che rifiuta l'host oppure presenta un certificato non verificabile
- **THEN** l'errore SHALL nominare quale dei due, mai un generico «irraggiungibile»

#### Scenario: una macchina ancora nominata da una card
- **GIVEN** un task il cui `machine_id` è quella macchina
- **THEN** la cancellazione SHALL essere un conflitto dichiarato

### Requirement: MACHINE-03 — Il gettone del proxy dei modelli si conia solo per un proprietario identificato

`POST /api/machines/:id/model-token` SHALL rifiutare con 403 (`owner_required`)
una richiesta senza identità risolta e una richiesta da ospite. Il loopback, che
il cancello globale materializza come proprietario senza dispositivo, SHALL
coniare.

MISURA: `bun test server/routes/machines.model-token.test.ts` verde.

#### Scenario: nessuna identità
- **GIVEN** `requestIdentity` restituisce null
- **THEN** la risposta SHALL essere 403

### Requirement: MACHINE-04 — Il PC e il server Hetzner stanno tra i dispositivi come li vede l'hub

Il livello Dispositivi SHALL elencare, sotto «questo computer», le macchine non locali
dell'hub (`GET /api/hub/machines`: il PC e il server Hetzner a consumo) con stato,
spesa sul tetto e pallino; un hub che non risponde SHALL non produrre righe, mai un
errore. Un comando della macchina («Spegni tutti») SHALL chiedere conferma con la
frase dell'hub e partire solo dal secondo tasto, verso un percorso `/api/...` del
solo hub (`/api/hub/<resto>`).

MISURA: `cd client && bun test src/lib/hubMachines.test.ts src/components/Sidebar/HubMachineRows.test.tsx` verde.

#### Scenario: le macchine non locali dell'hub
- **GIVEN** l'hub risponde con il Mac locale, il PC e il server Hetzner
- **THEN** il livello Dispositivi SHALL mostrare una riga per il PC e una per il server Hetzner, con stato, spesa sul tetto e pallino
- **AND** il Mac locale SHALL restare fuori, perché è già «questo computer»

#### Scenario: un hub che non risponde
- **GIVEN** un hub che non risponde
- **THEN** il livello Dispositivi SHALL non produrre righe e nessun errore

#### Scenario: «Spegni tutti» chiede prima
- **GIVEN** una macchina con il comando «Spegni tutti»
- **WHEN** l'utente preme il comando una prima volta
- **THEN** la riga SHALL mostrare la frase dell'hub con il tasto di conferma e Annulla, senza partire
- **WHEN** l'utente preme il tasto di conferma
- **THEN** il comando SHALL partire verso il percorso `/api/hub/<resto>`

#### Scenario: un percorso fuori dall'hub
- **GIVEN** un comando il cui percorso non è `/api/...` del solo hub
- **THEN** il comando SHALL non partire

### Requirement: HETZNER-LOC-1 — La location di un server Hetzner viene dalla risposta, con o senza datacenter

L'adattatore Hetzner SHALL leggere la location di un server da `location` (API attuale, sul server) e, in mancanza, da `datacenter.location` (API precedente). La location SHALL essere mostrata come città e paese («Helsinki, FI»). Il prezzo SHALL venire dal listino della location del server, non dal primo elenco di prezzi.

#### Scenario: l'API attuale senza datacenter
- **GIVEN** una risposta con `location` (hel1, Helsinki, FI) in cima al server e nessun `datacenter`
- **THEN** la location SHALL essere «Helsinki, FI» e il prezzo mensile quello del listino hel1

#### Scenario: l'API precedente
- **GIVEN** una risposta con `datacenter.location` (hel1, Helsinki, FI)
- **THEN** la location SHALL essere «Helsinki, FI» e il prezzo quello del listino hel1

### Requirement: MACHINE-05 — Ogni macchina ha uno stato di sicurezza e una storia delle ultime 24 ore, in un file che la tray legge

Topics SHALL scrivere in modo atomico `~/.topics/machines-health.json` (la cartella degli strumenti accanto alla tray, mai quella dei dati del server) con, per
ogni macchina della tabella `machines` che è questo computer o un nodo accoppiato:
l'esito di quattro sonde in SOLA LETTURA (`updates`, `disk`, `access`, `antivirus`,
ciascuna col suo stato e una frase di al massimo 60 caratteri), 288 campioni di CPU e
memoria a passo di 300 s, e le carte eseguite oggi ora per ora (24 interi). Lo stato
della macchina SHALL essere il peggiore dei check (`info` non conta, `unknown` non
sporca gli altri). Un comando che manca, non ha i permessi o supera i 5 s SHALL dare
`unknown` con la frase del perché, mai un errore che rompe il giro. Il giro SHALL
ripetersi ogni 5 minuti per i campioni e ogni 30 per le sonde; una macchina che non
risponde SHALL tenere l'ultimo esito con la sua ora.

MISURA: `bun test server/lib/machine-security.test.ts server/lib/machine-health.test.ts` verde.

#### Scenario: un aggiornamento di sicurezza offerto da più di 7 giorni
- **GIVEN** un Mac con un aggiornamento di sistema in attesa, offerto da 8 giorni
- **THEN** il check `updates` SHALL essere `warn`

#### Scenario: comando mancante
- **GIVEN** una macchina dove il comando di una sonda non esiste
- **THEN** il check SHALL essere `unknown` con la frase del perché e le altre sonde SHALL rispondere comunque

#### Scenario: il PC dorme
- **GIVEN** un nodo che non risponde al giro
- **THEN** la sua sicurezza SHALL restare l'ultimo esito con il suo `checked_at`, e i suoi campioni SHALL essere `null`

### Requirement: MACHINE-06 — Un solo modo di leggere i segreti, uguale sul Mac e sul server, con un elenco chiuso

I servizi SHALL leggere un segreto per nome attraverso un deposito con due
implementazioni dietro la stessa interfaccia: il Portachiavi su macOS, un file
cifrato con `age` su Linux, decifrato solo dopo che l'identità è stata sbloccata.
Il deposito SHALL rifiutare un nome fuori dall'elenco consentito (letto da
`<cartella di stato>/secrets/allowed-secret-names.json`; senza file l'elenco è
vuoto e rifiuta tutto), e un nome con un carattere di controllo qualunque cosa
dica l'elenco. Il valore di un segreto SHALL passare solo dallo stdin dei comandi,
mai dagli argomenti, dai log o dalla console; il percorso dell'identità `age` mai
dagli argomenti di `age`. Un file di identità leggibile dal gruppo o da altri
SHALL essere rifiutato. I percorsi di default fuori dal Mac SHALL essere generici e
configurabili, mai il percorso di una persona.

MISURA: `bun test scripts/lib/auth/secret-store.test.ts` verde.

#### Scenario: nome fuori elenco
- **GIVEN** un elenco consentito che non contiene `X`
- **WHEN** si fa `pack` di `X` o lo si legge
- **THEN** `pack` SHALL saltarlo e la lettura SHALL rispondere null, senza chiamare `security` per quel nome

#### Scenario: andata e ritorno con age
- **GIVEN** un valore di prova e un'identità sbloccata
- **WHEN** si fa `pack` e poi `unpack` con il vero binario `age`
- **THEN** il valore SHALL tornare uguale e il file cifrato SHALL non contenerne traccia

#### Scenario: identità non sbloccata
- **GIVEN** un deposito age senza identità sbloccata
- **THEN** `unpack` SHALL rispondere vuoto e `pack` SHALL rifiutare

### Requirement: MACHINE-07 — Il principale passa a un altro computer intero, a senso unico, senza perdere scritture

`bun run primary switch <macchina>` sul principale SHALL fermare i nuovi dispatch, aspettare le card e le chat in volo e parcheggiare in coda con una nota quelle ancora vive allo scadere dell'attesa. Poi SHALL alzare il recinto sulle scritture dei client, copiare il DB con `VACUUM INTO` e verificarlo con `PRAGMA integrity_check`, e spedire al nuovo principale il DB, la cartella di stato (token dei nodi, hash dei token modello, licenza e id di installazione) e i transcript JSONL della CLI delle sessioni dei topic. Il nuovo SHALL accettare solo dal dispositivo del suo canale, verificare hash, integrità e conteggi prima di accettare, e ripartire come principale a epoca+1. Il vecchio, solo dopo quella risposta, SHALL registrare il nuovo principale, mettere da parte il suo DB come `topics.db.prima-<epoca>` e respingere con `primary_moved` ogni scrittura dei client. Dallo snapshot al DB messo da parte il vecchio SHALL respingere ogni scrittura, accesso, nodi e WebSocket compresi. Il marcatore di ritiro SHALL stare su disco prima che il commit parta: un commit senza risposta, o un riavvio a metà, SHALL lasciare il vecchio recintato e secondario anche dopo il riavvio, finché `bun run primary reclaim` non lo riprende dopo il controllo dell'altro computer. Un rifiuto esplicito SHALL lasciare tutto com'era. Il pacchetto SHALL partire solo su https o su un tunnel verso 127.0.0.1, con i segreti 0600 in cartelle 0700, e il ricevente SHALL scrivere solo i file di un elenco chiuso. Due DB non si fondono mai.

MISURA: `bun test server/lib/primary-switch.test.ts server/lib/primary-switch-readonly.test.ts server/routes/nodes-primary.test.ts server/routes/primary-switch-trigger.test.ts server/services/task-dispatcher-remote-node-switch.test.ts` verde; `bun scripts/primary-switch-probe.ts --db <copia di un DB vero>` esce 0.

#### Scenario: passaggio con una scrittura durante il drain
- **GIVEN** un principale con una card che scrive un messaggio mentre il drain aspetta
- **WHEN** il passaggio finisce e il nuovo riparte
- **THEN** `tasks` e `topics` SHALL contare uguale e `messages` SHALL contare uno in più, e quel messaggio SHALL esserci

#### Scenario: scrittura sul vecchio dopo il passaggio
- **WHEN** un client scrive sul vecchio principale, prima o dopo il suo riavvio
- **THEN** la risposta SHALL essere 409 `primary_moved` con il nuovo principale e l'epoca

#### Scenario: commit accettato e risposta persa
- **GIVEN** un nuovo principale che accetta il commit e una risposta che non arriva al vecchio
- **WHEN** ripartono tutti e due
- **THEN** il nuovo SHALL essere il principale a epoca+1 e il vecchio SHALL essere secondario e respingere le scritture

#### Scenario: una sessione riprende sul nuovo
- **GIVEN** un topic con una sessione della CLI e il suo transcript
- **THEN** sul nuovo principale il transcript SHALL trovarsi per id con gli stessi byte

### Requirement: MACHINE-08 - A replica whose continuous copy died is named, with its cause

`bun scripts/replica-doctor.ts` SHALL read the replica of the database (its newest generation, snapshots and WAL segments) and the service log, and SHALL exit 1 when the continuous copy has stopped even though snapshots still arrive, naming the cause it recognises. A generation that stores encrypted segments SHALL NOT be judged broken for being encrypted: `lz4: bad magic number` on an encrypted generation SHALL be reported as a service that cannot decrypt its own replica (no age identity in the configuration it loaded). A healthy replica SHALL exit 0. The command SHALL only read: it never writes to the replica nor to the live database.

MISURA: `bun test scripts/lib/replica-health.test.ts` green.

#### Scenario: encrypted generation, service without identity
- **GIVEN** a generation whose segments start with the age header and a log repeating `cannot determine replica position: lz4: bad magic number`
- **THEN** the verdict SHALL be broken, and the cause SHALL name the missing age identity

### Requirement: MACHINE-30 - Where long runs executed is reported per machine, from a log

`bun scripts/test-placement-report.ts <runs.jsonl>` SHALL group the runs of the last N hours that lasted longer than the threshold by the machine name written in the log, busiest first, skipping malformed lines. It SHALL only read, and SHALL NOT know any machine name in advance.

MISURA: `bun test tests/unit/test-placement-report.test.ts` green.

#### Scenario: short, old and torn records
- **GIVEN** a log with runs on two machines, one too short, one too old and a torn last line
- **THEN** only the runs inside the window and above the threshold SHALL be counted

### Requirement: MACHINE-31 - One supervision loop opens one fault card per key, and the offload guard reads only executed text

The offload broker (`scripts/offload-broker.ts`) SHALL start and remove runners over ssh with the commands of the machine's `offload_config`, and its dead man's switch SHALL record a Topics notification when the heartbeat written by `scripts/maintainer.ts` is stale or missing.

`scripts/maintainer-core.ts` SHALL turn findings into actions: apply a safe cure, or open one fault card per key once the fault lasted the configured rounds and minutes, refresh it every 6 hours, and close it when the signal is green; a heartbeat older than the limit SHALL raise a card. `scripts/offload-strip.ts` SHALL keep only the text a shell executes (no quoted strings, comments or plain heredoc bodies; `bash -c`, `eval`, `$( )` and shell-fed heredocs stay). Neither SHALL know a machine, host or account in advance: signals and effects are supplied by the caller.

MISURA: `bun test tests/unit/maintainer-offload.test.ts` green.

#### Scenario: a fault lasts then recovers
- **GIVEN** a finding that persists two rounds
- **THEN** one card SHALL open on the second round, be refreshed after 6 hours and be resolved when the finding disappears

#### Scenario: an orphan runner worker is cured by restarting that runner
- **GIVEN** a runner that holds a worker on a job GitHub already closed and shows no open job there
- **WHEN** the finding `ci-orfano-<runner>` lasts two rounds
- **THEN** the loop SHALL emit a cure restarting only `ci-runner@<runner>` with a log line, and SHALL emit nothing while GitHub still lists an open job for it

### Requirement: MACHINE-32 - A node removes orphaned offload rounds, as its machines row declares

Each node SHALL, every 30 minutes, remove the job folders (`<repo>_<hash>`) directly under the `offload_root` of its own machines row that no live process names in its command line and that nothing changed in for `offload_orphan_after_min` minutes. With no root or no minutes declared the cleanup SHALL be off; folders that are not rounds are never touched. `PATCH /api/machines/:id` with `offloadRoot` and `offloadOrphanAfterMin` (at least 10) declares it, `offloadRoot: null` turns it off.

MISURA: `bun test server/lib/offload-orphans.test.ts` green.

#### Scenario: an idle round with no process is removed
- **GIVEN** a round older than the declared minutes and no process naming its path
- **THEN** the sweep SHALL remove it and leave young rounds, rounds in use and helper folders

### Requirement: MACHINE-33 - A card leaving the Mac takes the cloud first while its weekly quota allows, otherwise a free node before the cloud

When the weekly verdict of Jarvis' placement (`placement --cloud-quota`: an account under 90% of its week, read less than 2 h ago; read by `server/services/cloud-quota.ts`, threshold not duplicated) is `ok` and no provider hold applies, `pickOverflowMachine` SHALL choose the cloud first when it has room, a GitHub origin and a Claude model (decision of 14/12/2026, saving). A verdict `over` (over the threshold or a stale reading) SHALL keep the cloud out entirely. With no verdict (command missing or failed, unreadable output, cached answer older than 5 minutes) the order below SHALL hold unchanged, so a failed read never strands a card. «This Mac only» cards and boards, delegated cards, mirror cards and cards with uncommitted work SHALL stay where they are, whatever the verdict.

Without an `ok` verdict, `pickOverflowMachine` SHALL choose an online node with free room and no open breaker before the cloud. The cloud SHALL be chosen only when no node can take the card (full, offline, blocked, or excluded by the caller's narrowing, e.g. a card that needs the Mac bridge) and the cloud can run it (credit, GitHub origin, Claude model). Who may go where SHALL NOT change.

MISURA: `bun test server/services/dispatch-overflow.node-first.test.ts server/services/task-dispatcher-overflow-cloud-first.test.ts` green.

#### Scenario: cloud first with a fresh quota under the threshold
- **GIVEN** a normal card, the cloud with room and credit, the weekly verdict `ok`, and a free node
- **THEN** the card SHALL go to the cloud

#### Scenario: weekly quota over the threshold or stale
- **GIVEN** the weekly verdict `over`
- **THEN** the cloud SHALL NOT be chosen; a free node takes the card, otherwise it stays on the Mac

#### Scenario: free node and free cloud without a verdict
- **GIVEN** an online node and the cloud, both with room, and no weekly verdict
- **THEN** the card SHALL go to the node

#### Scenario: node full
- **GIVEN** the node at its slots and the cloud with room
- **THEN** the card SHALL go to the cloud

#### Scenario: this Mac over its CPU or memory budget
- **GIVEN** this Mac over its budget, a free cloud seat, one card that may leave and one «this Mac only»
- **THEN** the first SHALL start on the cloud, on a «Mac first» board too, and the second SHALL wait

#### Scenario: a cloud-only card
- **GIVEN** a card asking for a visual proof and a free node
- **THEN** the card SHALL go to the cloud

#### Scenario: a before/after that is not a picture
- **GIVEN** a card whose bar says «before/after» with no image word or viewport width near it
- **THEN** it SHALL NOT count as a visual proof; next to a screenshot, photo, visual or width (375, 390, 1440) it SHALL

#### Scenario: Linux node before the Windows PC
- **GIVEN** the Linux node and the Windows PC both online with room, in either store order
- **THEN** the card SHALL go to the Linux node (order: Linux first, then most free seats, then id; never the heartbeat order)
- **AND** the PC SHALL take it only when the Linux node is full, offline or blocked

#### Scenario: tool:ssh only on a machine that declares it
- **GIVEN** a card requiring `tool:ssh` and a PC with `ssh` on its PATH but no `TOPICS_DECLARED_TOOLS=ssh`
- **THEN** the PC SHALL NOT be a candidate: `ssh` is reported only when the machine declares it

#### Scenario: tool:ssh starts on the Mac when no node declares it
- **GIVEN** a card requiring `tool:ssh`, a free Mac with `ssh` on its PATH and no node declaring `ssh`
- **THEN** the Mac SHALL count `ssh` as declared by default (it holds the owner's keys) and MAY start the card
- **AND** a machine without `ssh` SHALL leave the card waiting with a readable reason naming the tool

### Requirement: MACHINE-34 - Every node is admitted on its measured RAM, the Windows PC included

`readAvailableMemoryMb` SHALL report the free memory on Windows too (`os.freemem()`, the kernel's available physical memory), so the Windows PC's `/api/version` carries `freeMemoryMb` and `effectiveSlots` admits it on the RAM it reports, like the Linux node (MACHINE-35). A platform with no reading SHALL still report nothing (never zero).

MISURA: `bun test server/lib/available-memory.test.ts` green.

#### Scenario: Windows reports its available memory
- **GIVEN** a Windows node whose `os.freemem()` is 12 GiB
- **THEN** the reading SHALL be 12288 MB

#### Scenario: no figure on Windows
- **GIVEN** `os.freemem()` throws or answers 0
- **THEN** the reading SHALL be null, and the node takes no new card (MACHINE-35)

### Requirement: MACHINE-35 - A node grows by a step on fresh RAM and CPU readings, and fails closed

Every node SHALL report its CPU busy percent in `/api/version` (`cpuBusyPercent`, from the core counters, since `os.loadavg()` is 0 on Windows). `effectiveSlots` SHALL give a node its running cards plus a step: `min(NODE_STEP_PER_READING (2) minus the cards already sent since the reading, the cards its free RAM over the 4 GB reserve can price at NODE_CARD_PRICE_MB (4 GB until the measured card weight reaches the nodes))`. The step SHALL be 0 when the RAM or the CPU reading is missing or older than two heartbeats (60 s), or when the CPU gate is closed. The gate SHALL close at 60% (the threshold `offload` applies to the PC) and reopen only under 50%. No declared figure SHALL lift a node above `NODE_SAFETY_CEILING` (50); declared 0 stays a drain.

The rule SHALL follow a capability the daemon declares, not its version: a daemon that sends `resourceReport: 1` in `/api/version` is always judged as above, so with no reading, or a stale one, it gets no new card. A daemon that does not declare it SHALL keep the seats main gave it before this requirement, and the board gauge SHALL say «daemon to update». The legacy branch SHALL be removed once every node declares the report.

MISURA: `bun test server/services/dispatch-overflow.cpu-brake.test.ts server/lib/cpu-busy.test.ts` green.

#### Scenario: no reading
- **GIVEN** a node whose daemon declares `resourceReport: 1`, with no CPU or no RAM reading, or one older than 60 s
- **THEN** it SHALL take no new card

#### Scenario: hysteresis
- **GIVEN** a node read at 61% and then at 59%
- **THEN** its gate SHALL stay closed until a reading under 50%

#### Scenario: restart
- **GIVEN** a primary just restarted (no gate state) and a first reading at 55%
- **THEN** the gate SHALL start closed

#### Scenario: same reading, two rounds
- **GIVEN** two dispatch rounds on the same reading
- **THEN** the second SHALL add no card past the 2 the reading opened

#### Scenario: stepped growth
- **GIVEN** a node under the threshold with plenty of RAM
- **THEN** it SHALL take at most 2 new cards per reading

#### Scenario: cap
- **GIVEN** a node that declares 80 seats
- **THEN** it SHALL never run more than 50

#### Scenario: old daemon
- **GIVEN** a node whose daemon does not declare `resourceReport`
- **THEN** it SHALL keep the seats main computed, and the gauge SHALL say the daemon needs an update

### Requirement: MACHINE-36 - The Mac's machine-wide memory line reads the measured card, not the 4 GB list floor

With no board in hand (the machine-wide verdict of the memory floor), `priceFor` SHALL price one more card at what cards measured on this machine across every board (`machineMeasuredGB`: the 90th percentile of the card trees of the last 24 hours, children included, with their check peaks, from the fifth card; a median would under-price half the cards), never under `reservationForRuntime` (1 GB native, the CLI peak with the CLI). Known lag: the growth of the server tree is split among the cards running together and becomes a vote only when a card ends, so the price follows a heavy card late; the fresh two-minute RAM reading of the floor is what corrects it meanwhile. Only while nothing is measured SHALL it fall back to the list (`estimatedAgentMemCost`, floor 4 GB). A board's own measure, a standard board without one, and a card flagged heavy SHALL keep their current prices. The native floor stays at 6 GB: on 11-13/12/2026, of 2 135 `[memsig]` minutes, sustained swap happened in 90% of the minutes with 3-4 GB held, 51% at 4-5, 8% at 5-6 and 0-1% from 6 GB up.

The votes SHALL survive a server restart: they are written to a file in the data directory, with each check peak folded into its vote. The idle baseline and the readings of turns in flight stay in memory. With no idle baseline (a restart with cards in flight, a queue never idle) the server tree weighs nothing, and a card whose own session peak was measured SHALL still vote with it; a card with neither is no vote. In that case the session peak SHALL count only from its third reading, and SHALL never lower the vote already saved for the same card.

MISURA: `bun test server/services/dispatch-card-price.test.ts server/services/dispatch-card-weight.test.ts` green.

#### Scenario: measured machine
- **GIVEN** nine cards measured at 0.5 GB and one at 6 GB, and no board in hand
- **THEN** the price SHALL be their 90th percentile (1.05 GB), not the median

#### Scenario: nothing measured yet
- **GIVEN** fewer than five measured cards in the last 24 hours
- **THEN** the price SHALL stay the list's

#### Scenario: the server restarts
- **GIVEN** a board measured from three cards, one of them with a check peak
- **WHEN** the server restarts
- **THEN** the board SHALL keep the same measured weight without waiting for new cards

#### Scenario: a queue that is never idle
- **GIVEN** no idle baseline and three cards whose session peaks were measured
- **WHEN** their turns end
- **THEN** the board SHALL be measured from those peaks

#### Scenario: a turn with no baseline does not cheapen a heavy card
- **GIVEN** three cards saved at 6 GB and no idle baseline
- **WHEN** each runs another turn whose session peak is 0.5 GB
- **THEN** the board SHALL still measure 6 GB

#### Scenario: one low reading after a restart
- **GIVEN** no idle baseline and cards whose sessions were read once, at 0.3 GB
- **WHEN** their turns end
- **THEN** they SHALL not vote, and the board SHALL keep the list price until they are read three times

### Requirement: MACHINE-45 - A card that names a coding runtime leaves the Mac only for a node that reports that runtime ready

A card whose model names a coding runtime other than the Claude defaults (`codex`, a `gpt-*` id, `jcode:`, `muse:`) SHALL be sent by the overflow, the reassignment and the wake probe only to a node whose last heartbeat reported that runtime ready (the `ready` providers of its `/api/providers/snapshot`). A node that reported no runtimes SHALL count as lacking it (fail closed). When no free machine has it, the card SHALL wait on this machine. A Claude card (no runtime, `claude-code:`, `topics:`, an alias or a `claude-*` id) SHALL overflow as before. A node's «X is unavailable. Connect it in Settings» refusal SHALL read as a verdict on that machine, like a missing model.

MISURA: `bun test server/services/task-dispatcher-overflow-runtime.test.ts` green.

#### Scenario: Codex card, node without Codex
- **GIVEN** the Mac under its floor, a card with model `codex` and a node that reports only `claude-code` ready
- **THEN** the card SHALL NOT be sent to the node and SHALL wait here

#### Scenario: Codex card, node with Codex
- **GIVEN** the same card and a node that reports `codex` ready
- **THEN** the card SHALL go to that node

#### Scenario: Claude card
- **GIVEN** the Mac under its floor, a card with model `sonnet` and a node that reports only `claude-code` ready
- **THEN** the card SHALL go to the node as before

### Requirement: MACHINE-50 - A card held on the cloud's pace brake leaves the cloud after a while

The overflow SHALL NOT pick the cloud while the cloud's pace brake is on (`pickOverflowMachine`, `cloudPaced`), except for cards whose priority passes the brake. A card already pinned on the cloud and held by the brake for longer than `TOPICS_CLOUD_PACE_RELEASE_MINUTES` (default 10, `0` = at once) SHALL lose its machine (`machine_id` and `overflowed_at` cleared), go back to the queue with a note on the card, and SHALL NOT be sent back to the cloud while the brake stays on.

MISURA: `bun test server/services/task-dispatcher-remote-node-wait.test.ts server/usage/cloud-pace.test.ts` green.

#### Scenario: held too long on the cloud
- **GIVEN** a card pinned on the cloud and held by the pace brake past the limit
- **THEN** it SHALL be in todo with no machine, a note on the card, and the cloud skipped for it

#### Scenario: held for less than the limit
- **GIVEN** the same card before the limit
- **THEN** it SHALL keep its machine and wait

### Requirement: MACHINE-51 - A run on a node cannot open a top-level card in the node's own database

A node's database is not the primary's board: a top-level card created there is born where nobody reads it. `create_task` from a run on a node (a session with a mirror bound to it) SHALL be refused with HTTP 409 and the code `node_run_cannot_create_card`, and nothing SHALL be written. The same refusal SHALL apply to the board route when an agent caller names the topic of a node run as `originTopicId` for a top-level card. Steps under the run's own card (`parent_task_id`) SHALL stay local. On the primary the card SHALL be created as always.

MISURA: `bun test server/routes/tasks.node-run-create.test.ts` green.

#### Scenario: a top-level card from a node run is refused
- **GIVEN** a session bound to a mirror card on a node
- **WHEN** it calls `create_task` for a top-level card
- **THEN** the answer SHALL be 409 `node_run_cannot_create_card` and the database SHALL be unchanged

#### Scenario: a step of the run's own card stays local
- **GIVEN** the same session
- **WHEN** it creates a step under its own card
- **THEN** the step SHALL be created in the node's database

#### Scenario: the primary creates the card as always
- **GIVEN** a session with no mirror bound to it
- **WHEN** it calls `create_task`
- **THEN** the card SHALL be created

### Requirement: MACHINE-52 - A card citing another card's attachments stays on the Mac that holds them

A card whose text names another card's attachments (an attachment word next to a card id) SHALL NOT be sent to a node or the cloud: those files live in the media folder of the Mac and a node never receives them. Declaring `requires` (even empty) SHALL free it.

MISURA: `bun test server/services/dispatch-overflow.cited-attachments.test.ts` green.

#### Scenario: a patch attached to another card
- **GIVEN** a card saying to apply the patch attached to another card id
- **THEN** it SHALL NOT be eligible for overflow

### Requirement: MACHINE-87 - A card running on another machine says what its agent is doing

The run report SHALL carry `doing` (the tool in progress, the last lines, the start of the turn) while the run is at work, cut as the local peek cuts it (3 lines of 240 characters). A paired node reads it from the card's own chat; Claude's cloud reads it from the session events. The delegated report SHALL NOT carry it. A report without it (an older node) SHALL change nothing.

The primary SHALL keep the last `doing` in memory with the run's slot, refilled by the next poll after a restart, and `GET /api/all-boards/tasks/:id/peek` SHALL answer with it, ahead of a chat left on the card by an earlier turn. It SHALL stop when the run ends, the card leaves the machine, or the node has missed 3 polls.

MISURA: `bun test server/providers/claude-cloud/node-doing.test.ts server/services/task-dispatcher-remote-node-doing.test.ts server/routes/nodes.alive-at.test.ts` green.

#### Scenario: a card at work on the cloud
- **GIVEN** a session with a tool call still without a result
- **WHEN** the person reads the card's peek
- **THEN** it SHALL name that tool, the agent's last lines and the start of the turn

