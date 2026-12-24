# Delta: machines — tray menu names who is primary and lets a person hand it over by hand

## ADDED Requirements

### Requirement: MACHINE-12 — The tray's "Nodo principale" submenu shows who commands and offers a hand-over with confirmation

The tray SHALL carry a "Nodo principale" submenu built from `GET /api/machines`: one row names
who is primary and since when (a plain duration, never a parsed date). A primary whose heartbeat
is older than the silence threshold SHALL show "non risponde da N minuti" together with a
"Prendi tu" action; a primary that is responding SHALL show neither. Only the machine that is
currently primary SHALL offer one "Passa a <machine>" row per other known machine, since handing
over is the primary's own act and the list of targets to send it to exists only there; choosing
one SHALL ask "Passa a <machine>?" before sending `POST /__daemon/primary-switch`. With no
primary chosen yet, or an empty/malformed machines reply, the submenu SHALL render no rows at
all.

MISURA: `cargo test --lib tray_primary` verde (`desktop-tauri/src-tauri/src/tray_menu_tests.rs`);
`bun test server/routes/machines.primary.test.ts` verde.

#### Scenario: the primary is answering
- **GIVEN** the primary's heartbeat is recent
- **THEN** its row SHALL show who it is and since when, with no silence warning

#### Scenario: the primary has gone silent
- **GIVEN** the primary's heartbeat is older than the silence threshold
- **THEN** its row SHALL show "non risponde da N minuti" and a "Prendi tu" action

#### Scenario: handing over asks first
- **GIVEN** this machine is the current primary
- **WHEN** a person picks another machine from "Passa a ..."
- **THEN** the tray SHALL ask "Passa a <machine>?" before calling `/__daemon/primary-switch`

#### Scenario: no choice, no row
- **GIVEN** `/api/machines` answers with no primary chosen, or an empty or malformed body
- **THEN** the submenu SHALL render no rows

<!-- Requisiti aggiunti il 29/11 dalla mappa «cosa gira solo sul Mac» (decisione di Attilio delle 22:30: un server Hetzner può fare da principale e, come nodo, oltre alle card ci deve poter girare tutto). Ognuno ha la sua traccia in tasks.md (T11-T19). -->

### Requirement: MACHINE-15 — La cartella di un progetto si risolve per macchina, e un turno non parte in una cartella che non c'è

Ogni progetto SHALL avere, per ogni macchina, il percorso in cui vive lì, oppure nessun
percorso. È un'impostazione per macchina con un default vuoto, che usa `projects.path` solo
sulla macchina che l'ha creato; mai un percorso scritto nel codice. Un turno di chat, un
sotto-agente o una card SHALL partire solo su una macchina dove la cartella del progetto si
risolve. Dove non si risolve, il turno NON SHALL partire in una cartella vuota né nella casa
dell'utente: SHALL dire su quali macchine vive il progetto e restare in attesa. Il principale
SHALL poter clonare un progetto git nel proprio percorso, con un'azione esplicita.

MISURA: `bun test server/lib/project-path-per-machine.test.ts` verde. Ci sono tre casi:
progetto risolto, progetto senza percorso su questa macchina, progetto git clonato. La
mutazione «turno nella casa dell'utente» SHALL fare rosso. Prova dal vivo: dal principale, un
turno nativo su un progetto vero scrive un file nella sua cartella.

#### Scenario: un progetto che vive solo sul Mac
- **GIVEN** un progetto con il percorso solo per il Mac, e il principale su un server
- **WHEN** parte un turno di chat su quel progetto
- **THEN** il turno NON SHALL partire sul server
- **AND** la chat SHALL dire «questo progetto vive su <macchina>» e aspettare quella macchina

#### Scenario: un progetto git clonato sul principale
- **GIVEN** un progetto git e il suo clone nel percorso del principale
- **WHEN** parte un turno sul principale
- **THEN** il turno SHALL leggere e scrivere i file del clone

### Requirement: MACHINE-16 — App e telefono raggiungono il principale da fuori rete, cifrati e autenticati

Quando il principale è un server senza porte aperte verso internet (Topics su `127.0.0.1`,
solo ssh in ingresso), l'app desktop e il telefono SHALL raggiungerlo da un punto di ingresso
configurabile nelle impostazioni, con TLS e con l'accoppiamento che i dispositivi usano già. La
porta dei turni NON SHALL essere esposta in chiaro. Un dispositivo iscritto alle notifiche
prima del passaggio SHALL riceverle dal nuovo principale senza iscriversi di nuovo: le chiavi
VAPID viaggiano con lo stato.

MISURA: `bun test server/lib/primary-ingress.test.ts` verde. Una richiesta senza token è
rifiutata (401) e il canale in chiaro non è accettato. Prova dal vivo: un telefono in 4G, fuori
dalla rete del Mac, si accoppia al principale, apre una chat e riceve un turno in streaming;
dopo il passaggio, un push di prova arriva a un dispositivo iscritto prima.

#### Scenario: telefono fuori rete
- **GIVEN** il principale su un server e il Mac spento
- **WHEN** il telefono, su una rete mobile, apre l'app
- **THEN** SHALL accoppiarsi al principale e ricevere i turni in streaming

#### Scenario: richiesta senza credenziali
- **WHEN** una richiesta senza token arriva al punto di ingresso
- **THEN** SHALL essere rifiutata con 401

### Requirement: MACHINE-17 — Il DB del principale ha una replica che non dipende dal Mac, e il ripristino esce integro

Il principale SHALL replicare il suo DB in continuo verso una destinazione che una macchina
Linux può leggere. La destinazione e la chiave stanno nelle impostazioni e nel deposito dei
segreti (MACHINE-06), mai in una cartella che esiste solo sul Mac. Dopo un passaggio la replica
del vecchio principale SHALL fermarsi e quella del nuovo SHALL partire. Un ripristino dalla
replica SHALL superare `PRAGMA integrity_check` prima di essere usato. Un ripristino che non lo
supera NON SHALL essere usato.

MISURA: `bun test server/lib/primary-replica-target.test.ts` verde. Una destinazione che esiste
solo sul Mac fa rosso, e la mutazione «la replica del vecchio continua» fa rosso. Prova dal vivo:
restore su una macchina pulita, con `integrity_check` ok e la perdita misurata in secondi.

#### Scenario: il server muore durante il viaggio
- **GIVEN** il principale su un server, con la replica attiva
- **WHEN** il server sparisce e un'altra macchina fa `primary claim`
- **THEN** il claim SHALL ripristinare dalla replica del server, non da quella del Mac

#### Scenario: ripristino rotto
- **GIVEN** una replica il cui ripristino non supera `integrity_check`
- **THEN** il claim SHALL fermarsi con il motivo, senza avviare un principale su quel DB

### Requirement: MACHINE-18 — Il principale si guarda e si aggiorna da solo, senza il Mac

Sul principale SHALL esserci un guardiano che controlla che il loop del server risponda e che
le unità attese siano attive. L'elenco delle unità sta nella configurazione, non nel codice.
Quando una cosa manca, SHALL avvisare sul canale del principale. Un commit scelto SHALL poter
andare in produzione sul principale con il riavvio che aspetta i turni, lo stesso meccanismo del
Mac (`restart-when-idle`). Mai un SIGKILL. Il servizio del principale SHALL girare sotto systemd
con `Restart=always` e `WatchdogSec`, e il segnale `WATCHDOG=1` SHALL partire da un timer
dell'event loop: un loop fermo oltre la soglia viene riavviato, non solo segnalato.

MISURA: `bun test server/lib/primary-watchdog.test.ts` verde. Un processo congelato produce un
avviso, e un'unità attesa mancante fa uscire il controllo non-zero. Prova dal vivo: un
aggiornamento a un commit di prova sul principale, con zero turni tagliati.

#### Scenario: server muto con il Mac chiuso
- **GIVEN** il principale su un server e il suo loop fermo da più di 2 minuti
- **THEN** il guardiano SHALL avvisare sul canale del principale entro 3 minuti

### Requirement: MACHINE-19 — Browser headless e lavori pesanti girano sul principale con un tetto, e i pesanti vanno a un nodo

Il principale SHALL avere installati i browser che i turni usano (Chromium e WebKit di
Playwright). Il server e i suoi figli SHALL girare sotto un tetto di memoria separato da quello
della CI. Una suite, una build o un browser lanciati da una chat SHALL andare a un nodo libero
quando ce n'è uno. Senza un nodo libero restano in coda con il motivo, senza saturare il
principale. La regola segue il ruolo di principale, non il nome di una macchina.

MISURA: `bun test server/lib/heavy-placement.test.ts` verde. Ci sono i casi «nodo libero → nodo»,
«nessun nodo → coda con motivo» e «principale sopra il tetto → non parte». Prova dal vivo: sul
principale un turno apre Chromium e WebKit e salva uno screenshot, e a fine turno non resta
nessun browser orfano.

#### Scenario: una chat lancia una suite
- **GIVEN** il principale su un server e un nodo libero
- **WHEN** una chat lancia una suite di test
- **THEN** la suite SHALL girare sul nodo e l'esito SHALL tornare alla chat

#### Scenario: un turno con browser sul principale
- **WHEN** un turno sul principale apre un browser headless
- **THEN** il browser SHALL partire, perché è installato, e SHALL chiudersi a fine turno

### Requirement: MACHINE-20 — Ogni macchina dichiara cosa sa fare, e un lavoro che chiede altro aspetta con il motivo

Ogni macchina SHALL dichiarare le sue capacità in `machines`: sistema (macOS, Linux, Windows),
strumenti e nomi dei segreti presenti, mai i valori. Una card, un lavoro programmato o uno
strumento SHALL poter dichiarare ciò che gli serve. Il dispatcher e il motore dei lavori SHALL
mandarli solo su una macchina che lo ha. Se nessuna lo ha, SHALL aspettare con il motivo
(«serve macOS: aspetta il Mac») invece di partire e fallire. Questa regola sostituisce la regex
sui testi (`MAC_ONLY_PATH`) per ciò che è dichiarato. Uno strumento solo macOS chiamato su Linux
SHALL rispondere con un errore leggibile, non andare in crash. Prima di un passaggio, un
controllo SHALL elencare i lavori del principale a cui manca un segreto o uno strumento.

MISURA: `bun test server/services/machine-capabilities.test.ts` verde. Una card con «serve
macOS» aspetta sul server, e la mutazione che la lascia partire fa rosso. Il controllo prima del
passaggio esce non-zero con un segreto mancante.

#### Scenario: una card che serve macOS con il Mac spento
- **GIVEN** il principale su un server, il Mac spento e una card che dichiara «serve macOS»
- **THEN** la card SHALL restare in coda con «serve macOS: aspetta il Mac»
- **AND** SHALL partire quando il Mac torna come nodo

#### Scenario: uno strumento fuori dalla lista fissa, dichiarato dalla macchina
- **GIVEN** una macchina con `TOPICS_DECLARED_TOOLS` che nomina uno strumento fuori dalla lista fissa, anche se il PATH del servizio non lo trova
- **AND** una card che dichiara `tool:<quel nome>`
- **THEN** la macchina SHALL riportare lo strumento e la card SHALL poter partire lì
- **AND** senza la dichiarazione la card SHALL restare in coda con il motivo che nomina lo strumento

#### Scenario: segreto mancante prima del passaggio
- **GIVEN** un lavoro del principale che dichiara un segreto assente dal deposito del server
- **WHEN** parte il controllo prima del passaggio
- **THEN** SHALL uscire non-zero con il nome del segreto e del lavoro

### Requirement: MACHINE-21 — Terminali e sessioni vive al cambio di principale: avviso, chiusura pulita, nuovi sul principale

Al drain di un passaggio, ogni terminale e ogni sessione viva aperti sul vecchio principale
SHALL ricevere un avviso. Poi SHALL chiudersi in modo pulito, oppure, quando la macchina resta
come nodo, restare legati a quella macchina. In entrambi i casi la app SHALL mostrare dove
vivono, e nessuno SHALL restare orfano senza una riga nella app. Dopo il passaggio un terminale
nuovo SHALL aprirsi sul principale.

MISURA: `bun test server/lib/pty-bridge-handover.test.ts` verde, insieme ai test esistenti di
pty-bridge. Prova dal vivo, durante il passaggio: un terminale aperto prima riceve l'avviso, e un
terminale aperto dopo risponde a `echo ok` dal principale.

#### Scenario: terminale aperto durante il passaggio
- **GIVEN** un terminale aperto sul Mac principale
- **WHEN** parte il drain di un passaggio
- **THEN** il terminale SHALL ricevere un avviso e SHALL chiudersi, oppure restare legato al Mac nodo, visibile nella app

### Requirement: MACHINE-22 — Il ritorno al Mac porta solo la differenza

Mentre il Mac è nodo, il principale SHALL pre-copiare verso di lui, in modo incrementale e
riprendibile, gli allegati e i transcript nuovi, con lo stesso confronto per hash del verso
Mac → server. Il pacchetto finale del ritorno SHALL portare solo ciò che è cambiato dopo
l'ultima pre-copia.

MISURA: `bun test server/lib/primary-switch-precopy.test.ts` verde: un allegato con lo stesso
hash non si rispedisce, uno diverso sì, e la mutazione che toglie il confronto fa rosso. Prova
dal vivo: il pacchetto del ritorno, dopo la pre-copia, pesa meno di 2 GB.

#### Scenario: ritorno dopo una settimana di viaggio
- **GIVEN** il Mac nodo acceso, che ha ricevuto le pre-copie
- **WHEN** parte il ritorno del principale al Mac
- **THEN** il pacchetto SHALL contenere solo gli allegati e i transcript nati dopo l'ultima pre-copia

### Requirement: MACHINE-23 — Una chat può girare su un nodo, come una card

Un turno di chat o un sotto-agente SHALL poter girare su un nodo quando lì vive la cartella del
suo progetto (MACHINE-15) e il nodo ha le capacità richieste (MACHINE-20). Il principale tiene
il discorso e lo stato, il nodo esegue, e il flusso del turno torna alla chat come per un turno
locale. Senza nodo adatto il turno resta sul principale. Questa regola sostituisce lo scenario
«una chat non va mai al nodo» di KANBAN-130 (change `cloud-nodes`), per decisione di Attilio del
29/11.

MISURA: `bun test server/services/chat-remote-turn.test.ts` verde. Il turno remoto rispecchia il
flusso e la fine, e un nodo che sparisce a metà lascia il turno chiuso con un motivo, mai
appeso. Spec-flow: scenario con video `videos/machines/MACHINE-23.webm`.

#### Scenario: chat su un progetto che vive sul nodo
- **GIVEN** un progetto che vive solo su un nodo
- **WHEN** parte un turno di chat
- **THEN** il turno SHALL girare sul nodo e lo streaming SHALL arrivare alla chat

#### Scenario: il nodo sparisce a metà turno
- **WHEN** il nodo non risponde più durante un turno remoto
- **THEN** il turno SHALL chiudersi con «il nodo non risponde», e la chat SHALL poter ripartire

<!-- Requisito aggiunto il 30/11: il passaggio di oggi (1cc597e2) aspetta questo requisito, decisione di Attilio del 30/11 sulla card 6fedb863. -->

### Requirement: MACHINE-24 — Il principale porta con sé solo l'insieme di lavoro

Il passaggio SHALL portare solo l'insieme di lavoro: il DB, sempre; i transcript delle sessioni
legate a un topic (MACHINE-07); i file d'istanza (token dei nodi, licenza, memoria, ...); e di
`media/` SHALL portare solo gli allegati che il DB cita (un messaggio, un commento, un kickoff o
un risultato di tool, anche nei blob zstd di `messages.blocks`, `messages.tool_calls` e
`message_tool_outputs.body`) più quelli modificati negli ultimi 3 giorni. Uploads,
context-files e views SHALL restare come oggi, walked whole. Memorie, tool, skill e hook non
viaggiano nel pacchetto: arrivano dal clone git di ogni macchina. Il resto di `media/` (cartelle
di lavoro degli agenti, render, cloni git) SHALL restare sulla macchina che lo ha. Una cartella
citata in prosa non è un riferimento a tutto il suo contenuto.

MISURA: `bun test server/lib/primary-switch-files.test.ts server/lib/primary-switch-files-citations.test.ts`
verde: un allegato citato entra, uno non citato e vecchio di 4 giorni non entra, uno non citato di
ieri entra; la mutazione che spedisce ogni allegato di `media/` fa rosso. `bun run
scripts/primary-working-set.ts` stampa la stessa lista usata dal pacchetto, per
`rsync --files-from`.

#### Scenario: un allegato citato viaggia, uno di lavoro no
- **GIVEN** un allegato che un messaggio cita e un file di lavoro di un agente vecchio di una settimana nella stessa cartella `media/`
- **WHEN** parte il passaggio del principale
- **THEN** il pacchetto SHALL contenere l'allegato citato e SHALL non contenere il file di lavoro

#### Scenario: un'immagine vecchia e non copiata si vede, non si rompe
- **GIVEN** un'immagine di una chat vecchia che il passaggio non ha portato perché non citata e non recente
- **WHEN** una chat la riapre dopo il passaggio
- **THEN** la vista SHALL mostrare «sta su <macchina>» con il percorso, mai un'immagine rotta senza spiegazione (traccia T20, non per il passaggio di oggi)

<!-- Aggiunti il 14/12 (studio-2026-12.md): il principale sta fisso sul server; il giro del governor non legge un'altra macchina; l'attesa al boot non aspetta nodi che dormono. -->

### Requirement: MACHINE-25 — Il governor misura solo la macchina dove gira, e il carico degli altri arriva dai loro rapporti

Il giro periodico del dispatcher (`boot/governor.ts`) SHALL leggere processi, memoria e CPU solo
della macchina su cui gira il principale. Il carico di ogni altra macchina, Mac compreso, SHALL
arrivare dal suo rapporto risorse (`resourceReport`), come per i nodi di oggi.

MISURA: `bun test server/boot/governor.test.ts` verde (file nuovo). Mutazione: rimettere la lettura
di `ps` locale come carico del Mac fa rosso il test. Dal vivo sul server: sotto 1 blocco del loop
all'ora oltre 2 s per 24 ore con la CI accesa (righe `[LAG]`).

#### Scenario: il Mac è un nodo spento
- **GIVEN** il principale sul server e il Mac spento
- **WHEN** il giro del governor gira
- **THEN** SHALL decidere sui posti del server e dei nodi vivi, senza aspettare letture del Mac, e nessuna lettura sincrona del giro SHALL tenere il loop oltre 100 ms

#### Scenario: un nodo smette di mandare il rapporto
- **GIVEN** un nodo il cui rapporto risorse è più vecchio della soglia
- **THEN** il governor SHALL trattarlo come pieno, e non come libero

### Requirement: MACHINE-26 — Il principale tiene una lease su R2 contata sul proprio tempo trascorso, e un riavvio non aspetta i nodi che dormono

Chi è principale SHALL deciderlo un solo oggetto su R2, scritto solo con `If-Match` sull'ETag
letto: `{epoch, machineId, state}`. La lease dura 5 minuti, con 15 s di margine, e nessuna
macchina SHALL confrontare orari con un'altra. Il tempo trascorso dall'ultimo rinnovo riuscito
SHALL essere il massimo fra due misure locali: un orologio che conta la sospensione
(`CLOCK_BOOTTIME` su Linux, `mach_continuous_time` su macOS) e l'orologio di sistema. Il PC
Windows non fa mai da principale né `claim`, e non legge né scrive la lease. Prima di ogni effetto
(scrittura nel DB, invio, cron, scrittura su R2, chiamata a un nodo) SHALL rileggere quel conto,
mai un valore in cache. Un invio SHALL seguire quest'ordine: riga «in invio» nel DB, poi lettura
su R2 che conferma ETag ed epoca, poi invio subito; un cron SHALL confermare ETag ed epoca su R2
subito prima di partire. Rischio accettato: una pausa della VM decisa dall'host fra la lettura su
R2 e l'invio, se la replica non ha ancora spedito la riga «in invio» e un'altra macchina fa
`claim` da quella replica, può produrre un doppione; su Discord lo deduplica il `nonce`.

MISURA: `bun test server/lib/primary-lease.test.ts` verde (file nuovo, R2 e orologi finti), un
caso per scenario. Mutazioni: `isPrimary()` dalla cache fa rosso SIGSTOP/SIGCONT; contare il solo
`CLOCK_MONOTONIC` fa rosso «VM in pausa»; togliere il tetto della fermata fa rosso «R2 lento»; togliere la ripresa dopo «dimesso» fa rosso «R2 lento, Mac spento, R2 torna»; togliere la lettura su R2 prima dell'invio fa rosso «pausa della VM dall'host».

#### Scenario: riavvio del server con il Mac spento
- **GIVEN** il principale sul server, con il Mac e il PC accoppiati e spenti, e R2 raggiungibile
- **WHEN** il server riparte (watchdog, aggiornamento, OOM)
- **THEN** SHALL rinnovare la lease con `If-Match` e scrivere entro 5 s, senza aspettare i nodi

#### Scenario: orologi sfasati di 10 secondi
- **GIVEN** l'orologio di sistema del Mac avanti di 10 s rispetto al server
- **WHEN** il Mac fa `primary claim`
- **THEN** SHALL aspettare lo stesso ETag fermo per lease più margine sul proprio tempo trascorso, e il server SHALL aver smesso di agire prima che il Mac inizi
- **AND** chi fa `claim` SHALL contare l'ETag fermo da quando la sua lettura ha risposto, non da quando è partita, e SHALL aspettare che lease più margine siano passati su tutti e due i suoi orologi (quello che conta la sospensione e quello di sistema); se i due divergono di oltre 5 s, SHALL ripartire da capo
- **AND** la stessa regola SHALL valere per il principale dimesso che riprende da solo e per quello che riprende un passaggio fermo: la finestra passata su tutti e due gli orologi, non sul solo massimo

#### Scenario: sospensione del guest oltre la lease
- **GIVEN** il sistema del principale sospeso per 10 minuti, mentre `CLOCK_MONOTONIC` non avanza
- **WHEN** riprende
- **THEN** il tempo trascorso SHALL risultare almeno 10 minuti, e se l'orologio di sistema e quello che conta la sospensione divergono di oltre 5 s la lease SHALL valere scaduta finché un rinnovo con `If-Match` non riesce; nessun effetto SHALL partire prima

#### Scenario: pausa della VM dall'host
- **GIVEN** l'host che mette in pausa la VM del principale oltre la lease, così nel guest non avanzano né `CLOCK_BOOTTIME` né l'orologio di sistema finché chrony non li corregge, e intanto un'altra macchina fa `claim`
- **WHEN** la VM riprende
- **THEN** il primo invio e il primo cron SHALL leggere R2, trovare un ETag o un'epoca diversi e non partire, e il server SHALL ritirarsi

#### Scenario: il server fermato torna dopo un claim
- **GIVEN** il server fermato con SIGSTOP oltre la lease, e il Mac che ha fatto `primary claim` all'epoca N+1
- **WHEN** il server riceve SIGCONT
- **THEN** il primo effetto SHALL trovare la lease scaduta e non partire, e al primo rinnovo fallito il server SHALL ritirarsi

#### Scenario: un effetto lento non sfora la lease
- **GIVEN** il principale con la lease valida
- **THEN** ogni effetto asincrono (invio, scrittura su R2, chiamata a un nodo) SHALL avere un timeout più corto del margine di 15 s, e le scritture nel DB, sincrone con `bun:sqlite`, SHALL essere transazioni corte senza timeout; un invio su WhatsApp o Discord SHALL partire solo con almeno 30 s di lease residua

#### Scenario: un invio scaduto non parte due volte
- **GIVEN** un invio che ha superato il timeout dopo che il messaggio è stato consegnato, e poi un cambio di principale
- **THEN** l'invio SHALL essere stato scritto nel DB con il suo id e lo stato «in invio» prima di partire, SHALL restare «esito incerto» e non SHALL essere ripetuto da nessuno, nemmeno dal nuovo principale; SHALL comparire come avviso da rivedere, e dove il canale accetta una chiave di idempotenza (Discord `nonce` con `enforce_nonce`) SHALL usarla

#### Scenario: R2 muto all'avvio
- **GIVEN** R2 irraggiungibile all'avvio del server
- **THEN** il server SHALL non scrivere da solo: ritenta con backoff, manda un allarme sul canale e mostra «Scrivi comunque», che avvisa del rischio e si usa solo a mano

#### Scenario: R2 lento per il server
- **GIVEN** il server i cui rinnovi a volte riescono e a volte no
- **THEN** dopo 2 rinnovi falliti di fila SHALL partire un allarme; se in una finestra di lease più margine il server ha avuto la lease valida per meno della metà del tempo, SHALL smettere di rinnovare e provare a scrivere `state: "dimesso"`, che è solo informativo: il `claim` dipende dall'ETag fermo, che resta fermo anche se quella scrittura fallisce. Uscita a mano scritta nell'allarme: fermare il servizio sul server, poi `bun run primary claim --force` su un'altra macchina

#### Scenario: R2 lento, Mac spento, R2 torna
- **GIVEN** il server dimesso per R2 lento, e nessuna macchina che fa `claim` perché il Mac è spento
- **WHEN** R2 risponde bene di fila per lease più margine, cioè ogni lettura e ogni scrittura condizionale in quella finestra completa sotto il timeout, senza eccezioni
- **THEN** il server SHALL riprendere da solo scrivendo l'epoca N+1 con `If-Match` sull'ultimo ETag che ha visto, solo se nessuno l'ha cambiato nel frattempo; se l'ETag è cambiato SHALL restare ritirato. L'altalena la ferma `If-Match`

#### Scenario: claim avvenuto mentre R2 era muto per il server
- **GIVEN** il server isolato da R2 ma vivo, e il Mac che fa `primary claim` dopo lease più margine
- **THEN** il server SHALL aver già smesso di agire alla scadenza della lease, e al ritorno di R2 SHALL trovare l'epoca N+1 e ritirarsi

#### Scenario: passaggio o claim che si interrompe a metà
- **GIVEN** `primary switch` o `primary claim` ha scritto `{epoch: N+1, state: "in_corso"}`
- **THEN** chi fa il passaggio SHALL rinnovare `in_corso` con `If-Match` mentre ripristina il DB, e SHALL non scrivere nulla nel DB prima di `"fatto"`
- **AND** se lo stesso ETag di `in_corso` resta fermo per lease più margine, contati sul tempo trascorso di chi osserva, il principale dell'epoca N SHALL poter riprendere con `If-Match`, con un solo DB valido

#### Scenario: due claim insieme
- **WHEN** due macchine fanno `primary claim` sullo stesso ETag
- **THEN** SHALL vincerne una sola, e l'altra SHALL fermarsi senza toccare il DB

#### Scenario: canali e cron
- **GIVEN** jarvis-channels e il motore dei cron su una macchina senza lease valida
- **THEN** SHALL non aprire il dispositivo WhatsApp, non rispondere su Discord e non eseguire cron con `host: principale`

#### Scenario: due processi della stessa macchina
- **GIVEN** due processi con lo stesso `machineId` (un server di prova su una copia del DB), uno dei quali tiene la lease
- **WHEN** l'altro parte, o scrive l'oggetto
- **THEN** l'oggetto SHALL portare il `nonce` del processo che l'ha scritto, «è mio» SHALL valere solo per macchina e `nonce` insieme, e al più uno dei due SHALL essere principale
- **AND** un riavvio dello stesso server (stessa cartella dati, processo precedente terminato) SHALL riprendere la propria lease subito, senza aspettare la finestra

#### Scenario: una sola fonte del ruolo
- **GIVEN** la lease configurata e scaduta
- **THEN** ogni punto che decide «sono il principale» (dispatcher, card programmate, riassunti, hub, pulizie, intestazioni verso i nodi, ritiro su risposta di un nodo, `primary switch`, `reclaim` e `claim`) SHALL leggere solo `getPrimaryRole().isPrimary()` e non agire
- **AND** `primary switch` e `reclaim` SHALL rifiutare finché il passaggio programmato non scrive la lease, e `primary claim` SHALL passare dalla lease (attesa dell'ETag fermo, `in_corso`, `fatto` solo dopo il ripristino)
- **AND** un controllo statico SHALL fallire se compare una nuova lettura del ruolo fuori da `getPrimaryRole()`

### Requirement: MACHINE-27 — Una copia del DB non agisce fuori: la ripresa dei turni solo dal principale con la lease, e un interruttore di quiete per le prove

La ripresa automatica dei turni interrotti (all'avvio e nel giro ogni 5 minuti) SHALL partire
solo se questo processo è il principale con la lease valida; senza lease configurata SHALL
restare com'era. Il principale che prende la lease dopo l'avvio SHALL riprendere entro il giro
anticipato (20 s), non al giro dei 5 minuti. Con `TOPICS_QUIET=1` il server SHALL partire, servire
le API e scrivere il proprio DB, e SHALL NOT avviare niente verso l'esterno: ripresa dei turni,
sveglie delle chat, dispatcher, card programmate, canali e notifiche, replica, lease, relay e
tunnel, chiamate ai nodi, a GitHub e ai provider, controllo e reinvio delle mail interrotte a metà
invio, né le pulizie che scrivono su disco fuori dalla
propria cartella dati (GC dei worktree e dei checkout delle chat native, spazzate d'avvio dei
checkout `_scratch` e `node-checks`, la cui radice può venire da `app_settings.worktree_root`,
potatura dei ref di consegna e di land-carry nei repo dei progetti, giri orfani dell'offload: i
percorsi stanno nel DB copiato e sono quelli del principale vero sulla stessa macchina). Ogni avvio di questo tipo SHALL passare da
`quietSkip()` (`server/lib/quiet-mode.ts`), e un interruttore che esiste già per uno di essi
SHALL restare valido accanto a quello di quiete.

MISURA: `bun test server/lib/resume-quiet-copy.test.ts` (lease configurata e non tenuta,
quiete: 0 chiamate al router e 0 righe nuove; senza lease e da principale con la lease: riprende)
e `bun test tests/integration/quiet-copy-boot.test.ts` (il server vero avviato su una copia con un
turno interrotto: in quiete 0 richieste verso host non locali e 0 avvii di CLI di agenti, righe di
`messages` invariate; un worktree scaduto, i checkout `_scratch/land` e `_scratch/node-checks`
registrati sotto la radice scritta nel DB, un ref di consegna e uno di land-carry scaduti e un giro
orfano dell'offload restano tutti, mentre senza quiete la stessa copia li toglie come prima).
Mutazioni: togliere il controllo della quiete o quello della lease in `resumeRefusal`, o la lettura
di `mayResume` nel giro, o la quiete da una qualsiasi di quelle pulizie (`server/boot/delivery-audit.ts`,
`server/boot/tasks-router.ts`, `server/boot/heartbeat.ts`), fa rosso il test.

#### Scenario: una copia avviata in quiete su un'altra macchina
- **GIVEN** una copia del DB vero con turni interrotti, avviata con `TOPICS_QUIET=1`
- **WHEN** il server parte
- **THEN** SHALL rispondere alle API e SHALL fare 0 chiamate ai provider e 0 richieste verso host non locali, senza scrivere righe nuove in `messages`

#### Scenario: una copia avviata in quiete sulla stessa macchina del principale
- **GIVEN** una copia del DB che registra un worktree chiuso, pulito e già su main, nomina una radice dei worktree con checkout `_scratch` registrati, una card chiusa da mesi col suo ref di consegna e una radice dell'offload con un giro fermo: cartelle e repo sono quelli del principale vero
- **WHEN** il server parte con `TOPICS_QUIET=1` e passa il momento delle prime passate delle pulizie
- **THEN** cartelle, registrazioni nel repo, ref e riga del worktree SHALL restare invariati; senza quiete la stessa copia SHALL toglierli come prima

#### Scenario: una copia avviata senza la lease
- **GIVEN** la lease configurata e tenuta da un'altra macchina (o non raggiungibile)
- **WHEN** il server parte con turni interrotti
- **THEN** SHALL NOT rimandarli, né svegliare le chat, né fare l'autocontrollo giornaliero o il triage del backlog (consumano token e scrivono): nessuna POST ai provider; quando la lease diventa sua SHALL avviarli come prima
- **AND** come eccezione esplicita il riscaldamento dei provider (`GET /v1/models`, heartbeat → snapshot) SHALL restare permesso a un secondario: è una lettura senza costo né effetti e tiene veloce il passaggio a principale; in quiete resta spento come il resto
