# system-status Specification

## Purpose
TBD - created by archiving change complete-spec-coverage. Update Purpose after archive.
## Requirements
### Requirement: SYSTEM-01 — Health Monitoring

The system SHALL provide a system status panel in the sidebar that displays gateway connectivity status with latency, server uptime, memory usage with heap details, cron job counts, active WebSocket and stream connections, topic counts, periodic auto-refresh, and a server restart capability with double-click confirmation.

#### Scenario: System status panel displays gateway online status
- **GIVEN** the system status panel is visible in the sidebar
- **WHEN** the gateway health check returns status "online"
- **THEN** a green status dot SHALL appear next to the "Gateway" label
- **AND** the value SHALL display "Online" with the latency in milliseconds

#### Scenario: Gateway timeout status displays with warning color
- **GIVEN** the system status panel is polling for status
- **WHEN** the gateway health check returns status "timeout"
- **THEN** a yellow status dot SHALL appear next to the "Gateway" label
- **AND** the value SHALL display "Timeout"

#### Scenario: Gateway connection refused status displays with error color
- **GIVEN** the system status panel is polling for status
- **WHEN** the gateway health check returns status "connection_refused"
- **THEN** a red status dot SHALL appear next to the "Gateway" label
- **AND** the value SHALL display "Refused"

#### Scenario: Gateway server error status displays correctly
- **GIVEN** the system status panel is polling for status
- **WHEN** the gateway health check returns status "server_error"
- **THEN** a red status dot SHALL appear next to the "Gateway" label
- **AND** the value SHALL display "Server Error"

#### Scenario: Gateway auth error status displays correctly
- **GIVEN** the system status panel is polling for status
- **WHEN** the gateway health check returns status "auth_error"
- **THEN** a red status dot SHALL appear next to the "Gateway" label
- **AND** the value SHALL display "Auth Error"

#### Scenario: Server uptime displays in human-readable format
- **GIVEN** the system status panel has received status data
- **WHEN** the server reports its uptimeMs value
- **THEN** the "Server" row SHALL display the uptime formatted as seconds, minutes, hours, or days (e.g., "2h 15m", "3d 4h")
- **AND** a green status dot SHALL appear next to the Server label

#### Scenario: Memory usage displays with heap details
- **GIVEN** the system status panel has received status data
- **WHEN** the server reports memoryMB, heapUsedMB, and heapTotalMB values
- **THEN** the "Memory" row SHALL display total memory (e.g., "128 MB")
- **AND** the detail text SHALL show heap breakdown (e.g., "heap: 64/128 MB")

#### Scenario: Memory row shows warning when usage exceeds 512 MB
- **GIVEN** the system status panel has received status data
- **WHEN** the server memoryMB exceeds 512
- **THEN** the Memory row status dot SHALL be yellow instead of green

#### Scenario: Cron jobs count displays enabled out of total
- **GIVEN** the system status panel has received status data
- **WHEN** the server reports cronJobs.enabled and cronJobs.total counts
- **THEN** the "Cron Jobs" row SHALL display "N/M" (enabled/total)
- **AND** if a nextRun timestamp exists, it SHALL be shown as a relative time

#### Scenario: Cron jobs row shows warning when no jobs exist
- **GIVEN** the system status panel has received status data
- **WHEN** the cronJobs.total is 0
- **THEN** the Cron Jobs row status dot SHALL be yellow

#### Scenario: Connection metrics display WebSocket clients, streams, and topics
- **GIVEN** the system status panel has received status data
- **WHEN** the connections section renders
- **THEN** the panel SHALL display the number of WebSocket clients (WS), active streams (Streams), and active topics (Topics)
- **AND** the Streams count SHALL be highlighted in primary color when greater than 0

#### Scenario: Panel auto-refreshes every 30 seconds
- **GIVEN** the system status panel is mounted and enabled
- **WHEN** 30 seconds elapse since the last status fetch
- **THEN** the system SHALL automatically poll for updated status data

#### Scenario: User manually refreshes system status
- **GIVEN** the system status panel is visible
- **WHEN** the user clicks the Refresh button
- **THEN** the system SHALL fetch the latest status immediately
- **AND** the button SHALL display the time since last check (e.g., "5s ago", "2m ago")

#### Scenario: User initiates server restart with first click
- **GIVEN** the system status panel is visible
- **WHEN** the user clicks the Restart button for the first time
- **THEN** the button SHALL change to a confirmation state displaying "Sei sicuro?" in red
- **AND** the confirmation state SHALL auto-dismiss after 3 seconds if not confirmed

#### Scenario: User confirms server restart with second click
- **GIVEN** the Restart button is in the confirmation state
- **WHEN** the user clicks the button a second time within 3 seconds
- **THEN** the system SHALL call the restart API
- **AND** the button SHALL display a spinning icon with "Riavvio..." text
- **AND** the status SHALL refresh after 3 seconds

#### Scenario: Restart confirmation auto-dismisses after timeout
- **GIVEN** the Restart button is in the confirmation state
- **WHEN** 3 seconds elapse without a second click
- **THEN** the button SHALL revert to its normal "Riavvia" state

#### Scenario: Error state displays when status fetch fails with no cached data
- **GIVEN** the system status panel has no previously cached status
- **WHEN** the status fetch request fails
- **THEN** the panel SHALL display an error message in red text

#### Scenario: Panel does not fetch when disabled
- **GIVEN** the system status panel is rendered with enabled prop set to false
- **WHEN** the component mounts
- **THEN** the system SHALL NOT poll for system status
- **AND** the auto-refresh interval SHALL NOT be started

#### Scenario: Gateway latency displays in human-readable format
- **GIVEN** the gateway is online
- **WHEN** the latency is reported
- **THEN** latency below 1ms SHALL display as "<1ms"
- **AND** latency at or above 1ms SHALL display as the rounded value with "ms" suffix


### Requirement: SYSTEM-LOG-01 — Ogni esito di uno stream ha la sua riga, e il registro non cresce per sempre

Il registro di attività SHALL scrivere una riga per ogni esito di uno stream, e
gli esiti SHALL restare DISTINTI con la propria gravità: una scadenza morbida è
un avviso, una scadenza dura e un errore sono errori, un completamento, un
annullamento e un recupero sono informazioni. Collassarli rende il registro
inutile proprio quando serve — cioè quando si cerca perché un turno è finito
come è finito.

Un completamento SHALL portare con sé il CONSUMO, e un errore il proprio
DETTAGLIO: una riga che dice solo «errore» costringe a cercare altrove ciò che
si sapeva al momento in cui è stata scritta.

I campi opzionali assenti SHALL cadere su valori puliti, senza righe a metà.

La tabella SHALL essere LIMITATA a un tetto di righe: un registro che cresce per
sempre è la stessa perdita di memoria di quello che nessuno cancella, solo più
lenta.

#### Scenario: una scadenza morbida e una dura
- **GIVEN** i due esiti
- **THEN** SHALL essere scritti con gravità diverse

#### Scenario: oltre il tetto
- **GIVEN** più righe del tetto
- **THEN** la tabella SHALL restare al tetto

### Requirement: HTTP-LOG-01 — An API request leaves one log line, on completion, with time, status and duration

The server log SHALL write ONE line per API request, when the response is
known and not at request start, carrying an ISO timestamp, the method, the
path, the status and the duration in milliseconds. A 4xx and a 5xx SHALL be
told apart at a glance from a 2xx by their mark.

The routes a client hits on a clock rather than on a user (the viewer count
of a browser context, the presence beat, the Claude hooks) SHALL stay quiet
while they succeed fast, and SHALL still print when they fail (status 400 or
more) or drag (duration over `SLOW_MS`); exactly `SLOW_MS` is not over. They
SHALL NOT be sampled: a 2xx logged one time in ten would look like a request
that happened one time in ten. Every other API route SHALL always write its
line, even a 200 in 1ms.

> **Why.** The log had a START line per request (no time, no outcome, no
> duration) and a completion line for 404s only; 44% of those lines were the
> 2s viewer poll (7,662 of 17,335 on a 20,000-line tail), and they buried the
> lines that matter.

#### Scenario: a normal route
- **GIVEN** `GET /api/topics` answered 200 in 12ms
- **THEN** one line is written, on completion, with the ISO time and `GET /api/topics 200 12ms`

#### Scenario: a route on a clock
- **GIVEN** `GET /api/browsers/:id/viewers` answered 200 in 5ms
- **THEN** no line is written
- **AND** the same route answering 404, or taking longer than `SLOW_MS`, writes its line

### Requirement: SYSTEM-03 — Le sonde restituiscono codici, la vista segue la lingua scelta

`GET /api/system/health` SHALL restituire stato, codice del motivo e parametri. Il server e
`shared/` NON SHALL comporre frasi visibili alla persona. Il pannello e `/health` SHALL
comporre nome, motivo e azione dal catalogo della lingua scelta; il messaggio grezzo
dell'errore SHALL restare intatto come dato. La rotta SHALL esporre server, bridge PTY,
ai-bridge, motori browser, relay, watcher, CLI Claude e database. Le sonde SHALL essere
economiche, isolate entro un tetto di tempo e senza avviare modelli o processi.

Il controllo del login Claude SHALL cercare prima gli attributi della voce `Claude
Code-credentials` nel Portachiavi senza richiederne il segreto, poi il file credenziali.
Il risultato SHALL essere memorizzato per 10 minuti e aggiornato fuori dalla richiesta.
Una CLI assente SHALL risultare `off`; un login assente SHALL risultare `error`.

La sonda dei motori browser SHALL riportare l'ultimo avvio fallito con messaggio e ora.
Se nessun motore è stato avviato, SHALL risultare `off`. I timeout SHALL essere distinti
per tipo d'errore, senza confrontare il testo del messaggio. Gli errori del watcher SHALL
restare associati al progetto che li ha causati.

#### Scenario: le viste mostrano lo stesso roster
- **GIVEN** `/api/system/health` restituisce tutti i sottosistemi
- **WHEN** il pannello laterale o `/health` mostra la lista
- **THEN** entrambi mostrano lo stesso roster con stato, motivo e azione

#### Scenario: una sonda scade mentre le altre terminano
- **GIVEN** una sonda supera il proprio limite
- **WHEN** le altre sonde completano
- **THEN** la voce ha `state: warn` e `reason: timeout`
- **AND** le altre voci vengono comunque restituite

#### Scenario: sottosistema non configurato
- **GIVEN** un sottosistema non è configurato
- **WHEN** la rotta di health risponde
- **THEN** la voce ha `state: off` con motivo traducibile

#### Scenario: l'inglese è selezionato
- **GIVEN** la health contiene un errore con un codice e un messaggio grezzo
- **WHEN** il pannello o `/health` lo mostra in inglese
- **THEN** nomi, osservazioni e azioni sono in inglese
- **AND** il messaggio grezzo conserva il testo originale

#### Scenario: il login Claude è nel Portachiavi
- **GIVEN** la voce `Claude Code-credentials` esiste
- **WHEN** la health viene letta due volte entro 10 minuti
- **THEN** entrambe le letture riportano `ok` con fonte Portachiavi
- **AND** `security` viene chiamato una volta senza chiedere il segreto

#### Scenario: un motore browser fallisce all'avvio
- **GIVEN** l'avvio del motore fallisce con un errore grezzo
- **WHEN** la health viene letta
- **THEN** la voce riporta `error`, il messaggio e l'ora dell'avvio

#### Scenario: un progetto watcher fallisce e un altro riparte
- **GIVEN** il watcher del progetto A è in errore
- **WHEN** il watcher del progetto B parte correttamente
- **THEN** la health conserva l'errore di A e nomina il suo percorso

### Requirement: SYSTEM-DISK-01 — La cartella dati ha un tetto rispetto al database vivo, e i registri scadono

La cartella dati SHALL restare entro un multiplo configurabile del database vivo
(default 3 volte): ciò che ci cresce accanto (registri, copie, cache) non può
pesare venti volte il dato che serve. Un controllo SHALL misurare ogni
sottocartella e diventare ROSSO quando il rapporto totale o il tetto di una
singola cartella sfora, nominando la cartella.

I file di registro SHALL avere una scadenza generica e configurabile (default 14
giorni), oltre la quale si potano; nessun percorso di una persona nel codice. Il
controllo non cancella mai dati dell'utente né tocca il database vivo.

#### Scenario: rapporto oltre il tetto
- **GIVEN** una cartella dati più grande di 3 volte il database vivo
- **THEN** il controllo SHALL essere rosso e nominare le cartelle più pesanti

#### Scenario: registro scaduto
- **GIVEN** un file di registro più vecchio della scadenza
- **THEN** SHALL essere fra quelli da potare, e uno più recente no

### Requirement: SYSTEM-DISK-02 — Gli allegati inutili vanno nel Cestino da soli, con una regola spenta di default

La cartella degli allegati SHALL avere una regola di conservazione generica,
spenta finché la persona non la accende, senza percorsi o nomi cablati. Con la
regola accesa, un job periodico SHALL spostare nel Cestino (mai cancellare per
sempre) le cartelle `.git` e `node_modules`, i doppioni con lo stesso hash, i
video e le prove oltre la scadenza. NON SHALL uscire mai: i file caricati da una
persona, quelli citati da una chat fissata o da una card aperta, e tutto ciò che
non è immagine o video. Un'anteprima SHALL mostrare cosa uscirebbe prima che
esca, e un file uscito SHALL rispondere «allegato tolto dalla pulizia» con la
data, non un'immagine rotta.

#### Scenario: cartella finta
- **GIVEN** una cartella con prove vecchie, file di una persona, una consegna e un doppione
- **THEN** SHALL uscire solo ciò che la regola dichiara inutile, e il file della persona resta

### Requirement: SYSTEM-DISK-03 — Le cartelle temporanee che si rigenerano vengono tolte da sole, con una regola spenta di default

Il server SHALL avere una regola generica per le cartelle temporanee, spenta finché
la persona non la accende, senza percorsi cablati. Con la regola accesa, un giro
periodico sul primario SHALL togliere solo le cartelle figlie dirette di una cartella
elencata il cui nome inizia con un prefisso elencato, il cui file più recente è più
vecchio della soglia e che nessun processo tiene aperta. NON SHALL toccare symlink né
nulla fuori dalle cartelle elencate.

#### Scenario: cartella finta
- **GIVEN** cartelle vecchie, recenti, senza prefisso, tenute aperte e un symlink
- **THEN** SHALL uscire solo quella vecchia, col prefisso e non aperta

### Requirement: SYSTEM-DISK-04 — I binari di test dei canali restano piccoli sul disco del nodo

Il profilo di sviluppo del servizio dei canali SHALL produrre info di debug a sole
tabelle di riga e nessuna info di debug per le dipendenze, così che un `cargo test`
non riempia la cache cargo condivisa del nodo. Ogni binario di test del servizio
(un file sotto `services/channels/tests`) SHALL restare sotto i 200 MB. I panic
SHALL continuare a riportare file e riga.

#### Scenario: compilazione dei test senza esecuzione
- **GIVEN** `cargo test --no-run` eseguito nella cartella del servizio dei canali
- **THEN** SHALL uscire con 0 e nessun binario di test in `target/debug/deps` SHALL superare i 200 MB

### Requirement: SYSTEM-DISK-05 — Il guardiano del disco del nodo toglie i log diagnostici dei runner e unisce i file uguali fra i runner

Il guardiano del disco del nodo SHALL togliere dalle cartelle `_diag` dei runner GitHub
i file più vecchi di 3 giorni, perché il runner non li pota da solo, e NON SHALL toccare
i file più recenti né il log del listener in corso. Una volta al giorno SHALL unire in
inode condivisi i file uguali di almeno 1 MB fra i browser Playwright, le `externals`, le
toolchain Rust e le `_work/_tool` dei runner; gli inode condivisi SHALL restare di root e
in sola lettura per i runner. NON SHALL unire file sotto 1 MB né file con contenuto
diverso. Con `NODE_DISK_DRY=1` NON SHALL cancellare né unire nulla.

#### Scenario: log diagnostici dei runner fermi
- **GIVEN** una cartella `_diag` con un log di 5 giorni, uno di un'ora e il log del listener in corso
- **THEN** SHALL uscire solo il log di 5 giorni

#### Scenario: file uguali fra i runner
- **GIVEN** due runner con lo stesso binario da 2 MB, un file diverso da 2 MB e due copie uguali da 10 KB
- **THEN** SHALL essere unito il binario uguale una volta al giorno in un inode di root a sola lettura, e il file diverso e le copie da 10 KB restano separati
