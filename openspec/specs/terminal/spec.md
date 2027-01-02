## Purpose

Specifies behavioral scenarios for the embedded terminal emulator including session lifecycle, xterm.js rendering, WebSocket connectivity, multi-instance management, and auto-reconnect behavior.

## Background

Common preconditions shared across scenarios:
- The user is logged into Topics App at http://localhost:3333
- A topic exists with a linked project folder
- The terminal pane is available via the add-pane menu in the project sidebar

## Requirements

### Requirement: TERM-01 — Session Lifecycle, Rendering & Connection

The system SHALL support opening terminal sessions with xterm.js rendering, WebSocket-backed communication, keyboard input/output, multi-instance tab management, auto-reconnect after disconnection, and pane resize handling.

#### Scenario: Terminal opens and renders in the pane
- **GIVEN** a topic with a linked project folder is selected
- **WHEN** the user opens a terminal via the add-to-project menu and selects Shell
- **THEN** a terminal emulator renders in the pane with visible text rows
- **AND** a terminal tab appears in the pane tab bar

#### Scenario: Terminal establishes WebSocket connection on open
- **GIVEN** the user opens a new terminal session
- **WHEN** the terminal pane renders
- **THEN** a WebSocket connection is established to the server for the terminal session
- **AND** the shell prompt appears indicating the session is ready

#### Scenario: Terminal accepts keyboard input and displays output
- **GIVEN** a terminal session is open and the shell prompt is visible
- **WHEN** the user clicks the terminal to focus it and types a command
- **THEN** the typed characters appear in the terminal
- **AND** pressing Enter executes the command and displays the output

#### Scenario: Terminal opens with the correct project working directory
- **GIVEN** a topic is linked to a specific project folder
- **WHEN** the user opens a terminal session for that topic
- **THEN** the terminal shell starts in the linked project folder as the working directory

#### Scenario: Terminal auto-reconnects after WebSocket disconnect
- **GIVEN** a terminal session is active with a working WebSocket connection
- **WHEN** the WebSocket connection is unexpectedly closed
- **THEN** the terminal client automatically attempts to reconnect
- **AND** a new WebSocket connection is established to the server

#### Scenario: Terminal resumes command execution after reconnect
- **GIVEN** a terminal session has auto-reconnected after a WebSocket disconnect
- **WHEN** the user types a command in the reconnected terminal
- **THEN** the command executes successfully
- **AND** the output is displayed in the terminal

> Note: The PTY process on the server survives WebSocket disconnects. Only the WebSocket transport link is interrupted during reconnection.

#### Scenario: Multiple terminal instances can be opened simultaneously
- **GIVEN** a terminal session is already open in a pane
- **WHEN** the user opens another terminal via the add-to-project menu
- **THEN** a second terminal session opens in a new tab
- **AND** both terminal tabs are visible in the pane tab bar

#### Scenario: Switching between terminal tabs shows correct session
- **GIVEN** two terminal sessions are open with different command histories
- **WHEN** the user clicks the first terminal tab
- **THEN** the first terminal's content and command history is displayed
- **AND** clicking the second terminal tab shows the second terminal's content

#### Scenario: Each terminal instance maintains independent session state
- **GIVEN** two terminal sessions are open
- **WHEN** the user runs a command in the first terminal
- **THEN** the command output appears only in the first terminal
- **AND** the second terminal remains unaffected with its own session state

#### Scenario: Terminal resizes when pane dimensions change
- **GIVEN** a terminal session is open in a pane
- **WHEN** the user resizes the pane by dragging a divider
- **THEN** the terminal adjusts its column and row count to fit the new dimensions
- **AND** text wrapping updates accordingly

> Note: Terminal resize behavior relies on xterm.js fit addon and server-side PTY resize signaling via WebSocket.

#### Scenario: Terminal preserves scrollback buffer content
- **GIVEN** a terminal session has produced enough output to fill the visible area
- **WHEN** the user scrolls up in the terminal
- **THEN** previously rendered output is visible in the scrollback buffer

#### Scenario: New terminal tab via add-pane menu creates fresh session
- **GIVEN** a terminal session already exists in the current pane group
- **WHEN** the user opens a new terminal via the add-to-project menu
- **THEN** a new independent terminal session is created
- **AND** the new session starts with a fresh shell prompt

#### Scenario: Closing terminal tab terminates the session
- **GIVEN** a terminal session is open in a tab
- **WHEN** the user closes the terminal tab
- **THEN** the terminal session is terminated on the server
- **AND** the tab is removed from the pane tab bar

> Note: Session cleanup relies on the server receiving a close signal. Abrupt browser closure may leave orphan sessions until server-side timeout.

#### Scenario: Terminal handles rapid input without dropping characters
- **GIVEN** a terminal session is open and focused
- **WHEN** the user types a long command rapidly
- **THEN** all typed characters appear in the terminal without being dropped or reordered

#### Scenario: Terminal focus is activated by clicking the terminal area
- **GIVEN** a terminal session is open but not focused
- **WHEN** the user clicks on the terminal rendering area
- **THEN** the terminal receives keyboard focus
- **AND** subsequent keystrokes are sent to the terminal session

#### Scenario: Terminal displays colored output correctly
- **GIVEN** a terminal session is open
- **WHEN** a command produces ANSI color-coded output
- **THEN** the terminal renders the output with the appropriate colors

#### Scenario: Terminal reconnection uses exponential backoff
- **GIVEN** a terminal session has lost its WebSocket connection
- **WHEN** the client attempts to auto-reconnect
- **THEN** reconnection attempts use exponential backoff timing
- **AND** the client makes up to a maximum number of retry attempts before giving up

> Note: The implementation uses up to 15 retry attempts with exponential backoff. Limited direct test coverage for the full backoff sequence.

#### Scenario: Every server-requested PTY kill records its reason and caller
- **GIVEN** the server asks the PTY bridge to end a terminal process
- **WHEN** it sends the kill request
- **THEN** one `[Terminal] kill` log line names the session id, reason, and caller
- **AND** the bridge exit log records the exit code, signal, and whether the bridge requested the kill

### Requirement: TERM-02 — Reload (Restart) a Terminal Session In Place

The system SHALL let a user restart a live terminal session **in place** from the
tab's right-click context menu, preserving the tab's identity (the pane id
`terminal:<sessionId>` is unchanged). For `claude-code`, `claude-code-team`, and
`codex` sessions that have a recorded `claude_session_id`, the restart SHALL
relaunch the CLI with `--resume` so the conversation is preserved; for `shell`
sessions it SHALL start a fresh PTY in the same working directory.

The restart SHALL be exposed as a server endpoint `POST
/api/terminal/sessions/:id/reload` that: captures the session's record before
killing it, sends a `kill` to the bridge, waits (bounded) for the PTY to exit, then
recreates the session with the **same** session id via the existing
`createSession` path. The endpoint SHALL be idempotent if the PTY is already dead
(it just recreates) and SHALL return `404` only when no session exists either live
or in the database.

The "Ricarica" menu item SHALL appear **only** for terminal panes (pane id
starting with `terminal:`) and SHALL NOT appear for chat, browser, or other pane
types.

#### Scenario: Reload a wedged Claude session preserves the conversation

- **GIVEN** a `claude-code` terminal session that is stuck (e.g. showing
  `Not logged in · Run /login`) and has a recorded `claude_session_id`
- **WHEN** the user right-clicks its tab and selects "Ricarica"
- **THEN** the server kills the old PTY, waits for it to exit, and relaunches
  `claude --resume <claude_session_id>` with the same session id
- **AND** the tab keeps the same pane id `terminal:<sessionId>` (it does not close
  and reopen)
- **AND** the resumed conversation is available and the stuck banner is gone

#### Scenario: Reload a shell session restarts the PTY in the same cwd

- **GIVEN** a `shell` terminal session running in a project folder
- **WHEN** the user right-clicks its tab and selects "Ricarica"
- **THEN** a fresh PTY is started in the same working directory under the same
  session id
- **AND** no `--resume` is used (shell state is not resumable)

#### Scenario: "Ricarica" is shown only for terminal tabs

- **GIVEN** a tab bar containing a chat tab, a browser tab, and a terminal tab
- **WHEN** the user opens the right-click context menu on each
- **THEN** the "Ricarica" item appears only on the terminal tab's menu

#### Scenario: Reload is idempotent when the PTY is already dead

- **GIVEN** a terminal session whose PTY has already exited (dormant or removed)
- **WHEN** `POST /api/terminal/sessions/:id/reload` is called
- **THEN** the session is recreated with the same id without error
- **AND** the response reports the active session

#### Scenario: Reload of a non-existent session returns 404

- **GIVEN** a session id that exists neither in the live session map nor in the
  database
- **WHEN** `POST /api/terminal/sessions/:id/reload` is called
- **THEN** the server responds `404`

### Requirement: TERM-03 — A Bridge That Fails To Start SHALL Say Why

Every terminal session is served by a PTY bridge process. When the server cannot
reach it, the thrown error SHALL name the cause it actually observed, and SHALL
distinguish the cases that send an investigator to different places:

1. the **spawn failed** — the bridge was never born (`ENOENT` when the command is
   not on PATH, `EACCES` when it is there without an exec bit);
2. the **bridge spoke** — it started, wrote a reason to its stderr log, and died;
3. the **log could not be opened** — the bridge's stderr was routed to `'ignore'`,
   so any reason it gave was discarded before anyone could read it;
4. **nothing to go on** — it started, wrote nothing, and disappeared.

Cases 1 and 3 SHALL NOT be reported using the words of case 4. The bridge's stderr
log is append-only and outlives the process that wrote it, so a spawn failure
SHALL take precedence over a line left in the log by a previous bridge.

The server SHALL register an `error` listener on the spawned child. A `detached`
child that is `unref`'d still emits `error` on the parent's handle, and without a
listener that event has no recipient.

A spawn that has already failed SHALL NOT continue to be polled for the remainder
of the connect timeout.

A bridge that is running and has not opened its socket yet SHALL be waited for, up
to 15 seconds: on a loaded machine its start-up alone takes more than 3. A bridge
that exits before opening its socket SHALL be started again once, and a second exit
SHALL end the wait. A caller that waited on another caller's attempt SHALL receive
the same cause.

> Note: case 1 is not hypothetical. `EACCES` here is node-pty's `spawn-helper`
> without its exec bit — the same fault that `scripts/fix-node-pty-exec-bit.ts`
> exists to repair, and that previously cost a full investigation because the
> error named none of this.

#### Scenario: The bridge binary is missing and the error names the spawn

- **GIVEN** the configured bridge command does not exist on PATH
- **WHEN** the server tries to open a terminal session
- **THEN** the error states that the spawn failed and includes the errno
- **AND** it does not claim that the bridge left no log

#### Scenario: The bridge died and its last words are carried through

- **GIVEN** the bridge started and wrote `Self-test failed: posix_spawnp failed.`
  to its stderr log before exiting
- **WHEN** the server gives up waiting for the socket
- **THEN** the error carries that line verbatim

#### Scenario: A stale log line does not explain a fresh spawn failure

- **GIVEN** a bridge log that already contains the last words of an earlier bridge
- **AND** a spawn that fails with `EACCES`
- **WHEN** the server reports the failure
- **THEN** the error names the `EACCES`
- **AND** it does not quote the earlier bridge's line

#### Scenario: The first terminal on a slow machine opens

- **GIVEN** a bridge that opens its socket 4 seconds after it was started
- **WHEN** a person opens the first terminal
- **THEN** the terminal opens, instead of a 502 for a bridge that was about to answer

#### Scenario: A discarded stderr is admitted rather than reported as silence

- **GIVEN** the bridge's stderr log cannot be opened for writing
- **WHEN** the bridge fails to come up
- **THEN** the error states that the log could not be opened, names the reason,
  and says the bridge's stderr was discarded

### Requirement: TERM-04 — I terminali fermi si PARCHEGGIANO, e in mancanza di dati non si parcheggia

Un terminale di agente fermo SHALL poter essere PARCHEGGIATO, non ucciso: lo
stato di quella sessione sta su disco ed è ciò che la ripresa rilegge, quindi
spegnere il processo e marcare la riga dormiente non perde niente.

Serviva perché quel sottosistema non aveva né un raccoglitore di inattività né un
tetto di vita: misurate il 02/08/2026, tredici sessioni vive da **tre giorni e
cinque ore**, circa il 15% di una macchina e 0,9 GB per stare ferme a un prompt.

**In mancanza di dati NON si parcheggia.** Un valore assente, un campo mancante,
una fase sconosciuta SHALL valere tutti «no». L'errore di non parcheggiare costa
un po' di memoria; l'errore opposto uccide lavoro vivo, e un raccoglitore su
questo sottosistema l'ha già fatto una volta.

NON SHALL essere parcheggiato: un terminale il cui scrollback È il suo stato,
perché non ha una ripresa da cui ripartire; una sessione senza identificativo di
ripresa; una sessione il cui trascritto NON esiste su disco, perché la ripresa
fallirebbe PER SEMPRE; una sessione la cui uscita CANCELLA la riga invece di
renderla dormiente.

NON SHALL essere parcheggiata una sessione con la pseudo-terminale che sta
scrivendo ADESSO, né una in un turno in corso, né una con un client attaccato —
uno o più, l'esito è lo stesso.

Una sessione ferma ad ASPETTARE UNA PERSONA SHALL invece poter essere
parcheggiata: è ferma davvero.

La soglia SHALL avere un confine verificato da entrambi i lati.

#### Scenario: trascritto assente
- **GIVEN** una sessione senza il proprio trascritto su disco
- **THEN** NON SHALL essere parcheggiata

#### Scenario: qualcuno sta guardando
- **GIVEN** un client attaccato alla sessione
- **THEN** NON SHALL essere parcheggiata

### Requirement: TERM-05 — Al riavvio non si rilancia: si parcheggia, e la pane risveglia ciò che guarda

Al riavvio del server, una riga di terminale la cui pseudo-terminale non esiste
più NON SHALL essere RILANCIATA.

Rilanciare ogni riga rimasta, senza chiedersi se una scheda la mostri ancora né
da quanto sia ferma, riaccendeva per sempre le conversazioni chiuse: misurato il
03/08/2026, undici sessioni vive per **2,4 GB**, tutte di conversazioni chiuse fra
il 3 e il 29 luglio, riaccese insieme da un riavvio — e invisibili, perché non
esiste una vista per una sessione senza pane.

La riga SHALL essere lasciata DORMIENTE, e la pane SHALL risvegliarla da sola
quando torna attiva. Così un riavvio costa zero processi e ciò che si sta
guardando torna comunque su.

Una riga il cui trascritto NON esiste SHALL essere CANCELLATA: la ripresa
fallirebbe per sempre, e una riga che non può ripartire non è dormiente, è
morta. Ma un trascritto mancante NON SHALL mai cancellare una riga di un tipo che
non usa quel trascritto.

Una sessione il cui pane autonomo non ha una rianimazione SHALL essere
rilanciata: lì il parcheggio non ha chi lo risvegli.

La ripresa SHALL riaprire la conversazione su cui la CLI si trova ADESSO, non
quella con cui Topics l'ha avviata. Un `/clear` porta Claude Code su un id nuovo,
e la riga lo SHALL seguire leggendolo dal file che la CLI tiene per il suo
processo (`~/.claude/sessions/<pid>.json`): al primo hook con un id che nessuna
pane conosce, e prima di parcheggiarla. Il 18/10/2026 una pane con un `/clear`
del 13/10 avrebbe ripreso la conversazione di cinque giorni prima.

#### Scenario: conversazione chiusa da settimane
- **GIVEN** una riga di una conversazione che nessuna scheda mostra
- **THEN** NON SHALL essere rilanciata al riavvio

#### Scenario: trascritto mancante su un tipo che non lo usa
- **GIVEN** una riga non basata su trascritto, senza trascritto
- **THEN** NON SHALL essere cancellata

#### Scenario: un `/clear` nella pane
- **GIVEN** una pane Claude avviata con un id, e un `/clear` che porta la CLI su un id nuovo
- **WHEN** arriva un hook con l'id nuovo, o la pane sta per essere parcheggiata
- **THEN** la riga SHALL puntare all'id nuovo, e la ripresa SHALL riaprire quella conversazione

### Requirement: TERM-06 — Un agente legge lo SCHERMO, non lo scrollback

Quando un agente deve sapere cosa c'è su un terminale, SHALL leggere lo SCHERMO —
la griglia risultante — e non il flusso grezzo di byte.

Su un programma che ridisegna IN PLACE — un menu con le frecce, una barra di
avanzamento, qualunque interfaccia a caratteri — i byte scritti non dicono cosa
c'è a schermo: dicono cosa è stato scritto, comprese tutte le versioni precedenti
della stessa riga. Chi legge il grezzo vede la STORIA, non lo STATO: non sa quale
voce è evidenziata, né se il tasto che ha premuto è arrivato.

La griglia SHALL essere ottenuta rigiocando il flusso su un emulatore, e
l'emulatore NON SHALL essere scritto a mano: le sequenze di controllo sono un
formato ostile — cursore, cancellazioni parziali, regioni di scorrimento,
larghezza doppia — e una copia artigianale sarebbe giusta sui casi provati e
sbagliata sugli altri, in silenzio.

SHALL essere riportata anche la posizione del CURSORE: è ciò che dice dove sta il
programma.

Le righe vuote in CODA SHALL potersi tagliare, quelle in MEZZO NO, e SHALL
esistere il modo di chiedere lo schermo intero.

La LARGHEZZA con cui si rigioca SHALL essere quella vera: rigiocare più stretti
manda a capo dove il programma non l'aveva fatto. Dimensioni assurde SHALL
ricadere sui valori di riferimento invece di rompersi, e un flusso vuoto SHALL
dare uno schermo vuoto, non un errore.

#### Scenario: un programma che ridisegna in place
- **GIVEN** un flusso che riscrive più volte la stessa riga
- **THEN** SHALL essere restituita solo l'ultima versione

#### Scenario: righe vuote in mezzo
- **GIVEN** uno schermo con righe vuote fra due righe piene
- **THEN** quelle in mezzo SHALL restare

### Requirement: TERM-07 — Un guscio dichiarato AUTONOMO non apre MAI il socket del ponte

Quando l'installazione è dichiarata autonoma, la funzione che assicura il ponte
NON SHALL MAI aprire un socket. L'incidente per cui esiste: un secondo server
che condivideva la stessa cartella di lavoro ha calcolato lo STESSO indirizzo di
socket di quello vivo, e la sua riconciliazione ha ucciso venticinque terminali
altrui.

Entrambe le forme con cui il flag può essere scritto SHALL essere lette, e SHALL
essere lette AL MOMENTO, non fotografate all'avvio.

Il ponte PROPRIO impacchettato SHALL RIABILITARE i terminali anche sotto il flag:
è nostro e non può collidere con nessuno.

Le variabili della vecchia implementazione, rimossa, NON SHALL più riabilitare
niente: un flag inerte che sembra vivo è una porta che nessuno sa di avere
aperto.

#### Scenario: il flag di autonomia acceso
- **GIVEN** l'installazione dichiarata autonoma
- **THEN** nessun socket SHALL essere aperto

#### Scenario: una vecchia variabile
- **GIVEN** una variabile della vecchia implementazione
- **THEN** NON SHALL riabilitare i terminali


### Requirement: TERM-08 — Risvegliare una sessione è SERIALIZZATO, e un ponte assente non è un rosso

Il risveglio di una sessione dormiente SHALL essere SERIALIZZATO sull'identificativo:
due client sulla stessa scheda passavano entrambi la lettura dello stato e ne
creavano DUE sotto la stessa voce.

Il perdente NON SHALL ricevere un rifiuto: sposterebbe il problema sul client, che
ne conierebbe un SECONDO. Entrambi SHALL ricevere la STESSA sessione.

Un risveglio su una sessione GIÀ VIVA SHALL restituire quella, senza crearne
un'altra.

Un ponte ASSENTE SHALL avere il proprio codice, DISTINTO da un guasto del ponte:
senza la distinzione, un checkout senza ponte tinge di rosso una suite sana —
misurato, l'unico rosso di oltre settemila casi.

#### Scenario: due risvegli concorrenti
- **GIVEN** due client sulla stessa sessione dormiente
- **THEN** SHALL essere creata una sola sessione, e entrambi SHALL riceverla

#### Scenario: nessun ponte disponibile
- **GIVEN** un ambiente senza ponte
- **THEN** SHALL essere dichiarata l'assenza, non un guasto

### Requirement: TERM-09 — Un attacco a una sessione PARCHEGGIATA riceve un verdetto, non un ciclo

Aprire la pane di una sessione che il server ha PARCHEGGIATO — riga `dormant`,
pseudo-terminale assente — NON SHALL lasciare la pane vuota, e NON SHALL far
ritentare l'attacco all'infinito.

L'incidente per cui esiste, misurato il 05/09/2026: il permalink
`/tab/terminal/<id>` verso una shell parcheggiata da un riavvio disegnava
niente — né prompt né velo — mentre il registro del server riempiva di
`POST /api/terminal/sessions/<id>/resize 404` una riga ogni 500 ms, finché la
scheda restava aperta. Il server accetta l'upgrade della WebSocket per
qualunque id e rifiuta solo dopo, in `open`, con 1008; il client vedeva prima
un'apertura RIUSCITA e azzerava il contatore dei tentativi, quindi la grazia
che dichiara scaduta una sessione non superava mai 1: niente velo, e la
rianimazione automatica — che aspetta quel velo — non partiva mai.

Il server SHALL distinguere le due assenze. Una riga parcheggiata SHALL
ricevere un codice di chiusura PROPRIO (`TERMINAL_WS_CLOSE_DORMANT`, 4001): è
un verdetto, perché quella riga la scrivono solo un parcheggio, un'uscita o un
riavvio, e la riporta viva solo una rianimazione. Tutto il resto — una riga che
il riconcilio sta per riattaccare, nessuna riga — resta 1008, e per quello il
client tiene la sua grazia.

Il codice 4001 SHALL essere usato per ogni riga `dormant`: la porta di
rianimazione la riporta viva (claude con `--resume`, una shell come shell nuova
nella stessa cartella). Il client SHALL trattarlo come un
verdetto: nessun nuovo tentativo, nessun `resize` verso una PTY che non c'è. La
pane GUARDATA SHALL rianimarsi da sola dalla porta di rianimazione esistente
(stessa riga, stessa cartella); quella in secondo piano SHALL mostrare «A riposo»
/ «Resting» con «Riprendi» / «Resume» e aspettare il click (TERM-05). Una sessione
che ha riportato un proprio codice d'uscita NON SHALL rianimarsi da sola. Un
parcheggio deciso dal server non è una diagnosi: il suo codice (il SIGHUP del
kill, 129) SHALL essere salvato e mandato come NULL, altrimenti la regola
precedente lo scambierebbe per una morte vera e la pane guardata resterebbe
ferma. Una sessione assente SHALL diventare «Sessione scaduta» solo dopo la grazia.

Il contatore dei tentativi NON SHALL azzerarsi all'apertura del socket, ma al
primo frame che solo una sessione viva manda (`replay-end`): un'apertura seguita
da un rifiuto è un attacco fallito in più, non un nuovo inizio. Vale anche per
una riga cancellata del tutto, che prima cadeva nello stesso ciclo.

#### Scenario: permalink a una sessione parcheggiata, pane attiva
- **GIVEN** una riga `dormant`, pseudo-terminale assente, nessun codice d'uscita
- **WHEN** si apre `/tab/terminal/<id>`
- **THEN** la sessione SHALL tornare viva sotto lo stesso id, il terminale SHALL essere utilizzabile
- **AND** i `resize` respinti con 404 SHALL essere al massimo una manciata, non un flusso continuo

#### Scenario: scheda salvata in secondo piano
- **GIVEN** la stessa riga, ripristinata come scheda dietro un'altra
- **THEN** NON SHALL essere rianimata finché nessuno la guarda, e mostra «A riposo» / «Resting» senza inviare `resize`
- **WHEN** la scheda viene cliccata, o si sceglie «Riprendi» / «Resume»
- **THEN** SHALL tornare viva

#### Scenario: un parcheggio del server non lascia un codice d'uscita
- **GIVEN** una sessione claude viva e ferma oltre la soglia di parcheggio
- **WHEN** il server la parcheggia e il bridge riporta l'uscita col codice del SIGHUP
- **THEN** la riga `dormant` SHALL avere `exit_code` NULL e il socket SHALL chiudersi con 4001 senza codice

#### Scenario: una sessione realmente scomparsa resta scaduta
- **GIVEN** un id senza riga riprendibile nel database
- **WHEN** il roster confermato non lo contiene oltre la grazia di riconciliazione
- **THEN** la pane mostra «Sessione scaduta» e non offre «Riprendi»

### Requirement: RESTART-SAY-01 — Un riavvio rifiutato lo DICE, e non si finge un'attesa

Il gesto che riavvia una sessione mostra un velo mentre la vecchia muore e la
nuova nasce. Quel velo si toglie quando la sessione torna, e ha un TETTO di
tempo come rete di sicurezza per il caso in cui non torni.

Il risultato della richiesta veniva BUTTATO VIA: nessun controllo sull'esito, e
la cattura degli errori era vuota. Ma il rifiuto ha tre forme — un riavvio già in
corso, una sessione che non esiste, un avvio fallito — e in tutte e tre il velo
restava per l'intero tetto e poi spariva in silenzio. È la forma esatta di «non
va, oppure si blocca»: sembra che stia lavorando, e non sta succedendo niente.

Un rifiuto SHALL togliere il velo SUBITO, e SHALL DIRE il motivo. Il tetto di
tempo SHALL restare quello che è — la rete per la riconnessione che non arriva —
e NON SHALL diventare il modo in cui si scopre che è andata male.

La stessa regola SHALL valere per il riavvio del SERVIZIO dal pannello di stato:
una cattura vuota lì riportava il comando da «in corso» a pronto come se fosse
riuscito, e le due mosse successive sono OPPOSTE — aspettare, oppure andare a
vedere perché.

Il motivo SHALL essere leggibile ACCANTO al comando che lo ha prodotto, dove la
superficie lo permette: un avviso che scorre via non è dove si va a cercare la
ragione di un gesto che non ha fatto niente.

Il gesto SHALL avere UNA SOLA implementazione, e ogni superficie che lo offre
SHALL passare da quella. Vale perché è già successo il contrario: la cura era
andata nel menu contestuale della scheda, mentre lo stesso gesto vive anche
dentro il pannello — «Ricarica» e «Riprendi» — e tutte e due ingoiavano ancora
il rifiuto. Chi preme non sa quale delle tre copie ha toccato, quindi curarne
una lascia il difetto vivo e invisibile: sembra riparato, e per due strade su
tre non lo è.

#### Scenario: ogni superficie che offre il gesto
- **GIVEN** il riavvio chiesto da una qualsiasi delle superfici che lo offrono
- **WHEN** il servizio rifiuta
- **THEN** il comportamento SHALL essere lo stesso su tutte: velo via subito, motivo leggibile

#### Scenario: il servizio rifiuta il riavvio
- **GIVEN** una richiesta di riavvio respinta
- **THEN** il velo SHALL sparire subito, e il motivo SHALL essere leggibile

#### Scenario: il servizio non risponde
- **GIVEN** nessuna risposta alla richiesta
- **THEN** SHALL essere dichiarato, non atteso fino al tetto

### Requirement: TERM-SAY-01 — Aprire o rinominare un terminale non SHALL fallire in silenzio

Il gesto che apre un terminale ha tre porte nel client, e tutte e tre buttavano
via l'esito della richiesta. Il servizio rifiuta in quattro modi — questa
installazione non ha il ponte PTY (guscio autonomo, sidecar, e ogni build
Windows), il ponte non è riuscito ad avviare il processo, la cartella è fuori
dai progetti conosciuti, il dispositivo non è autorizzato — e nessuno dei
quattro arrivava allo schermo: si sceglie l'agente dal «+» e non succede
assolutamente niente. Su Windows è permanente e per costruzione.

Un rifiuto SHALL essere DETTO. Il testo mostrato SHALL essere tradotto e SHALL
descrivere il gesto fallito, non il messaggio interno del servizio: quello è
inglese, a volte è il testo di un'eccezione, e nel caso del riavvio arrivava a
schermo con le graffe della sua serializzazione attorno.

L'assenza permanente del ponte SHALL essere distinguibile da un rifiuto
temporaneo: sono due frasi diverse perché le due mosse successive sono opposte
— riprovare, oppure smettere di aspettarsi un terminale da questa
installazione.

La rinomina di una scheda SHALL seguire la stessa regola. La scheda si
rietichetta solo quando il servizio ridiffonde l'elenco, quindi un rifiuto è
invisibile per costruzione: il nome torna quello di prima e l'editor è già
chiuso.

Le tre porte SHALL passare da UNA sola implementazione, per la ragione già
pagata sul riavvio: curarne una lascia il difetto vivo nelle altre.

#### Scenario: nessun ponte PTY in questa installazione
- **GIVEN** un'installazione senza ponte PTY
- **WHEN** si chiede un nuovo terminale
- **THEN** SHALL essere detto che i terminali non sono disponibili qui

#### Scenario: il servizio rifiuta l'apertura
- **GIVEN** una richiesta di apertura respinta
- **THEN** il motivo SHALL essere leggibile, tradotto, e SHALL nominare il terminale

#### Scenario: la rinomina viene rifiutata
- **GIVEN** una sessione che non esiste più
- **WHEN** si conferma il nuovo nome
- **THEN** il rifiuto SHALL essere detto, invece del vecchio nome che ricompare

### Requirement: TERM-SAY-02 — Un tasto che non arriva SHALL essere dichiarato a chi lo batte

Con il ponte non connesso il tasto viene SCARTATO, ed è la scelta giusta:
rigiocarlo dentro un processo che nel frattempo è ripartito in un altro stato è
peggio che perderlo. Ma lo scarto era annotato solo nel registro del SERVIZIO.
Dalla parte di chi scrive la connessione resta aperta, il cursore lampeggia e il
terminale non fa eco locale: battere su un terminale morto era indistinguibile
dal battere su uno vivo.

Il servizio SHALL mandare al client un messaggio di controllo quando scarta
l'ingresso. Il pannello SHALL renderlo come un avviso persistente — non un
avviso che scorre via — e SHALL toglierlo alla prima uscita vera, che è la
prova che il ponte risponde di nuovo. L'avviso SHALL dire che quel che si
scrive va perso, e NON SHALL promettere un recupero: i tasti scartati restano
scartati.

#### Scenario: si batte con il ponte caduto
- **GIVEN** una sessione attaccata e il ponte non connesso
- **WHEN** arriva un byte in ingresso
- **THEN** un messaggio di controllo SHALL raggiungere il client

#### Scenario: il ponte risponde di nuovo
- **GIVEN** l'avviso mostrato
- **WHEN** arriva la prima uscita vera dal terminale
- **THEN** l'avviso SHALL sparire da sé

### Requirement: TERM-10 — A Bridge Ack That Arrives Too Late SHALL Cost A Terminal, Not The Server

A pending terminal create parks until the pty bridge acknowledges it, and that
wait has a deadline. The deadline SHALL be delivered to whoever is still
waiting for it, and to nobody otherwise: a verdict that arrives after the
caller has given up SHALL NOT reach the process as an unhandled rejection.

The measured incident: on Windows, with the bridge unreachable, the write of
the create message throws synchronously. `POST /api/terminal/sessions` answers
502 correctly and returns, so the `await` on the ack is never reached; five
seconds later the deadline rejects a promise nobody holds and Bun exits the
process. One unreachable bridge therefore cost every terminal, every chat and
every open topic on that machine, and in the e2e run that revealed it, 163
specs that never ran and were reported red with ECONNREFUSED.

The register of pending creates SHALL make this structural rather than a rule
each caller remembers: the promise it hands out is created already handled, so
no path (deadline, superseded create, bridge error) can raise an orphan
rejection. A caller that gives up SHALL additionally cancel its wait, so the
countdown stops instead of firing into the void.

#### Scenario: the write fails and the deadline fires with nobody waiting
- **GIVEN** a create whose message to the bridge could not be written
- **WHEN** the ack deadline elapses
- **THEN** the rejection SHALL NOT reach the process
- **AND** the server SHALL still be serving requests

#### Scenario: a second create for the same session supersedes the first
- **GIVEN** a create already waiting for an ack on a session id
- **WHEN** a second create is started for the same id
- **THEN** the first waiter SHALL be failed explicitly
- **AND** that failure SHALL NOT reach the process
- **AND** the ack SHALL settle the second waiter

#### Scenario: whoever is waiting still hears the deadline
- **GIVEN** a create whose message reached the bridge
- **WHEN** the bridge never answers within the deadline
- **THEN** the awaiting caller SHALL receive the timeout error
- **AND** the API SHALL answer 502

### Requirement: TERM-12 — Una pane dormiente SHALL dire la CAUSA, se la sua card la conosce

Il velo «Sessione terminata» dice CHE la sessione è finita e non dice PERCHÉ.
L'incidente, misurato il 14/09/2026: un riavvio del server ha tagliato dodici
card a metà turno, e ognuna delle loro pane mostrava lo stesso velo generico
mentre la card sulla board restava in corso, in coda per memoria. Dalla pane non
si vedeva né la causa, né l'ora, né la strada per tornare alla card: si leggeva
come «bloccata e basta».

Una sessione che appartiene a una card SHALL mostrare, sopra il bottone che la
riprende, UNA riga con la causa. La riga si LEGGE dalla card, non si deduce:
l'istante in cui lo spegnimento l'ha tagliata, la frase di coda che il server ha
già scritto, o il fatto che il lavoro è ripartito in una sessione nuova.

Le tre righe SHALL avere una precedenza, perché una card può portare i tre fatti
insieme: prima la ripresa altrove (è l'unica che offre un posto dove andare),
poi la coda (dice cosa si aspetta e che riparte da sola), poi l'interruzione.

Il legame fra sessione e card passa dal topic, e SHALL sopravvivere a una card
ripartita da capo: la storia dei tentativi tiene il topic di ogni lancio, quindi
una sessione vecchia sa ancora di chi era.

Sotto le tre, e solo li', il CODICE DI USCITA: un processo uscito da se' non
lascia nessun fatto sulla card e lascia un numero, e il numero e' l'unica cosa
su cui si possa agire. Sta ultimo perche' un 143 scritto sotto un riavvio che ha
tagliato il turno descriverebbe l'uccisione, non la causa. Il codice SHALL
viaggiare sul MOTIVO della chiusura del socket, sia nell'uscita che la pane
vede accadere sia in un aggancio a una riga parcheggiata prima che la pane
esistesse; e SHALL essere assente, non zero, quando il ponte non ne ha dato
nessuno.

Una sessione che non appartiene a nessuna card, che non porta nessuno dei tre
fatti e senza codice di uscita, SHALL mostrare il velo di oggi, invariato.
Nessun testo inventato.

#### Scenario: la card è stata tagliata da un riavvio
- **GIVEN** una sessione dormiente la cui card porta l'istante dell'interruzione
- **THEN** la riga SHALL dire l'ora dell'interruzione e lo stato della card

#### Scenario: la card aspetta in coda
- **GIVEN** la stessa sessione, con la card in coda e il motivo scritto dal server
- **THEN** la riga SHALL riportare quel motivo

#### Scenario: la card è ripartita altrove
- **GIVEN** una card ora legata a un topic diverso da quello della sessione
- **THEN** la riga SHALL dire che è ripresa in una sessione nuova
- **AND** SHALL offrire il collegamento che apre quella sessione

#### Scenario: il processo è uscito da sé
- **GIVEN** una sessione finita col suo codice di uscita e nessun fatto sulla card
- **THEN** la riga SHALL dire il codice di uscita

#### Scenario: la sessione non appartiene a nessuna card
- **GIVEN** una sessione dormiente il cui topic non è di nessuna card e senza codice
- **THEN** il velo SHALL restare quello di oggi

### Requirement: TERM-13 — Il pannello dice QUALE ponte risponde e DA QUANDO

Il ponte dei terminali sopravvive a ogni riavvio del server, perché tiene i
terminali vivi: quello che risponde può essere molto più vecchio del codice su
disco e dell'interruttore che sceglie fra Node e Rust. Il 16/10/2026 quello del
Mac era partito il 7/10, prima che il suo `pong` dicesse che cosa è: il pannello
Prestazioni scriveva «non identificato» sotto un interruttore Rust acceso, e da
nessuna parte diceva che l'interruttore, e due modifiche al ponte, aspettavano
che quel processo si fermasse.

Lo stato del ponte SHALL dire quale ponte risponde e quando è partito. Quando il
`pong` non lo dice, il server SHALL leggerlo dal sistema operativo: il processo
che tiene il socket, il suo eseguibile, il tempo da cui gira. Il `pong` SHALL
restare la fonte che vince quando parla. Il nome del socket da solo NON SHALL
bastare: è lo stesso per i due ponti.

Dove il sistema non risponde (Windows, dove il ponte è una pipe con nome) lo
stato SHALL restare quello di prima, senza indovinare.

#### Scenario: un ponte di prima del 15/10 riusato
- **GIVEN** un processo che esegue `pty-bridge.mjs` e risponde al `ping` senza dire che cosa è
- **WHEN** il server lo riusa
- **THEN** lo stato SHALL dire Node, il pid di quel processo e l'ora in cui è partito

#### Scenario: il server partito senza /usr/sbin nel PATH
- **GIVEN** il server avviato da launchd o dall'app, con un PATH senza `/usr/sbin`, dove macOS tiene `lsof`
- **WHEN** riusa quel ponte
- **THEN** lo stato SHALL dire Node, il pid e l'ora di partenza, come quando parte da un terminale

#### Scenario: il pannello
- **GIVEN** uno stato del ponte con l'ora di partenza
- **THEN** la riga del ponte e la spiegazione dell'interruttore SHALL mostrare la data di avvio

### Requirement: TERM-14 — Un ctrl+z non SHALL congelare un Claude Code

Su ctrl+z Claude Code smonta la sua interfaccia e si manda SIGTSTP, aspettando un
SIGCONT per rimontarla. Sotto Topics è il figlio diretto della PTY e leader di
sessione: il suo gruppo è orfano, il kernel scarta il segnale e nessuna shell farà
mai `fg`. Il processo resta vivo e non ridisegna più, nemmeno al resize. Il
21/10/2026 la pane «Home page» di armonia-site era ferma a 25 colonne su una PTY
di 83, finché un SIGCONT a mano non l'ha ridisegnata.

Il server SHALL togliere `0x1A` ed `ESC 0x1A` da ogni scrittura verso una PTY di
tipo `claude-code` o `claude-code-team`, qualunque sia la strada (tastiera,
`/send`, live-terminals, prompt dei sottoagenti). Una scrittura che resta vuota
NON SHALL raggiungere il ponte. Le altre sessioni SHALL ricevere ctrl+z intatto:
la shell ha il job control, e codex, opencode, muse e kimi, misurati, non si
congelano. `/send` SHALL accettare solo testo: un array di byte scavalcava il
filtro.

#### Scenario: ctrl+z battuto in una pane Claude Code
- **GIVEN** una sessione `claude-code` agganciata
- **WHEN** arrivano `0x1A`, `ESC 0x1A` e `a 0x1A b` dalla tastiera
- **THEN** al ponte SHALL arrivare solo `ab`

#### Scenario: ctrl+z mandato da un agente
- **GIVEN** una sessione `claude-code`
- **WHEN** un agente scrive `0x1A` da live-terminals o da `/send`
- **THEN** al ponte NON SHALL arrivare niente, e `/send` con un array di byte SHALL rispondere 400

#### Scenario: ctrl+z in una shell
- **GIVEN** una sessione `shell`
- **WHEN** arriva `0x1A`
- **THEN** il ponte SHALL riceverlo intatto

### Requirement: TERM-WARM-01 — "Not Yet" And "Gone" SHALL NOT Look The Same To The Client

Between accepting connections and finishing its reconcile against the pty
bridge, the server does not yet know which sessions exist. Answering a terminal
route with 404 in that window states a verdict it has not reached, and the
client acts on it: the gesture is dropped and the tab is treated as dead. The
window SHALL therefore answer 503 with `TERMINAL_ROSTER_WARMING_CODE` and a
`Retry-After`, and the client SHALL act on the difference.

The measured incident: 33.246 of the 60.000 lines in the client error log were
that false 404, all of them from the seconds after a restart.

Distinguishing the two is only half of it. These same routes answer 503 for
reasons that are NOT warming — no pty bridge in this build, a reload whose
session would not stop — and retrying those turns one answer into a hammer and
the other into a lie. So the client SHALL retry the warming 503 alone, until it
stops being one, and SHALL hand the caller only the final answer.

The response handed back SHALL still have an UNREAD body: the retry reads the
envelope to recognise itself, and the caller reads it again to build the
sentence it shows.

#### Scenario: the reconcile has not finished
- **GIVEN** a terminal route whose session map is not yet reconciled against the pty bridge
- **WHEN** a client asks it about a session id
- **THEN** it SHALL answer 503 with `TERMINAL_ROSTER_WARMING_CODE`
- **AND** it SHALL carry a `Retry-After`

#### Scenario: the reconcile has finished and the id is unknown
- **GIVEN** the same route once the reconcile has completed
- **WHEN** a client asks it about an id nobody ever created
- **THEN** it SHALL answer 404

#### Scenario: the roster is still warming
- **GIVEN** a terminal route answering 503 with the warming code
- **WHEN** the client calls it
- **THEN** the call SHALL be retried until the answer is no longer a warming 503
- **AND** the caller SHALL see only that final answer

#### Scenario: the session really is gone
- **GIVEN** a terminal route answering 404
- **WHEN** the client calls it
- **THEN** the call SHALL NOT be retried
- **AND** the 404 SHALL be handed straight back

#### Scenario: a 503 that is not warming
- **GIVEN** a terminal route answering 503 without the warming code
- **WHEN** the client calls it
- **THEN** the call SHALL NOT be retried
- **AND** the answer SHALL be handed straight back

#### Scenario: the caller still has a body to read
- **GIVEN** a retry that inspected the envelope to recognise a warming 503
- **WHEN** the final answer is handed to the caller
- **THEN** that response body SHALL still be unread

### Requirement: TERM-BRIDGE-AGE-01 — The Panel Says Which Terminal Bridge Answers And Since When

The bridge outlives the server, so an old one can go on answering after an
update. Once connected, the server SHALL ask the system who holds the bridge's
socket and SHALL report its pid, which implementation it is and when it started;
what it cannot tell SHALL stay unknown, and the connection SHALL NOT wait for it.

#### Scenario: a bridge older than the server
- **GIVEN** a bridge started before this server, holding the socket
- **WHEN** the server connects to it
- **THEN** the panel SHALL show since when that process runs, not since when the server does

### Requirement: TERM-WARM-02 — A Scrollback The Bridge Did Not Hand Over SHALL NOT Reach The Client As An Empty One

The same distinction, on the WebSocket. On attach the server asks the PTY
bridge for the session's scrollback, forwards it and then sends `replay-end`.
The client takes a claude or codex pane older than ten seconds whose replay
carried zero bytes as a PTY that is gone, and covers it with «Sessione
terminata» and Resume. That inference is sound only when the bridge really
answered "nothing": a live TUI always has a drawn screen to replay.

The measured incident, 2026-10-15: with load1 at 150-177 the server's event
loop stopped for 1.3-1.7 s several times, the one-second wait for the bridge
expired, and the server sent an empty replay in its place. A claude session
idle on a question emits nothing on its own, so its pane stayed under the veil
while the process was alive, and Resume would have started a second claude on
the same conversation.

So the server SHALL send `replay-end` only after the bridge answered. When the
bridge is not connected, or does not answer within the wait, the attach SHALL
end with the close code `TERMINAL_WS_CLOSE_REPLAY_UNANSWERED`, which the client
retries like any other dropped socket. Each request SHALL expire on its own: a
second attach to the same session SHALL NOT be failed by the first one's
deadline.

#### Scenario: the bridge does not answer
- **GIVEN** an attach to a live session whose scrollback request gets no answer within the wait
- **THEN** the server SHALL NOT send `replay-end`
- **AND** it SHALL close the socket with `TERMINAL_WS_CLOSE_REPLAY_UNANSWERED`

#### Scenario: the bridge is not connected
- **GIVEN** an attach to a live session while the bridge is disconnected
- **THEN** the server SHALL close the socket with `TERMINAL_WS_CLOSE_REPLAY_UNANSWERED` at once
- **AND** it SHALL NOT send `replay-end`

#### Scenario: the bridge answers empty
- **GIVEN** an attach whose scrollback request the bridge answers with no bytes
- **THEN** the server SHALL send `replay-end`, which is the gone-PTY signal the resume veil is built on

### Requirement: TERM-11 — I tasti battuti prima dell'aggancio si mettono in coda, non si perdono

Ricaricare la pagina rimonta la pane: xterm ridisegna, il ponte rimanda lo
scrollback e il cursore si muove. Sembra pronta, e non lo è. Fino al 14/09 la
porta dell'input era un `if (ws.readyState === OPEN) ws.send(data)` e basta,
quindi ogni tasto battuto prima dell'apertura del socket spariva in silenzio.
Misurato in questo worktree con `scripts/terminal-attach-latency.ts`: con il
server già caldo l'aggancio costa 27 ms in mediana (450 ms sotto carico), ma
quando è il SERVER a ripartire non risponde per ~11,5 s, e in quella finestra il
client ritenta a backoff fino a 3 s per tentativo. Il cancello di riscaldamento
del roster non è una seconda causa: nelle due corse ha respinto 0 richieste,
perché il roster è riconciliato prima che l'HTTP risponda.

Il client SHALL trattenere l'input finché l'aggancio non è PROVATO, cioè fino a
`replay-end` — non fino all'apertura del socket, che il server concede a
qualunque id e rifiuta solo dopo. All'aggancio SHALL svuotare la coda nell'ORDINE
di battitura e UNA VOLTA SOLA.

La coda SHALL avere due limiti, e superarli SHALL essere detto invece che
taciuto: un tetto di byte (8 KB) e una scadenza (15 s, sopra la finestra
misurata di ~11,5 s più il backoff di riaggancio), oltre i quali l'input si
scarta. Un comando consegnato mezzo minuto dopo, contro un prompt che chi
scriveva non sta più guardando, è peggio di un tasto perso.

Quando si scarta, SHALL scartare TUTTA la coda, e SHALL rifiutare quanto viene
dopo finché non c'è un aggancio (o la pane muore). I tasti trattenuti sono una
RIGA DI COMANDO, non eventi indipendenti: consegnare quel che sopravvive a una
perdita parziale è peggio che non consegnare niente. Scadere i più vecchi e
tenere i giovani consegna la CODA della riga senza la testa (`sudo ` scade,
`rm -rf build\r` arriva, e parte); scartare per il tetto e tenere il resto
lascia un BUCO in mezzo e consegna lo stesso l'Invio finale. Entrambi
riprodotti sulla PR #55.

Tutte e tre le porte SHALL passare di qui: la tastiera fisica (`term.onData`),
quella virtuale delle pane touch (`sendToTerminal`) e l'incolla di un'immagine,
che manda il suo `\x16` per la stessa strada.

Finché l'aggancio non è provato la pane SHALL dirlo con un segno visibile, che
SHALL sparire da solo a `replay-end`. La scadenza SHALL essere sorvegliata da un
TIMER e non solo riletta al prossimo tasto: senza, una pane lasciata sola
continua a promettere la consegna di input che è già troppo vecchio per partire.
Il timer SHALL scattare AL limite, non un millisecondo dopo, e se si sveglia
prima che l'attesa sia compiuta SHALL riarmarsi: `setTimeout` conta millisecondi
monotoni mentre la coda legge l'orologio di parete, e una sveglia anticipata
senza riarmo lascia la coda in attesa per sempre con la fascia che promette una
consegna impossibile.

La perdita SHALL avere una frase PROPRIA, distinta da «il terminale non è
connesso», e SHALL sopravvivere al primo byte di output: quando la perdita si
scopre il terminale è vivo e sta per stampare un prompt, e un avviso che se ne
va su quel prompt non lo legge nessuno.


#### Scenario: tre tasti battuti a socket caduto
- **GIVEN** una pane il cui socket è caduto e si sta riagganciando
- **WHEN** si battono tre caratteri e poi l'aggancio riesce
- **THEN** i tre caratteri SHALL arrivare alla pseudo-terminale nell'ordine battuto
- **AND** un secondo aggancio NON SHALL riconsegnarli

#### Scenario: socket aperto ma sessione non ancora provata
- **GIVEN** un socket in stato OPEN che non ha ancora mandato `replay-end`
- **WHEN** si batte un tasto
- **THEN** il tasto SHALL restare in coda, non essere spedito

#### Scenario: oltre i limiti si scarta e si avvisa
- **GIVEN** una coda che supera il tetto di byte o la scadenza
- **WHEN** l'aggancio riesce
- **THEN** l'input scaduto o eccedente NON SHALL essere consegnato
- **AND** la pane SHALL mostrare che quello che si è scritto è andato perso

#### Scenario: una riga a cavallo della scadenza non consegna la sua coda
- **GIVEN** `sudo ` battuto e, nove secondi dopo, `rm -rf build` con l'Invio
- **WHEN** l'aggancio riesce dopo che il primo pezzo è scaduto
- **THEN** NON SHALL essere consegnato nulla, nemmeno il pezzo ancora giovane

#### Scenario: dopo uno scarto i tasti successivi non vengono ricuciti
- **GIVEN** una coda al tetto di byte, un pezzo scartato e poi un Invio battuto
- **WHEN** l'aggancio riesce
- **THEN** il flush SHALL consegnare zero byte

#### Scenario: la scadenza si vede senza battere un tasto
- **GIVEN** input in coda e nessuno che tocca la tastiera
- **WHEN** passa la scadenza
- **THEN** la pane NON SHALL più promettere la consegna, di sua iniziativa

#### Scenario: la scadenza scatta AL limite, non dopo
- **GIVEN** input in coda da esattamente la durata del limite
- **WHEN** il timer si sveglia sul proprio istante di scadenza
- **THEN** l'input SHALL essere scartato in quel momento
- **AND** la fascia «in coda» NON SHALL restare su a promettere una consegna

#### Scenario: una sveglia anticipata non spegne la sorveglianza
- **GIVEN** un timer che scatta un millisecondo prima che l'input sia scaduto
- **WHEN** non trova nulla da scartare
- **THEN** NON SHALL scartare niente
- **AND** SHALL riarmarsi, così che la scadenza vera arrivi lo stesso

### Requirement: TERM-11b — L'avviso della perdita dice la causa, e invita a riscrivere solo quando si può

Le tre perdite di TERM-11 finivano in una sola frase, «era troppo vecchio per
partire»: falsa per un incolla oltre gli 8 KB, rifiutato nello stesso
millisecondo in cui è stato battuto, e falsa per un aggancio che non trova più
un socket. La pane SHALL dire quale delle tre è stata, con una frase propria per
ciascuna e nelle due lingue.

L'invito a riscrivere SHALL essere una stringa a parte, mostrata SOLO quando
l'aggancio è tornato. Fra la perdita e l'aggancio la coda è avvelenata e rifiuta
ogni tasto: invitare a riscrivere lì chiede esattamente l'input che viene
buttato, e la seconda perdita è su invito della pane.

Lo stato della coda SHALL arrivare alle fasce passando per `nextInputBands`: è
l'unico posto che alza la fascia della perdita, quindi una pane che smette di
chiamarla torna a perdere input in silenzio con la coda ancora perfettamente
corretta.

La fascia della perdita resta su finché un tasto non arriva davvero alla
pseudo-terminale, quindi input TRATTENUTO ADESSO SHALL avere la precedenza su
una perdita vecchia: byte in coda sono la prova che il lettore sta battendo di
nuovo. Senza questa precedenza, un secondo distacco prima che il lettore abbia
consegnato un tasto lasciava la pane a dire «era troppo vecchio per partire»
mentre la coda tratteneva per davvero i tasti nuovi, senza fascia «in coda» e
senza invito: chi crede alla fascia riscrive, quell'episodio NON è avvelenato e
l'aggancio consegna alla shell le due copie attaccate (`who` battuto e poi
`whoami\r` = `whowhoami\r`), cioè la ricucitura che TERM-11 chiama peggiore di
un tasto perso. La precedenza non tocca l'episodio in corso: dopo uno scarto la
coda è vuota e rifiuta i tasti, quindi la fascia della perdita resta.

#### Scenario: l'avviso dice quale delle tre cause
- **GIVEN** una perdita per scadenza, una per tetto di byte e una per aggancio senza socket
- **WHEN** la pane mostra l'avviso
- **THEN** ciascuna causa SHALL avere la propria frase, nelle due lingue

#### Scenario: un secondo distacco trattiene davvero, e la pane lo dice
- **GIVEN** una fascia di perdita ancora su, perché nessun tasto è arrivato alla pseudo-terminale
- **WHEN** il socket cade di nuovo e si battono tasti nuovi, che la coda trattiene
- **THEN** la pane SHALL mostrare che l'input è in coda
- **AND** la fascia della perdita vecchia SHALL scendere, invece di invitare a una riscrittura che si ricuce alla copia trattenuta

#### Scenario: l'invito a riscrivere aspetta l'aggancio
- **GIVEN** una perdita mentre la coda è ancora avvelenata
- **WHEN** l'avviso compare
- **THEN** NON SHALL invitare a riscrivere
- **AND** SHALL invitare a riscrivere solo dopo che l'aggancio è tornato

### Requirement: TERM-FONT-01 — Il terminale disegna in JetBrains Mono, dal bundle, con 12 px di respiro

The terminal SHALL draw in JetBrains Mono shipped with the client bundle (`font-display: swap`), using the same monospace stack as the chat code, with 12 px of inner padding and a 1.25 line height. The shade blocks (░▒▓) SHALL come from that face, not from a system fallback.

Monospace text SHALL show the real characters: ligatures SHALL stay off on `code`, `pre`, `kbd`, `samp`, `.font-mono` and `.xterm` (decided by Attilio on 31/10, JetBrains Mono without ligatures).

#### Scenario: Il font è caricato e il padding è 12 px
- **GIVEN** a terminal pane is open
- **WHEN** the page has loaded
- **THEN** `document.fonts` reports both JetBrains Mono faces as `loaded`
- **AND** the rows xterm draws are 21 px tall, also when the face arrives after xterm has opened (xterm measures its cell again once the face is in)
- **AND** the gap between the terminal box and xterm's screen is 12 px on the top and the left, and at least 12 px on the bottom and the right, at every pane height: the last row (the prompt) stays inside the pane

### Requirement: TERM-SEND-01 — Long plain text sent to a Claude TUI SHALL arrive whole, as one paste

Text over 1000 bytes sent through `/send` to a `claude-code` session SHALL go as one bracketed paste with the trailing Enter sent as its own key, because a raw write over 1022 bytes reaches the TUI without its head. Short text SHALL stay a raw write.

#### Scenario: Long text becomes a paste
- **GIVEN** a `claude-code` session
- **WHEN** 3000 bytes of plain text followed by Enter are sent
- **THEN** the route answers `pasted: true` with `enter: true`
- **AND** a short text is not pasted

### Requirement: TERM-FIND-01 — Il terminale cerca nello schermo e nelle righe che tiene

La pane terminale SHALL registrare un cercatore basato su
`@xterm/addon-search` (serie 0.16, per `@xterm/xterm` 6), caricato accanto a
`FitAddon` in `SingleTerminalPane.tsx`.

SHALL cercare nello schermo e nelle righe passate che xterm tiene
(`scrollback: 5000`), SHALL evidenziare i risultati con le decorazioni
dell'addon (il corrente con un colore suo) e SHALL prendere totale e indice da
`onDidChangeResults`. Le righe uscite dallo scrollback NON SHALL essere
promesse: il totale conta solo ciò che xterm ha.

L'addon ha `highlightLimit` 1000 per default, e oltre quella soglia
`resultIndex` vale -1 (`@xterm/addon-search` 0.16.0,
`typings/addon-search.d.ts:83-101`). Oltre 1000 risultati il contatore SHALL
dire «oltre 1000» senza la posizione, e Invio SHALL continuare a spostarsi sul
risultato dopo. Il limite NON SHALL essere alzato senza una misura del costo
delle decorazioni.

Aprire la barra NON SHALL mandare byte al programma che gira nel terminale.
Chiudere la barra SHALL togliere le decorazioni e rimettere il fuoco nel
terminale.

#### Scenario: una riga passata
- **GIVEN** un terminale che ha stampato `seq 1 300`
- **WHEN** apro la barra e cerco «150»
- **THEN** il contatore dice almeno un risultato e la riga 150 è in vista

#### Scenario: niente arriva al programma
- **GIVEN** un terminale con `cat` in attesa
- **WHEN** premo ⌘F, scrivo «abc» nella barra e premo Esc
- **THEN** `cat` non ha ricevuto «abc»

#### Scenario: oltre il limite dell'addon
- **GIVEN** un terminale che ha stampato 1500 righe con «x» ciascuna
- **WHEN** cerco «x»
- **THEN** il contatore dice «oltre 1000»
