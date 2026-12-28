## Purpose

Specifies performance and visual quality requirements for the Topics App, including layout stability (CLS), load times, and absence of visual artifacts like white flash during transitions.

## Background

Common preconditions shared across scenarios:
- The user is logged into Topics App at http://localhost:3333
- The main application layout is visible with a sidebar on the left and a content area on the right
- At least one topic exists with messages

## Requirements

### Requirement: PERF-01 — Layout Stability & Visual Quality

The system SHALL maintain visual stability during all user interactions, with Cumulative Layout Shift (CLS) below 0.1, and SHALL prevent white flash artifacts during page load and topic transitions.

#### Scenario: A reload moves nothing that was already painted
- **GIVEN** a chat the user was reading, with its local copy of the history, and a reply that landed on the server while they were away (it carries an image)
- **WHEN** the user reloads the app
- **THEN** the conversation is revealed only once its TAIL is painted, authoritative and whole (the first page of the server history applied - see CHAT-HIST-01 - first item painted, images in view loaded), and the Cumulative Layout Shift of the return is at most 0.01
- **AND** the rest of the history is not merged into the list while the reader is looking at it: it waits for the pane to be hidden or for the reader to ask
- **AND** the tab badges, the goal bar, the identity row and the pinned tiles are drawn from what the device last saw, so their first frame is their final frame

#### Scenario: A pane whose numbers have not landed draws the layout they will land in
- **GIVEN** a pane whose content comes from a fetch (the dashboard: nine KPI cards and a time-series chart, from `/api/dashboard/kpis` and `/api/dashboard/timeseries`)
- **WHEN** it mounts before either answer has arrived
- **THEN** it SHALL draw its final geometry with the cards in the "no source" state they already speak, never a centred spinner that is later replaced by the whole layout
- **AND** on a RETURN the numbers SHALL come from the device's local copy, together with the metric and range they were drawn for, so the first frame is the frame the reader left
- **AND** an indicator that comes and goes on its own clock (a refresh glyph, a liveness dot) SHALL keep its box, or sit where nothing follows it

#### Scenario: Topic switch has no visible layout shift
- **GIVEN** a topic is selected
- **WHEN** user clicks another topic
- **THEN** Cumulative Layout Shift (CLS) is less than 0.1
- **AND** no white flash occurs during transition

#### Scenario: Initial page load has no white flash
- **GIVEN** the app loads for the first time
- **WHEN** the page renders
- **THEN** no background color change from white to dark is visible (dark background applied before first paint)

#### Scenario: Sidebar toggle does not cause content shift
- **GIVEN** the sidebar is visible
- **WHEN** user toggles sidebar
- **THEN** main content resizes smoothly without jumping

#### Scenario: Panel split does not cause layout shift
- **GIVEN** a single panel view
- **WHEN** user splits right/down
- **THEN** no visible content jump occurs during split animation

#### Scenario: UI is visually stable after topic switch
- **GIVEN** a topic is loaded
- **WHEN** 2 seconds pass after the switch
- **THEN** less than 2% of pixels change between screenshots
- **AND** no text content flickers or changes

#### Scenario: No DOM thrashing during initial load
- **GIVEN** the app has finished loading (networkidle)
- **WHEN** 3 seconds pass
- **THEN** fewer than 50 DOM mutations occur
- **AND** no "Connecting" or loading text appears and disappears repeatedly

#### Scenario: UI is visually stable after sidebar toggle
- **GIVEN** the sidebar has been toggled
- **WHEN** 2 seconds pass
- **THEN** less than 2% of pixels change between screenshots

#### Scenario: Chat message list does not shift on new message
- **GIVEN** user is reading messages at bottom
- **WHEN** a new message arrives
- **THEN** existing messages do not shift position

### Requirement: PERF-02 — Load Performance

The system SHALL load within acceptable time thresholds and SHALL NOT block the main thread with long tasks during normal user interaction.

#### Scenario: App loads within 3 seconds
- **GIVEN** a fresh page load
- **WHEN** navigation completes
- **THEN** DOMContentLoaded fires within 3000ms

#### Scenario: Topic switch completes within 500ms
- **GIVEN** a topic exists with messages
- **WHEN** user clicks the topic
- **THEN** the chat content is visible within 500ms

#### Scenario: A long chat opens within the same budget as any other gesture
- **GIVEN** a chat of 1,300 messages and 3 MB of steps that this device never opened
- **WHEN** the person clicks its tab
- **THEN** its last message is painted within 100 ms at the median and 250 ms at the most
- **AND** on the server the first page of its history costs no more than twice the ratio measured against the same reads made by hand on one connection

#### Scenario: No render-blocking resources after initial load
- **GIVEN** the app is loaded
- **WHEN** user interacts
- **THEN** no long tasks (>50ms) block the main thread during normal interaction

#### Scenario: The command palette veil dims without blurring
- **GIVEN** a desktop window
- **WHEN** the command palette is open
- **THEN** its veil applies no backdrop filter, so a keystroke repaints the card without filtering the app behind it again

Il codice di una pane APERTA non è un chunk pigro. Ogni corpo di pane è un
`React.lazy`, giusto per una pane mai aperta; per quella che si sta guardando al
ricarico il chunk SHALL essere chiesto al boot, dallo snapshot locale, prima che
React monti — e questo SHALL valere anche per i TILE di un project window
(terminale, browser, albero dei file, git, dashboard, log di processo), che il
pane-store non elenca: stanno nel record locale del progetto
(`topics-project-panes-<hash>`). Misurato il 05/09/2026 sullo stato reale del
desktop: ogni tile di ogni project window disegnava uno spinner per 220-240 ms a
ogni ricarico, perché nessuno aveva chiesto il suo chunk. Il ripiego HTTP dello
snapshot del pane-store SHALL leggere la SOLA chiave che gli serve
(`/api/ui-state/pane-store-v2`), non l'intero store (413 chiavi, 276 KB).

Un chunk già CALDO SHALL renderizzare senza confine di Suspense: `React.lazy`
sospende al primo montaggio anche quando il modulo è in cache (l'`import()`
della factory si risolve in un microtask, il confine committa il fallback, il
corpo arriva al giro dopo). Misurato: chunk chiesti a 110 ms e in cache, primo
frame del guscio a 224 ms, e i tile disegnavano comunque lo spinner per 136 ms.
Il preload SHALL ricordare il modulo risolto per identità del loader, e il
wrapper (`lazyWarm`) SHALL leggerlo al montaggio: caldo → corpo nello stesso
passaggio; freddo → `React.lazy` come prima. La scelta SHALL essere presa una
volta per istanza montata, per non rimontare una pane quando il chunk si scalda.
Poiché un chunk in cache si risolve comunque in un task SUCCESSIVO al primo
render di React, il primo render SHALL aspettare che i chunk caldi si risolvano,
con un tetto (300 ms): oltre il tetto l'app renderizza lo stesso e i confini
fanno il loro mestiere. Senza snapshot locale non c'è niente da aspettare.

#### Scenario: i tile di un project window non mostrano lo spinner al ricarico
- **GIVEN** un project window con un terminale e un browser nel suo record locale
- **WHEN** la pagina si ricarica
- **THEN** i chunk del terminale e del browser sono chiesti al boot, insieme a quelli delle pane del pane-store
- **AND** un record locale illeggibile lascia il project window ai suoi chunk pigri, senza fermare il boot

#### Scenario: un chunk caldo non passa dal fallback
- **GIVEN** un chunk di pane già risolto dal preload
- **WHEN** la pane monta
- **THEN** il corpo è nel primo passaggio di render, senza fallback
- **AND** un chunk freddo passa ancora da `React.lazy` e il confine mostra il suo fallback

#### Scenario: la sidebar, la griglia e la chat stanno fuori dal chunk iniziale ma arrivano calde
- **GIVEN** `TopicTree`, `PanelGrid` e `ChatPane` sono chunk a parte, caricati con `retryingChunk`
- **WHEN** l'app si avvia
- **THEN** il primo frame aspetta i loro chunk insieme a quelli delle pane, dentro lo stesso tetto
- **AND** `ChatPane` si chiede solo se una chat è fra le pane a schermo
- **AND** `check:bundle` tiene il chunk iniziale sotto 400 KB compressi

### Requirement: LEAK-01 — Una sessione lunga non accumula, e c'è un cancello che se ne accorge

Topics è una sessione lunga per costruzione: resta aperta per giorni, le pane si
aprono e si chiudono, i topic si cambiano, i messaggi arrivano in streaming. Un
leak è una **derivata**, e ogni altro cancello di questo repository misura un
punto — i byte del bundle a build time, la latenza di un gesto, i frame di uno
scroll. Per costruzione nessuno di loro può vederlo.

Il sistema DEVE:

1. **liberare le strutture per-socket alla chiusura.** Le due mappe dei client
   WebSocket (`wsClients`, `browserWsClients`) perdono la loro voce nel gestore
   di `close`, e la voce esterna della mappa sparisce quando il suo insieme si
   svuota;
2. **non dipendere solo da `close`.** Una rottura TCP semi-aperta (laptop che
   dorme, rete che cade) non fa scattare `close`: un heartbeat DEVE mietere i
   socket senza pong, altrimenti la pulizia non gira mai;
3. **annullare i timer che ha creato** — il timer di riconnessione
   dell'EventSource del browser remoto, e i tre timer di stream (soft, grace,
   hard);
4. **misurare la crescita nel tempo** su un banco che ripete cicli di
   interazione, e giudicarla contro un budget per heap, nodi DOM e listener;
5. **liberare le strutture per-contesto quando una pane browser se ne va**, e
   per OGNI via d'uscita, non solo per quella esplicita. `BrowserService` tiene
   sette registri chiavati per `contextId`, e il richiamo `onDestroy` è l'unico
   modo in cui i registri che vivono in ALTRI moduli (la cache degli elementi di
   `browser_observe`, l'istantanea dei riferimenti, il contatore delle chiamate
   di visione) possono rimpicciolirsi. Un contesto ricreato con lo STESSO id su
   una cache non svuotata non è solo memoria: è un `browser_act` che risolve un
   riferimento della pagina morta.

Il cancello DEVE poter diventare rosso: un banco che non ha mai fallito non è un
banco.

> Nota su cosa esisteva già, perché questo requisito non introduce
> comportamento. Il banco (`tests/e2e/long-session-growth.spec.ts`) e il cancello
> (`scripts/check-session-growth.ts`) erano scritti, funzionanti e **senza
> requisito che li nominasse** — la terza volta che questa forma compare in una
> sola notte. Verificato il 25/08/2026: sulla misura registrata la sessione resta
> piatta (heap x1.32 su budget x1.51, DOM x1.13 su x1.3, listener x1.10 su x1.2),
> e su una misura sintetica con un leak il cancello esce rosso nominando heap e
> listener.

#### Scenario: un socket chiuso non lascia la sua voce

- **GIVEN** un client WebSocket registrato in una delle due mappe
- **WHEN** il socket si chiude
- **THEN** la sua voce è rimossa, e la voce esterna sparisce se l'insieme si svuota

#### Scenario: un contesto browser che se ne va svuota anche le cache di fuori

- **GIVEN** un contesto browser vivo, con le sue voci nei registri per `contextId`
- **WHEN** il contesto se ne va, sia per chiusura esplicita sia perché la sua
  pagina è morta e `getOrCreate` scarta la voce
- **THEN** tutti i registri per-contesto tornano dov'erano e `onDestroy` scatta
  una volta per contesto, così una ricreazione con lo stesso id non trova
  un'istantanea vecchia

#### Scenario: un socket semi-aperto viene mietuto

- **GIVEN** un socket che non risponde al ping oltre la soglia
- **WHEN** l'heartbeat gira
- **THEN** il socket è rimosso dalla mappa e chiuso

#### Scenario: la crescita oltre il budget è rossa e dice dove guardare

- **GIVEN** una misura in cui heap o listener crescono oltre il budget
- **WHEN** il cancello la giudica
- **THEN** esce non-zero, nomina la grandezza sfondata e indica dove cercare

#### Scenario: una sessione sana resta piatta

- **GIVEN** una misura di cicli ripetuti entro i budget
- **WHEN** il cancello la giudica
- **THEN** esce zero

#### Scenario: una pagina nativa inattiva si libera solo sotto pressione

- **GIVEN** una pane browser nascosta e non trattenuta da almeno 10 minuti
- **WHEN** il verdetto di memoria sostenuta è attivo e l'impostazione è accesa
- **THEN** la pane viene smontata e al ritorno ricarica l'URL persistito con un avviso
- **AND** una pane visibile, trattenuta, più recente di 10 minuti o con l'impostazione spenta resta montata

### Requirement: LEAK-02 — La crescita del renderer ha una barra, in byte e in footprint

Il processo che disegna la app (`com.apple.WebKit.WebContent` sotto il guscio
Tauri) il 27/11/2026 è arrivato a **2337 MB di footprint dopo 9 h 34 min** di
sessione, il più grosso del Mac, con lo swap a 6,7 GB su 7: la macchina ha
tenuto ferme cinque card per mancanza di memoria. Nessun cancello se ne è
accorto, perché LEAK-01 misura la **sessione lunga del server** e i budget del
bundle misurano i byte a build time: la crescita del renderer nel tempo non era
misurata da niente.

Il sistema DEVE misurarla su **due assi**, perché nessuno dei due si vede dove
si vede l'altro:

1. **i byte dell'heap, in CI.** Un giro di churn (apri, visita e chiudi N
   topic) ripetuto a tetto di residenza già raggiunto DEVE lasciare l'heap
   piatto. La lettura va presa dopo una raccolta forzata
   (`HeapProfiler.collectGarbage` e poi `Runtime.getHeapUsage` via CDP):
   forzarla è ciò che separa la spazzatura non ancora spazzata, che è rumore,
   dagli oggetti ancora raggiungibili, che sono la perdita. È un **limite
   inferiore** del footprint: non vede i layer di CoreAnimation né le immagini
   decodificate, quindi una crescita che vede è vera, mentre un heap piatto non
   assolve il footprint;
2. **il footprint del renderer, sulla macchina vera.** Un comando a mano
   (`bun run check:renderer-growth`) DEVE campionare `footprint -p` del
   renderer più grosso per alcuni minuti e uscire **non-zero** se la pendenza
   supera una soglia scritta. Il giudizio DEVE stare in una funzione pura,
   provata con serie registrate: una barra che gira solo su macOS, con la app
   aperta, non ha altro modo di avere dei test.

Il cancello DEVE poter diventare rosso: la prova è una serie sintetica con la
pendenza osservata (circa 4 MB/min) che esce rossa, e una curva piatta che esce
verde.

#### Scenario: un giro in più non lascia byte dietro

- **GIVEN** il giro di churn ripetuto con il tetto di residenza già raggiunto
- **WHEN** l'heap è letto dopo una raccolta forzata, a ogni giro
- **THEN** la crescita per giro resta sotto il budget scritto, e sopra il budget il test è rosso nominando i byte

#### Scenario: la pendenza del footprint oltre la soglia è rossa

- **GIVEN** una serie di campioni di footprint del renderer che sale oltre la soglia al minuto
- **WHEN** il giudizio la valuta
- **THEN** esce non-zero e dice la pendenza misurata, la soglia e il pid del renderer

#### Scenario: una curva piatta esce verde, e una serie troppo corta non giudica

- **GIVEN** campioni entro la soglia, oppure meno campioni del minimo
- **WHEN** il giudizio li valuta
- **THEN** la curva piatta esce zero, e la serie troppo corta lo dice invece di dare un verdetto

### Requirement: LEAK-03 — Un click su una tab già aperta non riscrive lo store dei pannelli

Il renderer salvava l'intero snapshot `pane-store-v2` in `localStorage` a ogni
cambio di tab, anche quando nulla di persistito era cambiato: 161 scritture su
160 click. WebKit non fa il checkpoint del WAL mentre la sessione vive, quindi
le scritture ripetute gonfiano la memoria del processo, non solo il disco. Il
difetto stava nell'osservare `lastSeq` (che si muove a ogni azione) invece di
`localSeq` (che si muove solo quando cambia lo stato da persistere).

Il sistema DEVE osservare `lastSeq` (anche gli aggiornamenti remoti, che non
muovono `localSeq`, devono arrivare a `localStorage`) ma scrivere solo quando il
CONTENUTO dello snapshot, senza il contatore `lastSeq` e senza `savedAt`, è
diverso dall'ultimo scritto. Il flush di uscita (pagehide, visibilitychange)
DEVE scrivere sempre: la chiave è condivisa da tutte le finestre della stessa
origine e un'altra finestra può averla sovrascritta, quindi la memoria
dell'ultimo scritto non è affidabile e le bozze di questa finestra andrebbero
perse. L'ultimo contenuto scritto si aggiorna solo dopo un `setItem` riuscito.
La prova DEVE essere il conteggio delle scritture (test unit nel tier delle PR)
più la pendenza dell'RSS del processo web sullo stesso giro (informativa,
notturna, solo webkit).

#### Scenario: un giro di switch scrive al massimo una volta

- **GIVEN** 16 tab aperte e un giro di 10 cambi di tab
- **WHEN** si contano le scritture di `pane-store-v2`
- **THEN** le scritture sono al massimo quelle di una finestra di debounce (2 nell'e2e) e un cambio di contenuto vero scrive

#### Scenario: un'altra finestra ha sovrascritto la chiave

- **GIVEN** un'altra finestra ha sostituito `pane-store-v2` con uno snapshot che questa scarta
- **WHEN** questa finestra esce (flush di uscita)
- **THEN** riscrive il proprio stato, bozze comprese

### Requirement: LEAK-04 — Una callback che pulisce DEVE scattare una volta per ogni contesto che se ne va

`BrowserService` riceve un `onDestroy(contextId)`, e il server ci appende lo
svuotamento di tutto ciò che tiene per `contextId`: la cache degli elementi di
`browser_observe`, la cache degli snapshot dei ref, il contatore delle chiamate
vision. Quelle mappe vivono in altri moduli e **non hanno altro modo di
rimpicciolire**: se la callback non scatta, non le pulisce nessuno.

Quindi la domanda che conta non è «la callback è scritta giusta», è «scatta
tutte le volte». Un contesto può andarsene in più modi, e la chiusura pulita è
solo uno di quelli.

Il sistema DEVE far scattare `onDestroy` **una volta per ogni contesto che
lascia il servizio, qualunque sia la strada** — chiusura esplicita, sfratto,
disconnessione del browser sottostante — e la prova DEVE essere un conteggio, non
un'ispezione: N cicli per ciascuna strada, e il numero di callback osservate
confrontato col numero di contesti usciti. Una callback che scatta zero volte e
una che ne scatta due sono difetti diversi, e un contatore li distingue
entrambi; leggere il codice non distingue nessuno dei due.

#### Scenario: chiusura esplicita di un contesto

- **GIVEN** N contesti creati e chiusi uno alla volta con `destroyContext`
- **WHEN** i cicli sono finiti
- **THEN** le callback `onDestroy` osservate sono N, quanti i contesti usciti, e non resta nessun contesto vivo

#### Scenario: sfratto di un contesto con la pagina morta

- **GIVEN** un contesto la cui pagina è morta, riaperto N volte sotto lo stesso id
- **WHEN** `getOrCreate` trova la pagina morta e scarta la voce
- **THEN** la callback scatta una volta per ogni voce scartata, con quell'id

#### Scenario: chiusura dell'intero servizio

- **GIVEN** N contesti aperti
- **WHEN** il servizio si chiude
- **THEN** le callback osservate sono N e nessun contesto resta in lista

### Requirement: LEAK-05 — `window.matchMedia` è un'ALLOCAZIONE, e va chiesta una volta per query

`window.matchMedia(q)` sembra una lettura e non lo è: il `MediaQueryList` che
restituisce viene registrato presso il media query matcher del documento, che
lo tiene. Chiamarla dentro un render vuol dire coniare una lista nuova a ogni
giro, e nessuno le raccoglie.

Misurato su questa app: gli oggetti `MediaQueryList` vivi sono passati da 379 a
1120 in 104 minuti con la macchina ferma e nessuno che la toccasse.

Il sistema DEVE tenere **una sola lista per query per l'intera sessione**
(`client/src/lib/mediaQuery.ts`), e ogni chiamante DEVE passare di lì invece di
chiamare `window.matchMedia` inline.

Il cancello DEVE misurare la PENDENZA, non il totale: si sostituisce
`window.matchMedia` con un finto che conta, si montano e smontano i hook N
volte, e si asserisce che il conteggio smetta di crescere coi cicli. Un totale
assoluto passerebbe anche con un leak lento, che è esattamente la forma del
difetto che questo requisito esiste per prendere.

#### Scenario: cicli di mount e unmount dello stesso hook

- **GIVEN** `window.matchMedia` sostituito da un finto che conta le allocazioni
- **WHEN** il hook è montato e smontato N volte con la stessa query
- **THEN** il conteggio smette di crescere coi cicli: una sola lista per quella query

#### Scenario: una query diversa ha la sua lista

- **GIVEN** query diverse chieste una volta ciascuna
- **WHEN** il conteggio è letto
- **THEN** ogni query ha la propria lista, quindi la memoizzazione non è un mutismo

#### Scenario: il controllo che può fallire

- **GIVEN** lo stesso finto che conta
- **WHEN** `window.matchMedia` è chiamata inline N volte
- **THEN** il conteggio cresce di N, e il cancello sarebbe rosso senza la memoizzazione

### Requirement: COALESCE-01 — Il primo evento NON aspetta, la raffica costa DUE letture

Chi ha appena mosso qualcosa NON SHALL aspettare: il primo evento di una raffica
SHALL far partire la lettura SUBITO. Gli eventi che arrivano nella stessa finestra
SHALL costare UNA seconda lettura in coda, non una per evento.

La lettura finale SHALL avvenire sempre DOPO l'ultimo evento della finestra:
altrimenti è la penultima verità a restare sullo schermo. Nessun evento durante la
finestra SHALL significare nessuna lettura in coda. Chiusa la finestra, un evento
nuovo SHALL ripartire subito.

Una risposta SUPERATA NON SHALL scrivere sopra una più recente: due letture che
tornano invertite SHALL lasciare nello store quella emessa per ULTIMA. È il difetto
che non si vede — lo schermo mostra un dato vecchio e sembra solo lento.

Lo smontaggio SHALL spegnere la coda e ogni evento successivo: un lettore smontato
NON SHALL scrivere.

Un errore in una lettura NON SHALL bloccare quelle successive.

#### Scenario: ventiquattro eventi nella stessa finestra
- **GIVEN** una raffica di eventi ravvicinati
- **THEN** SHALL costare due letture, non una per evento

#### Scenario: due letture che tornano invertite
- **GIVEN** la risposta più vecchia che arriva per ultima
- **THEN** nello store SHALL restare quella emessa per ultima

### Requirement: STORAGE-WAL-01 — Una cache di localStorage non si riscrive uguale, e non si riscrive a ogni cambiamento

Il costo di `localStorage` in WebKit non è quanto ci tieni, è **quante volte lo
riscrivi**: il database sta in modalità WAL e WebKit non fa checkpoint finché la
sessione della webview vive, quindi ogni `setItem` appende al giornale tutte le
pagine che sporca. Misurato sulla macchina di chi usa la app il 2026-09-05:
`localstorage.sqlite3-wal` a **5,92 GB**, in crescita di circa 100 MB al giorno,
con `topics-cache` (~1 MB) riscritta a ogni cambiamento dello stato dei topic.

Una cache che serve solo a dipingere il primo fotogramma del prossimo
caricamento SHALL essere scritta attraverso uno scrittore che:

- COALESCE una raffica di scritture in UNA sola, con finestra FISSA dalla prima
  scrittura della raffica. Una finestra scorrevole NON SHALL essere usata:
  mentre un agente aggiorna lo stato di continuo non scatterebbe mai, ed è
  proprio l'ora che va persistita.
- SALTA la scrittura quando i byte sono identici a quelli già memorizzati. Il
  confronto SHALL passare da `getItem` e non da una variabile in memoria: la
  chiave è condivisa fra le finestre, e una memoria locale non vede la
  scrittura dell'altra finestra.
- SCARICA il pendente su `pagehide` e quando il documento diventa nascosto, così
  che chiudere la finestra non perda l'ultimo stato.

La LETTURA al boot NON SHALL cambiare: il primo fotogramma continua a leggere la
cache dal dispositivo, e il ritardo della scrittura non SHALL introdurre nessuno
spostamento di layout al ricarico (vedi PERF-01).

Una cache che non serve al primo fotogramma NON SHALL essere scritta affatto: la
metà archiviata dei topic è così (vedi la spec `topics`), e la sua chiave lasciata
da una build precedente SHALL essere rimossa una volta sola al caricamento.

#### Scenario: una raffica di scritture nella stessa finestra
- **GIVEN** cento scritture consecutive della stessa chiave, dopo la prima
  scrittura della sessione
- **THEN** SHALL raggiungere il giornale UNA sola volta, con l'ultimo valore
  (uno scrittore con prima scrittura immediata aggiunge quella sola, in testa)

#### Scenario: lo stesso identico contenuto
- **GIVEN** un valore uguale byte per byte a quello già memorizzato
- **THEN** nessun `setItem` SHALL essere eseguito

La finestra SHALL essere commisurata a quanto spesso il valore cambia davvero,
non solo alla raffica. Le righe della board cambiano a ogni fotogramma di un
agente (token, tempo, avanzamento dei check), quindi con agenti al lavoro ogni
finestra da 2 s porta un cambiamento vero: misurato il 15/09/2026, con il
giornale di WebKit a 3,2 GB e in crescita di 11 MB al minuto,
`board-rows-cache:all` era riscritta 289 volte in 12 minuti, 363 KB ciascuna,
il 95% dei byte. La copia delle righe di una board (globale E di progetto)
SHALL quindi essere scritta al massimo una volta al minuto, con la PRIMA
scrittura della sessione immediata, così che un ricarico subito dopo la prima
lettura dipinga ancora dalla copia.

Una mappa riscritta a ogni segnalazione di un valore UGUALE SHALL saltare la
scrittura in partenza: la mappa delle origini dei browser di progetto
(`topics-browser-origin-v1`) era riscritta una volta al secondo da due pane
ferme sullo stesso indirizzo, 642 volte in 12 minuti.

#### Scenario: una board con agenti al lavoro
- **GIVEN** le righe della board che cambiano più volte al secondo
- **THEN** la copia locale SHALL essere scritta subito la prima volta e poi al
  massimo una volta al minuto, e SHALL comunque essere scaricata su `pagehide`
  e a documento nascosto

#### Scenario: un browser fermo sullo stesso indirizzo
- **GIVEN** la stessa origine (progetto, indirizzo, titolo) segnalata di nuovo
- **THEN** nessun `setItem` SHALL essere eseguito

### Requirement: FPS-01 — Il numero dei fotogrammi è VERO, e a riposo la sonda DORME

Il frame rate riportato SHALL essere quello VERO, senza lo scarto di uno che nasce
dal contare i confini invece degli intervalli: se il numero mente, ogni diagnosi
che ci si appoggia parte storta.

A RIPOSO la sonda SHALL DORMIRE fra una raffica e l'altra — è tutto il punto di non
contare i fotogrammi a tempo pieno. Una raffica a riposo SHALL chiudersi dopo 24
fotogrammi (o 400 ms, il primo che arriva): su uno schermo a 120 Hz la sonda
SHALL NOT chiedere più fotogrammi che a 60. In modalità attiva le finestre consecutive
SHALL concatenarsi senza perdere un fotogramma al cambio.

Lo smontaggio SHALL fermare il ciclo.

La sonda NON SHALL misurare quando la finestra è visibile ma NON a fuoco. Senza il
modo di sapere se la finestra è a fuoco SHALL CONTINUARE a misurare, invece di
spegnersi in silenzio: una sonda spenta che sembra accesa è peggio di una sonda
che misura di più.

#### Scenario: schermo fermo
- **GIVEN** nessun cambiamento sullo schermo
- **THEN** la sonda SHALL dormire fra una raffica e l'altra

#### Scenario: finestra visibile ma non a fuoco
- **GIVEN** la finestra in secondo piano ma visibile
- **THEN** NON SHALL essere misurato niente

### Requirement: FOOTPRINT-01 — Due metà non misurate NON fanno zero

L'impronta di memoria SHALL sommare il lato del dispositivo e il lato del server, e
quando UNA delle due non è misurabile il totale SHALL essere dichiarato PARZIALE,
non ridotto in silenzio.

**Quando NESSUNA delle due è misurata NON SHALL uscire un numero.** Zero megabyte e
zero per cento sono affermazioni, e sono false: dicono «non consuma niente» dove la
verità è «non lo so». Un'app FERMA invece misura zero davvero, e quello zero SHALL
restare, non sparire.

Gli script SHALL essere esclusi dal totale.

Lo smorzamento SHALL attenuare l'oscillazione del lato server. Un campione MANCANTE
NON SHALL entrare nella media come zero, e lo stesso campione letto due volte NON
SHALL far avanzare la media: sono i due modi in cui una media si racconta una
storia.

L'etichetta della metrica SHALL dichiarare COSA è stato misurato.

#### Scenario: nessuna delle due metà misurata
- **GIVEN** né il dispositivo né il server misurabili
- **THEN** NON SHALL uscire nessun numero

#### Scenario: lo stesso campione due volte
- **GIVEN** una lettura ripetuta identica
- **THEN** la media NON SHALL avanzare

### Requirement: LAT-AI-01 — Il banco della latenza AI dichiara COSA ha misurato, e cosa no

Il riassunto SHALL riportare la MEDIANA, l'INTERVALLO e il numero di campioni, e
SHALL RIFIUTARE di fare la media di niente.

La tratta del modello SHALL DIRE che la modalità predefinita non ha chiamato
nessun modello, invece di riportare zero millisecondi: zero è un'affermazione, e
in quel caso è falsa. Quando il modello vero era richiesto e nessuno ha risposto,
SHALL essere NOMINATO il modello sintetico usato al suo posto. Se un modello ha
risposto alla sonda ma nessun campione ha prodotto un pezzo, SHALL essere detto.

Il rapporto SHALL scrivere un record che il giudice legge e accetta, SHALL
nominare la modalità, SHALL deduplicare i modelli visti, e SHALL tenere il corpo
della richiesta come una MISURA di dimensione.

**Il rapporto SHALL portare gli inceppamenti INIETTATI**, o una corsa di
falsificazione — fatta apposta per essere lenta — verrebbe letta come una linea di
partenza. E una corsa che HA chiamato un modello SHALL dirlo nel proprio output.

#### Scenario: la modalità predefinita
- **GIVEN** una corsa che non chiama nessun modello
- **THEN** SHALL dichiararlo, e NON SHALL riportare zero millisecondi

#### Scenario: una corsa di falsificazione
- **GIVEN** degli inceppamenti iniettati
- **THEN** il rapporto SHALL portarli

### Requirement: LAT-AI-02 — Il giudice della latenza AI diventa rosso per il motivo GIUSTO

Il giudice SHALL passare quando ogni tratta sta dentro il proprio budget, e SHALL
fallire NOMINANDO la tratta e i campioni. SHALL fallire sulla mediana, e SHALL
fallire anche su UN SOLO campione cattivo con la mediana a posto.

**Una tratta NON MISURATA SHALL essere un fallimento, MAI un passaggio**, e lo
stesso vale per una tratta ASSENTE dal file: sono i due modi in cui un banco di
latenza si racconta di essere veloce.

Il modello NON SHALL far fallire una corsa ordinaria solo perché nessun modello è
stato chiamato; SHALL uscire con un codice PROPRIO quando il modello vero era
richiesto e nessuno ha risposto; e un numero del modello NON SHALL MAI essere
dichiarato fuori budget, perché un budget non ce l'ha.

Il corpo della richiesta SHALL essere giudicato per DIMENSIONE, non per durata, e
SHALL passare esattamente AL tetto.

La corsa SHALL dire ad alta voce se ha SPESO: libera o a pagamento, nominando il
modello, e SHALL dichiarare quando i numeri vengono da una corsa di
falsificazione.

Il rapporto SHALL nominare la MACCHINA: un numero di latenza senza macchina non
significa niente. Gli argomenti SHALL avere ogni inceppamento a zero per difetto,
e un inceppamento che non è un numero positivo SHALL essere RIFIUTATO invece di
far girare in silenzio una linea di partenza.

#### Scenario: una tratta mai misurata
- **GIVEN** una tratta assente dalla misura
- **THEN** SHALL essere un fallimento

#### Scenario: un solo campione oltre il budget
- **GIVEN** mediana dentro il budget e un campione fuori
- **THEN** SHALL fallire

### Requirement: LAT-UI-01 — Un banco che non ha misurato lo DICE, e uno zero è una bugia

Il rapporto SHALL pubblicare ogni gesto su una misura sana, SHALL marcare come
LETTI — non misurati qui — i gesti che vengono da un'altra fonte, SHALL dire
quando due gesti sono lo STESSO gesto, e SHALL scrivere di cosa è FATTA
l'apertura a freddo, non solo quanto dura. Quando la costante del sipario non si
trova, SHALL ammetterlo invece di indovinare.

I volumi della bacheca SHALL essere ordinati per DIMENSIONE e non per stringa, e
accanto a ogni numero SHALL essere detto quante card sono davvero arrivate a
schermo.

**Senza misura SHALL uscire NON MISURABILE, non un rapporto coi buchi.** Uno ZERO
SHALL essere chiamato BUGIA, non un'app velocissima. Un gesto MANCANTE SHALL
essere un'accusa, non un silenzio.

Una misura presa PRIMA di questa corsa SHALL essere RIFIUTATA, e così una senza
istante quando la freschezza è richiesta; una presa dopo l'inizio SHALL essere
accettata.

La corsa SHALL dire quando i numeri vengono da una corsa DELIBERATAMENTE
rallentata, e SHALL stampare la MACCHINA: un tempo di avvio senza macchina è un
numero che non parla di niente.

Il confronto con la corsa inceppata SHALL essere verde quando OGNI gesto ha
notato il difetto iniettato, e rosso sull'UNICO che non si è mosso. SHALL
rifiutare un riferimento che era esso stesso inceppato, una corsa inceppata che
non porta l'inceppamento richiesto, e SHALL NOMINARE un gesto SPARITO invece di
saltarlo.

La lettura di una misura SHALL rifiutare un documento valido di FORMA sbagliata.

#### Scenario: nessuna misura
- **GIVEN** nessun artefatto di misura
- **THEN** SHALL uscire «non misurabile», non un rapporto con dei buchi

#### Scenario: un gesto sparito dalla corsa inceppata
- **GIVEN** un gesto presente nel riferimento e assente nell'inceppata
- **THEN** SHALL essere nominato

### Requirement: MEM-BENCH-01 — Il banco della memoria sbaglia in SILENZIO, e questi sono i tre modi

Un banco fallisce rumorosamente quando non riesce ad accendere un server.
Fallisce in SILENZIO quando la camminata sull'albero perde un ramo, quando il
controllo di piattaforma ricade su una metrica che nessuno ha nominato, e quando
la pendenza è calcolata da punti che non stanno su una retta: in ognuno di quei
casi un numero viene stampato lo stesso, ed è sbagliato.

La metrica SHALL essere quella che ciascuna piattaforma può rispondere
ONESTAMENTE, e SHALL essere restituito NIENTE invece di una metrica che non si
può difendere.

La lettura della tabella dei processi SHALL conservare l'intera riga di comando,
spazi compresi, e SHALL saltare ciò che non è una riga di processo.

La camminata SHALL raggiungere i NIPOTI — è lì che la memoria sta davvero — SHALL
unire radici sovrapposte senza contare due volte lo stesso processo, SHALL
scartare una radice assente dalla tabella invece di inventarla, SHALL TERMINARE su
un ciclo, NON SHALL mai contare il processo iniziale, e SHALL trovare il ponte
staccato dal suo socket senza contare chi lo cerca.

**La pendenza è il numero per cui il banco esiste.** SHALL recuperare il costo
marginale da punti su una retta, SHALL riportare una qualità di adattamento BEN
SOTTO il massimo quando i punti non stanno su una retta, SHALL pubblicare i passi
CONSECUTIVI e non solo la retta adattata, SHALL ORDINARE i punti prima di
adattare — così l'ordine di misura non cambia la risposta — e SHALL dire NIENTE
invece di zero quando le prove non bastano. Un insieme piatto SHALL essere
pendenza zero con adattamento perfetto, non una divisione per zero.

La mediana SHALL resistere a un campione cattivo; i conteggi SHALL essere letti,
ordinati e deduplicati; e l'ambiente SHALL essere ripulito dalle variabili degli
strumenti, così i due lati del confronto partono puliti.

#### Scenario: punti che non stanno su una retta
- **GIVEN** misure disperse
- **THEN** la qualità dell'adattamento SHALL essere ben sotto il massimo

#### Scenario: un ciclo nell'albero dei processi
- **GIVEN** una tabella con un ciclo
- **THEN** la camminata SHALL terminare

### Requirement: BENCHREP-01 — Un buco non si stampa MAI come un numero

Un banco marcisce in modi che uno scatto di schermo non mostra: un numero perde la
macchina su cui è stato preso, una misura assente comincia a stamparsi come zero,
una riga vecchia continua a essere ripubblicata perché nessuno guarda la data.

Un buco SHALL essere PAROLE, non uno zero; uno zero MISURATO SHALL restare uno
zero, perché è stato misurato; i valori non numerici SHALL essere buchi, non
numeri; e i decimali SHALL essere al massimo due, senza zeri in coda.

L'età SHALL contare giorni interi, e un giorno illeggibile SHALL essere NIENTE,
mai zero.

Il giudice SHALL uscire: pulito quando ogni numero porta la propria macchina e il
proprio giorno; con un codice DISTINTO quando NESSUNA fonte ha prodotto un numero;
e in errore quando un numero ha perso la macchina, ha perso il giorno, porta un
giorno che non è un giorno, o è più vecchio di quanto chiesto — e in quest'ultimo
caso **la cura SHALL stare nel messaggio**. Una riga fresca SHALL sopravvivere
allo stesso controllo.

Un artefatto che esiste ma non si è potuto leggere SHALL essere un errore. Una
fonte ASSENTE SHALL essere un buco per difetto, e un errore quando tutte sono
richieste. **Un buco SENZA MOTIVO SHALL essere un errore: un buco senza motivo si
legge come una scusa.** Una riga senza numero che non lo ammette SHALL essere un
errore, e così una riga dichiarata buco che porta comunque un numero.

La tabella stampata SHALL portare macchina, giorno e sorgente SULLA RIGA, SHALL
marcare una costante COME costante — così nessuno ottimizza una decisione — SHALL
stampare il motivo sotto un buco e mai uno spazio nudo, e SHALL nominare il
comando che rilancia ogni fonte. Il formato di testo NON SHALL lasciare che un
percorso o un separatore si mangino la riga, e SHALL portare gli STESSI fatti.

L'innesto nel documento SHALL sostituire il blocco lasciando intatta la prosa, e
SHALL RIFIUTARE quando i marcatori mancano o sono incrociati.

Il costo marginale di una card SHALL essere la pendenza fra i due disegni
misurati, e NIENTE — non zero — quando ne manca uno.

La raccolta su un albero VUOTO SHALL produrre una tabella di buchi DICHIARATI e
un codice di uscita distinto, mai un verde di niente; un artefatto malformato
SHALL essere NOMINATO, non saltato; e gli assi che nessuno ha misurato SHALL
essere dichiarati anche quando ogni artefatto è presente.

#### Scenario: un buco senza motivo
- **GIVEN** una riga senza numero e senza spiegazione
- **THEN** SHALL essere un errore

#### Scenario: un albero senza artefatti
- **GIVEN** nessuna misura sul disco
- **THEN** SHALL uscire una tabella di buchi dichiarati, non un verde

### Requirement: STREAMB-01 — La forma di una raffica si legge sull'orologio della PAGINA

La raffica SHALL essere letta sull'orologio della PAGINA, non su quello di chi
pilota: sono due tempi diversi, e quello di chi pilota non sa cosa ha fatto il
disegno.

Una raffica CHIUSA sulla scadenza SHALL essere dichiarata RIMASTA INDIETRO, con
quello che è riuscita a prendere — non silenziosamente completa.

Lo spostamento di disegno NON ATTRIBUITO SHALL essere attribuito FUORI dalla
lista. Il tempo occupato NON SHALL MAI essere riportato NEGATIVO, nemmeno quando
la sonda ha superato la propria calibrazione.

La finestra tranquilla SHALL misurare la finestra e ciò che vi si è mosso, senza
un bersaglio da raggiungere, e SHALL RIFIUTARE una finestra mai trascorsa e una
pagina già rotta in partenza.

Il riassunto SHALL prendere la MEDIANA delle raffiche, non la media, e SHALL
CONSERVARE ogni corsa. SHALL unire ciò che si è mosso attraverso le raffiche, e
SHALL pretendere il supporto della misura da TUTTE.

La mediana SHALL essere un valore MISURATO su un conteggio dispari e il punto
medio su uno pari. Un rapporto con zero sotto SHALL essere NIENTE, mai zero.

Il rapporto SHALL pubblicare l'intestazione come rapporti fra lungo e corto, SHALL
portare i testimoni su cui il giudice si blocca e la manopola che segnala, e SHALL
SOLLEVARE invece di serializzare un buco dove dovrebbe esserci uno scenario.

#### Scenario: una raffica chiusa sulla scadenza
- **GIVEN** una raffica che non si è esaurita da sé
- **THEN** SHALL essere dichiarata rimasta indietro

#### Scenario: un rapporto con denominatore zero
- **GIVEN** un denominatore nullo
- **THEN** SHALL uscire niente, non zero

### Requirement: STREAMB-02 — Un pezzo di flusso costa UGUALE in un thread lungo e in uno corto

Il giudice SHALL essere verde quando un pezzo costa uguale nelle due lunghezze, e
rosso quando il costo scala con la trascrizione — sia a orologio da parete sia sul
thread principale, che sono due misure diverse e vanno guardate entrambe. Un
rapporto appena DENTRO il limite SHALL restare verde.

Il rapporto sul thread principale SHALL essere rosso solo se supera il suo limite E
il divario fra lungo e corto supera 100 µs per pezzo: su una macchina veloce si
dividono pochi microsecondi (25 contro 4, sullo stesso codice sano), mentre il
difetto più piccolo che il banco deve vedere ne aggiunge circa 500. Il rapporto
SHALL restare stampato anche quando il pavimento lo scusa. Il rapporto a orologio
da parete NON SHALL avere un pavimento.

Lo spostamento di disegno fuori dalla lista SHALL essere addebitato al flusso solo
SOPRA la linea di partenza tranquilla, e SHALL essere NOMINATO chi si è mosso.

**Un rapporto con uno zero sotto NON SHALL essere chiamato perfetto: SHALL essere
rifiutato.**

SHALL essere RIFIUTATA: una misura la cui trascrizione lunga non era lunga; una
senza NESSUN testimone della lunghezza; una il cui thread lungo non ha mai
prodotto un giro di scorrimento; una più vecchia della corsa che l'ha chiesta; una
che non sa dire quando è stata presa; e una in cui una delle due trascrizioni non
è stata misurata.

Un impedimento SHALL contare PIÙ di uno sforamento vero: prima si dice che la
misura non vale, poi si discute il numero.

Il ritmo assorbito SHALL essere dichiarato un PAVIMENTO quando il client non è
mai rimasto indietro, e il ritmo del client quando lo è; e SHALL essere riportato
il tetto trovato DAVVERO quando il client non ha tenuto il passo. Quando la misura
dei fotogrammi lunghi non è disponibile, SHALL essere detto.

Il rapporto SHALL essere NIENTE — mai zero — con denominatore nullo o con un lato
non numerico, e SHALL essere arrotondato a due decimali. La lettura SHALL
rifiutare un documento valido che non è una misura.

Una misura sola sopra un limite NON SHALL bastare per il rosso: il banco SHALL
rimisurare, e SHALL essere rosso solo ciò che supera LO STESSO limite in due
misure su tre. I limiti NON SHALL essere alzati per questo. Una prima misura
pulita SHALL essere definitiva. Sul runner di CI, a codice piatto, il rapporto
del testo vale 1,02 in mediana e supera 1,5 in 5 corse su 520 (23-26/12).

#### Scenario: il costo scala con la trascrizione
- **GIVEN** un pezzo che costa di più nel thread lungo
- **THEN** il giudice SHALL essere rosso

#### Scenario: uno sforamento che non si ripete
- **GIVEN** un rapporto sopra il limite in una misura e sotto nelle due successive
- **THEN** il banco SHALL essere verde, nominando lo sforamento non confermato

#### Scenario: un rallentamento vero
- **GIVEN** un ritardo finto che si ripete a ogni misura
- **THEN** il banco SHALL essere rosso alla seconda

#### Scenario: il thread principale lavora pochi microsecondi
- **GIVEN** 25 µs per pezzo nel lungo e 4 nel corto
- **THEN** il giudice SHALL essere verde, con il rapporto stampato

#### Scenario: il thread principale paga il difetto iniettato
- **GIVEN** 715 µs per pezzo nel lungo e 117 nel corto
- **THEN** il giudice SHALL essere rosso

#### Scenario: una misura senza testimone della lunghezza
- **GIVEN** nessuna prova che il thread lungo fosse lungo
- **THEN** SHALL essere rifiutata

### Requirement: LAT-AI-03 — «Quanto è veloce l'AI» si spezza in ciò che è nostro e ciò che non lo è

Questa app non ha un modello: pilota agenti a riga di comando attraverso un
terminale. Quindi «quanto è veloce l'AI» è una domanda su DUE cose diverse, e
tenerle insieme produce un numero che nessuno può migliorare.

La misura SHALL separare il costo di INVIO, il costo di CONSEGNA e il tempo del
MODELLO. I primi due sono nostri e hanno un budget; il terzo non è nostro e NON
SHALL avere un budget.

#### Scenario: una corsa senza modello
- **GIVEN** la modalità che non chiama nessun modello
- **THEN** SHALL essere riportato l'overhead nostro, dichiarando l'assenza del modello

### Requirement: LAT-AI-04 — Un banco che misura un turno DICHIARA quando la macchina non può chiuderne uno

La modalità che non chiama nessun modello è gratuita, ma non è priva di
provider: ogni tratto si misura fra i fotogrammi di un turno, e un turno si
chiude solo sul fotogramma finale. Sul banco isolato quel fotogramma arriva
comunque — la CLI agente c'è, non è autenticata, e risponde «Not logged in» —
ma su una macchina che quella CLI non ce l'ha non risponde nessuno.

Su otto notti di fila il banco notturno è stato rosso per questo, prova e
ritentativo, con l'errore «il turno non è mai finito». Un cancello rosso per una
ragione ambientale insegna a ignorare i rossi, ed è precisamente quello che quel
mese dimostra.

Il banco SHALL riconoscere l'ambiente CHIEDENDOGLIELO — un invio solo, con un
budget breve — e NON SHALL dedurlo da una variabile d'ambiente o da un elenco di
provider «pronti»: pronto vuol dire configurato, non raggiungibile.

Quando il server HA ACCETTATO il messaggio e NESSUN turno si è chiuso, il banco
SHALL DICHIARARSI SALTATO con una riga che nomina la causa. Qualunque altra
forma di fallimento — l'invio che non parte, il messaggio che non torna — è
NOSTRA e SHALL restare rossa.

Il riconoscimento SHALL basarsi sui FOTOGRAMMI osservati, non sul testo
dell'errore: una formulazione non è un fatto sulla macchina.

#### Scenario: runner senza CLI agente
- **GIVEN** un messaggio accettato dal server e nessun turno che si chiude
- **THEN** il banco SHALL risultare saltato, con la causa scritta

#### Scenario: il nostro percorso di invio è rotto
- **GIVEN** un messaggio che il server non conferma mai
- **THEN** il banco SHALL restare rosso

### Requirement: STREAMB-03 — Un token che arriva costa uguale, per quanto lungo sia il trascritto

Le altre misure guardano un trascritto FERMO o cronometrano un gesto. Nessuna
guarda cosa costa un token MENTRE arriva, e se quel costo cresce con il trascritto
in cui atterra.

SHALL essere misurato l'assorbimento della STESSA raffica in un trascritto LUNGO
e in uno CORTO, e il rapporto SHALL essere pubblicato in un rapporto.

La raffica SHALL essere consegnata dalla pagina stessa sulla socket dell'app, un
frame per compito, e SHALL attraversare la stessa ricezione di un frame del server
(lettura, controllo dello schema, gestori). Il pilota del banco NON SHALL spedire i
frame uno a uno: ogni sua spedizione costava in proporzione ai passi già registrati
dal test, e il rapporto misurava lui (2,4 con il lungo per primo, 0,45 a ordine
invertito, su un client piatto).

Il risultato NON SHALL dipendere da quale trascritto si misura per primo: il
riempimento delle due chat SHALL ricadere su un test che non misura niente.

#### Scenario: la stessa raffica nelle due lunghezze
- **GIVEN** un trascritto lungo e uno corto
- **THEN** SHALL essere misurato l'assorbimento di entrambi

#### Scenario: la consegna non dipende dall'ordine dei test
- **GIVEN** due trascritti riempiti prima delle misure
- **WHEN** parte una raffica
- **THEN** ogni frame SHALL arrivare ai gestori del client dalla sua socket, uno per compito, in ordine, senza una spedizione del pilota
- **AND** il primo test del banco NON SHALL misurare nessuno dei due trascritti

### Requirement: DRAGFR-01 — Il tempo di fotogramma DURANTE un trascinamento si misura, e non è il cancello

Il tempo di fotogramma MENTRE una card viene trascinata attraverso le colonne
SHALL essere misurato. Questa è la MISURA, non il cancello: il cancello è un
comando a parte, che legge ciò che questa produce.

#### Scenario: una card trascinata fra le colonne
- **GIVEN** un trascinamento completo
- **THEN** SHALL essere prodotta la misura del tempo di fotogramma

### Requirement: BOARDIDLE-01 — Le opzioni dei sensori della board stanno FUORI dal render

dnd-kit memoizza ogni sensore su `[sensor, options]`. Un oggetto di opzioni
scritto in linea rende `sensors` un array nuovo a ogni render della pane, che
ricostruisce l'InternalContext di dnd-kit, che ri-renderizza OGNI card che passa
da `useSortable` — a props identiche, quindi `memo(Card)` non trattiene niente.
Misurato il 2026-09-07: 32 card su 32 ri-renderizzate 25-29 volte in 30 secondi
di quiete, ~550 ms di JS ogni 30 s con quattro agenti al lavoro. Il difetto era
lì dal giorno in cui `memo(Card)` è stato scritto, e nessun cancello lo vedeva.

Le opzioni di ogni sensore della Kanban SHALL essere costanti di modulo, e ogni
chiamata a `useSensor` SHALL riceverle per nome. Un letterale in quella
posizione NON SHALL passare.

#### Scenario: le opzioni tornano in linea
- **GIVEN** una chiamata `useSensor` con un oggetto scritto in linea
- **THEN** il cancello SHALL essere rosso, nominando la chiamata

#### Scenario: la card resta memoizzata
- **GIVEN** la colonna della board
- **THEN** la card SHALL essere esportata avvolta in `memo`

### Requirement: IDLE-01 — A riposo NON si chiedono fotogrammi a vuoto

Con l'app ferma e niente che succede NON SHALL esserci una pompa di richieste di
fotogramma né di osservatori di dimensione.

Una chat aperta e ferma SHALL assestare la lista virtualizzata e poi TACERE. Un
terminale aperto e fermo NON SHALL chiedere fotogrammi a vuoto.

Nel guscio nativo, a finestra NASCOSTA, i canali della pane browser SHALL
tacere, e al ritorno SHALL recuperare: tacere per sempre sarebbe il difetto
opposto.

#### Scenario: una chat aperta e ferma
- **GIVEN** nessuna attività
- **THEN** NON SHALL essere chiesto nessun fotogramma dopo l'assestamento

#### Scenario: la finestra nascosta e poi di nuovo visibile
- **GIVEN** un ciclo nascondi/mostra
- **THEN** i canali SHALL tacere e poi recuperare

### Requirement: IDLE-02 — Un gesto DEVICE-LOCAL non spedisce lo stato condiviso

Ci sono gesti che cambiano solo ciò che questo dispositivo vede: cambiare
scheda (`focusedPaneId`) e cambiare Spazio attivo (`activeSpaceId`). Nessuno dei
due entra nello snapshot che parte per il server — `selectSyncableSnapshot` li
toglie — quindi il corpo che una spinta porterebbe è IDENTICO, byte per byte, a
quello che il server ha già.

Un gesto di questa classe NON SHALL armare la spinta del pane store. Il costo
che si evita non è la banda: è una scrittura su SQLite, un ricalcolo della
cascata sul server e un HYDRATE in broadcast a ogni altro client, per un
cambiamento che nessun pari può osservare. Misurato: otto click alternati fra
due schede facevano otto PUT da 68.820 B, uno ogni ~470 ms dopo il click.

Il contatore locale SHALL però continuare a muoversi: la persistenza locale ci
si abbona per scrivere subito il fuoco su disco, e un ricarico a metà del
rimbalzo non deve riaprire la scheda sbagliata. Sono due contatori distinti
proprio perché rispondono a due domande diverse: «qualcosa è cambiato qui» e
«è cambiato qualcosa che riguarda anche gli altri».

#### Scenario: otto click alternati fra due schede
- **GIVEN** due schede aperte e l'app assestata
- **WHEN** si clicca otto volte alternando fra le due
- **THEN** NON SHALL partire nessun PUT del pane store

#### Scenario: il fuoco resta scritto in locale
- **GIVEN** un cambio di scheda
- **THEN** il contatore locale SHALL salire e il fuoco SHALL essere persistito

### Requirement: IDLE-03 — «Mostra archiviate» draws a page of the archive, not all of it

With «Mostra archiviate» on, every sidebar group (the timeline, a project, a
worktree section, a state section, a space) SHALL draw at most 25 archived
chats, the most recent ones, and under them a row that draws 25 more. Every
other row stays, in the order it had: the page only drops rows. An archived chat
that is pinned or active SHALL stay visible outside the page. Turning «Mostra
archiviate» off or on SHALL start every group over at 25, and a search SHALL
show every match, unpaged.

The live database of 15/10/2026 held 1,888 archived chats, 1,244 of them in one
project: drawn whole, more than 30,000 DOM nodes against the 5,000 that the page
at rest is allowed (the budget of IDLE-01, D2 track).

#### Scenario: 2,000 archived chats stay within the DOM budget
- **GIVEN** 2,000 archived chats across two projects and the chats without one
- **WHEN** «Mostra archiviate» is on and both projects are open
- **THEN** the page SHALL hold at most 5,000 DOM nodes
- **AND** each group SHALL draw 25 archived chats

#### Scenario: the row draws 25 more, and the switch starts over
- **WHEN** the reader presses the row under a group, with the keyboard
- **THEN** that group SHALL draw 25 more archived chats
- **WHEN** «Mostra archiviate» goes off and on again
- **THEN** every group SHALL draw 25 archived chats again

#### Scenario: a page never reorders the list
- **GIVEN** a group where archived and live chats interleave
- **THEN** the rows the page keeps SHALL be in the order they had

### Requirement: PERFPANEL-01 — Il pannello dice NUMERI, e dice anche quando il numero non c'è

Il pannello SHALL aprirsi dal menu «Topics» e mostrare NUMERI, non chiavi.

*(Diceva «dalla barra di stato», e quella barra sul desktop non esiste piu': il
suo contenuto e' entrato nel menu — vedi SIDEBAR-STATUS-01. Il gesto cambia, la
regola no: si arriva ai numeri da UN posto solo, e quel posto e' dove sta scritto
il nome dell'app.)*

Quando il grosso dell'impronta è già stato compresso o mandato su disco SHALL
DIRLO, invece di lasciar credere che l'app tenga tutto in memoria. Sotto
PRESSIONE vera SHALL dire la cosa OPPOSTA — che conviene chiudere qualcosa —
perché sono due situazioni che si somigliano nei numeri e chiedono gesti opposti.

La PRIMA RIGA del menu SHALL dire quanta memoria, senza espandere il pannello.

*(Diceva «la BARRA, senza aprire niente». La meta' che contava non era «senza
aprire»: era che il numero non stesse sepolto sotto un secondo gesto, perche' un
costo che si paga per essere letto non viene letto. Quella meta' resta: la riga
chiusa del menu porta gia' il pallino del carico, la memoria e la CPU
(`metrics-total`). Cio' che si perde e' un'occhiata senza gesti, e in cambio
la colonna torna tutta ai topic; cio' che NON si perde e' l'allarme, che non e'
una statistica e SHALL restare visibile a menu chiuso — SIDEBAR-STATUS-01.)*

**Una misura PARZIALE NON SHALL produrre nessuna riga**, invece di inventarne
una: una riga con dentro mezzo dato si legge come un dato.

#### Scenario: impronta quasi tutta su disco
- **GIVEN** la maggior parte compressa o spostata
- **THEN** il pannello SHALL dirlo

#### Scenario: una misura parziale
- **GIVEN** solo una metà misurabile
- **THEN** NON SHALL comparire nessuna riga inventata

### Requirement: SCROLLFLU-01 — I fotogrammi persi scorrendo un trascritto si contano

Scorrendo un trascritto SHALL essere misurato quanti fotogrammi si perdono. È il
banco della fluidità, e produce il numero su cui il cancello decide.

#### Scenario: uno scorrimento su un trascritto lungo
- **GIVEN** un trascritto caricato
- **THEN** SHALL essere prodotto il conteggio dei fotogrammi persi

### Requirement: BOOT-NET-01 — Ogni lettura di boot parte UNA volta

Al ricarico della app, una stessa lettura (`GET` dello stesso URL) chiesta da
più componenti che montano nello stesso istante SHALL partire UNA volta sola:
chi la chiede mentre è in volo riceve la stessa risposta, e per una finestra
breve (≤ 2 s) anche chi la chiede subito dopo. Un errore o una risposta non-2xx
NON SHALL essere memorizzati: il chiamante successivo richiede alla rete.

La finestra vale per le letture di BOOT, non per una lettura che risponde a un
avviso di cambiamento: chi rilegge il feed perché un evento `task:*` glielo ha
detto, perché un lettore glielo ha chiesto o perché il socket è tornato SHALL
raggiungere il server, per quanto giovane sia l'ultima risposta. Una risposta
di prima dell'evento è la risposta sbagliata, e servita alla lettura di coda
di una raffica lascia la board indietro senza un evento successivo che la
corregga (KANBAN-06).

Il motivo è la coda: il browser tiene sei connessioni per host, e al ricarico
partivano 90 richieste `/api/*` (misurato il 05/09/2026), fino a 53 insieme —
`claude-prefs-skip` cinque volte, il roster dei terminali cinque, il feed
globale della board due, a 84 KB l'una. La `POST` della storia della chat
visibile aspettava dietro a tutte e il sipario restava su per 1,2 s.

Le scritture che ri-seminano il server alla riconnessione del socket NON SHALL
scattare alla PRIMA connessione della pagina: non è una riconnessione, e la
ri-semina ripeteva la PUT del boot, byte per byte.

Un «senza icona» verificato e persistito SHALL rinfrescare la propria data a
ogni riconferma: prima la data non si aggiornava mai, quindi dopo dodici ore
ogni ricarico ri-sondava tutti i progetti senza icona, per sempre.

#### Scenario: cinque componenti chiedono lo stesso URL nello stesso frame
- **GIVEN** cinque chiamate allo stesso `GET` prima che la prima risponda
- **THEN** SHALL partire UNA sola richiesta di rete, e ognuna delle cinque SHALL ricevere un corpo leggibile

#### Scenario: la risposta è un errore
- **GIVEN** una lettura coalescente fallita (rete o non-2xx)
- **THEN** la chiamata successiva SHALL richiedere alla rete, non ricevere l'errore memorizzato

#### Scenario: la prima connessione del socket
- **GIVEN** la pagina appena caricata che ha già scritto il proprio layout
- **THEN** l'apertura del socket NON SHALL far riscrivere lo stesso layout

### Requirement: DEVPROBE-01 — Una sonda di sviluppo NON SHALL pagare una richiesta per sapere che e' spenta

Le sonde di sviluppo (layout, heap, storage) leggono se sono armate da un flag
di `ui-state`. Aprivano una `GET /api/ui-state/<flag>` ciascuna al montaggio
della App: tre round trip incondizionati per finestra e per avvio, che
rispondono «no» quasi sempre, spesi nell'istante esatto in cui la storia della
chat vuole una delle sei connessioni che il browser da' per host (BOOT-NET-01).

La risposta viaggia gia' sul frame `ui-state:init`, che il server spinge a ogni
apertura di socket. La lettura dell'armamento SHALL quindi venire da quel
frame, e NON SHALL toccare la rete.

Una sola sottoscrizione SHALL servire tutte le sonde: se ognuna si iscrivesse
per conto proprio, un frame arrivato fra un montaggio e l'altro lo vedrebbe
solo la prima, e le altre resterebbero spente per sempre su una macchina dove
erano armate.

L'assenza di un flag, un `armed: false` e un frame senza dati SHALL valere
tutti «spenta»: una sonda che esplode su un frame vuoto e' un difetto di
sviluppo che costa un boot, non una diagnosi.

#### Scenario: la sonda chiede se e' armata
- **GIVEN** una sonda che legge il proprio flag
- **WHEN** arriva il frame `ui-state:init` che lo porta
- **THEN** la sonda SHALL sapere di essere armata
- **AND** NON SHALL essere partita nessuna richiesta di rete

#### Scenario: il frame arriva prima che l'ultima sonda chieda
- **GIVEN** un frame `ui-state:init` gia' arrivato
- **WHEN** una sonda che monta dopo chiede il proprio flag
- **THEN** SHALL leggere il valore che quel frame portava

#### Scenario: il flag c'e' e dice di no
- **GIVEN** un frame che porta `armed: false` per una sonda
- **THEN** quella sonda SHALL risultare spenta

#### Scenario: un frame senza dati
- **GIVEN** un frame `ui-state:init` privo di payload
- **THEN** ogni sonda SHALL risultare spenta, e nessuna SHALL sollevare un errore

### Requirement: ATTN-COST-01 — Il rollup di attenzione di un progetto costa i suoi FIGLI, non l'archivio

Gli aggregati per progetto (`projectAttentionTier`, `projectAttentionSubjects`,
e quindi `rollupProjectAttention` che ci è definito sopra) SHALL rispondere
leggendo i soli topic VIVI di quel progetto, non l'intera mappa dei topic.

Il motivo è la forma della mappa: l'archivio è il grosso (1.588 topic per 17
vivi, sulla postazione su cui è stato misurato), e sidebar e barra delle tab
chiamano questi aggregati una volta per progetto a ogni battito di attività di
qualunque sessione. Con la scansione piena, 1.000 chiamate costavano 21 ms fuori
dal browser e ~300 µs l'una nel profilo CDP del client fermo.

L'indice SHALL essere invalidato dall'IDENTITÀ della mappa dei topic (che il
client ricostruisce a ogni cambiamento), così un topic archiviato o riaperto
cambia risposta subito.

Le RISPOSTE non cambiano: archiviati fuori da entrambi gli aggregati,
`standalone` fuori dal tier e dentro ai soggetti, come prima.

#### Scenario: mille chiamate su una mappa fatta soprattutto di archivio
- **GIVEN** 1.500 topic archiviati e 17 vivi su 8 progetti
- **THEN** 1.000 chiamate di `projectAttentionTier` SHALL costare meno di 5 ms in tutto

#### Scenario: le stesse risposte della scansione piena
- **GIVEN** stati generati con attese, richieste di input, «visto», archiviati e standalone mescolati
- **THEN** tier e soggetti SHALL essere identici a quelli della scansione sull'intera mappa

### Requirement: LOOPLAG-01 — A stopped event loop SHALL leave a line, and a healthy one SHALL leave none

The server SHALL sample its own event loop and, whenever a tick arrives more
than one second after it was due, SHALL write ONE line naming the lag and what
was true of the process at that instant: `phys_footprint`, the compressed size
of the task, the resident size, the page-ins taken DURING the stall, and the
one-minute load average.

The lag SHALL be measured against the instant the tick was DUE, not against the
previous tick: a loop that was gone for six seconds SHALL read as six seconds.

The page-in figure SHALL be a DELTA. The cumulative count is a state and says
nothing about the window that just closed; the delta is the only one of the five
numbers that separates "the process was waiting for the disk" from "the process
was queued behind other work", and those two have different remedies.

A number that could not be read SHALL print as unknown, NEVER as zero: on a
memory figure, zero is an assertion and it is false.

Below the threshold the sampler SHALL print NOTHING. A stall line is worth
reading only in a file where a healthy minute leaves no line at all.

#### Scenario: the loop keeps its schedule
- **GIVEN** a tick late by 40 ms
- **THEN** nothing SHALL be written

#### Scenario: a stall of six seconds
- **GIVEN** a tick that arrives 6,508 ms after it was due
- **THEN** one line SHALL carry the lag, the footprint, the compressed size and the page-ins taken during it

#### Scenario: a figure the platform cannot answer
- **GIVEN** a process where `phys_footprint` is not readable
- **THEN** the line SHALL say unknown, and SHALL NOT print zero megabytes


### Requirement: LOOPLAG-03 - A stall line SHALL name the JS functions that held the loop

When the server writes a `[LAG]` line it SHALL follow it with ONE
`[LAG-PROFILE]` line from the JS sampling profiler, summarizing only the
samples taken since the previous sampler tick: the top frames where the samples
were (self) and the functions they were under (inclusive, counted once per
sample), each with its share. A tick without a stall SHALL discard its samples
and print nothing. At most 60 profile lines SHALL be written per hour, each naming at most six functions per list. The profiler SHALL be off by default and on only with `TOPICS_LAG_PROFILE=1` (it costs about 2.5% of a core at rest), and a
runtime without it SHALL boot with no profile line rather than fail.

#### Scenario: a stall inside one function
- **GIVEN** a stall whose samples sit under `heavyPhase`
- **THEN** the `[LAG-PROFILE]` line SHALL name `heavyPhase` with the largest share

#### Scenario: no stall
- **GIVEN** a tick on schedule
- **THEN** the drained samples SHALL be dropped and no profile line written


### Requirement: LOOPLAG-02 - A server whose loop stays stopped SHALL be sampled and restarted from outside

A watchdog running OUTSIDE the server process SHALL ask `/__daemon/healthz` on a
schedule. Any HTTP answer, a 401 included, means alive. When no answer arrives
for five minutes in a row it SHALL take a sample of the process once per
episode, then ask a clean restart, then the supervisor's forced restart, then
SIGKILL the old pid only if the server is still mute. It SHALL restart at most
once every thirty minutes, and a gap above three minutes between two ticks SHALL
reset the count: the silence of a sleeping machine is not a mute server.

#### Scenario: five silent minutes
- **GIVEN** a server that never answers
- **WHEN** the watchdog ticks once a minute for six minutes
- **THEN** one sample SHALL be taken and one clean restart requested

#### Scenario: a sleeping machine
- **GIVEN** a mute tick followed by a gap of thirty minutes
- **THEN** the count SHALL start again and no restart SHALL be requested

### Requirement: LOOPLAG-04 - The stall time of a log SHALL be summed per profile

A script SHALL read a server log and sum the ms of the `[LAG]` lines per profile,
pairing each with the `[LAG-PROFILE]` line of the same instant and mapping its
`under:` frames onto the known profiles (dispatcher, route, keep-awake/vacuum,
topic update, ...), heaviest first. A specific profile SHALL win over the route
table every request runs under. The topics router SHALL have a profile of its
own, apart from the other routes, below the specific ones (the topic update
runs under it and keeps its name). It SHALL leave out of the sums, and count apart,
the lines above a load ceiling (default 24), the stalls under a minimum (default
1 s) and sleep: a stall of 10 s or more that burned under 2% of it in CPU is the
machine asleep, not the server. Over a `--since`/`--until` window it SHALL print
how many real stalls remain; zero over an awake hour is the pass.

On 16/12/2026 the cures were chosen from the share of a frame in one profile;
the weight of a profile is the time it held the loop over the day.

#### Scenario: a lid closed
- **GIVEN** a `[LAG]` line of 305 s that burned almost no CPU
- **THEN** it SHALL count as sleep and SHALL NOT enter any profile's sum

#### Scenario: an hour with no real stall
- **GIVEN** a window whose stalls are all sleep, overload or under 1 s
- **THEN** the script SHALL report zero real stalls

### Requirement: TABSWITCH-01 — A switch to a resident pane is final on its first frame

A pane kept alive behind another tab (mounted, `display: none`) SHALL show its
final content on the first frame after the input that selects it, whatever the
input: a click on the tab, Ctrl+Tab and Ctrl+Shift+Tab, Cmd+1..9, the sidebar
row, the command palette. On that switch there SHALL be no spinner and no
skeleton, the pane's shell SHALL be the same DOM node (nothing remounts), no
request for the pane's own data SHALL leave, nothing in it SHALL move after the
first frame, and the switch SHALL cost a bounded number of React commits.

A hidden pane has no box, and what it measures while hidden is not a measure: a
0x0 ResizeObserver entry SHALL NOT be stored as a height (it was stored as the
composer's height, and every return to a chat painted its list 107 px too low
and then jumped, tab-switch audit 2026-09-29). A read of a thread the window
already holds from the server SHALL refresh it in the background without
raising the list's loading curtain. The chunks of every open pane SHALL be
warmed at idle after the first frame, so a first switch to a pane type does not
draw the chunk spinner.

A row of history SHALL NOT play the entrance of a message that just arrived:
the entrance belongs to a message that came in while the list was on screen,
and SHALL NOT run under `prefers-reduced-motion: reduce`.

The budgets are frame and event counts, not milliseconds: they hold on a
machine under load.

#### Scenario: back to a chat kept alive behind another tab
- **GIVEN** two chats open as tabs, one of them long enough that the rest of its history is merged while it is hidden
- **WHEN** the user comes back to it by click, Ctrl+Tab, the sidebar row or the palette
- **THEN** its last message is on screen on the first frame, with no skeleton, and does not move in the frames after
- **AND** no pane remounts, no request names that chat, and no row replays the entrance animation

#### Scenario: back to a chat whose turn ran while it was hidden
- **GIVEN** two chats open as tabs, the long one read to the bottom and then left behind the other
- **AND** a whole turn of the long chat (start, chunks, end) arrives while it is hidden, so its reply sits below the bottom the scroller kept
- **WHEN** the user clicks back to it
- **THEN** the reply is at the bottom on the first frame after the click, and does not move by a pixel in the frames after
- **AND** no pane remounts, no request names that chat, and no row replays the entrance animation

#### Scenario: back to a chat whose long reply ran while it was hidden
- **GIVEN** the same two chats, and a turn of the long one whose reply (thirty paragraphs) is taller than the viewport arrives while it is hidden
- **WHEN** the user clicks back to it
- **THEN** the end of the reply is at the bottom on the first frame after the click, and does not move by a whole pixel in the frames after, while the list measures the reply it could not measure hidden
- **AND** no pane remounts, no request names that chat, and no row replays the entrance animation

### Requirement: TABSWITCH-02 — A switch that mounts a pane never shows an empty one

A switch that has to mount the pane (a chat in another group, a pane evicted by
the residency cap) SHALL show the skeleton or the content on the first frame
after the input, never an empty pane; SHALL NOT show an empty frame between the
skeleton and the content; and SHALL NOT move the content once it is there.

#### Scenario: switching group
- **GIVEN** a chat in the current group and a chat in another group
- **WHEN** the user switches group and back
- **THEN** each chat shows its skeleton or its content on the first frame, then its content with no empty frame in between and no jump

#### Scenario: back to a chat rebuilt by a group switch
- **GIVEN** a chat seen at rest at the bottom, whose pane a group switch (or the residency cap) unmounted
- **WHEN** the user comes back to it
- **THEN** its list mounts from the sizes and offset it measured before, kept as data (a few hundred bytes), not as a mounted pane
- **AND** the skeleton lasts at most 10 frames (14 without them, 6-8 with them, measured 2026-10-01)

#### Scenario: back to a terminal the residency cap evicted
- **GIVEN** a terminal with a screen of output, pushed out of the page by the residency cap
- **WHEN** the user comes back to its tab
- **THEN** the first frame shows its last screen (the copy this device keeps) or, with no copy, the terminal skeleton
- **AND** that stays until xterm has drawn the replay, with no empty frame in between, and the replayed rows land exactly where the copy's lines were (the copy is drawn at the row height it was written at, bottom-aligned to xterm's whole rows)

### Requirement: BGSTREAM-01 — A stream frame re-renders only what shows its session

A frame of a chat's turn (`stream:start`, a token, the end) for a session that
no pane in front shows SHALL NOT re-render the application root. The chat's
per-session turn flags (loading, streaming, thinking, stopped by the user) SHALL
live outside `App`'s state, in a store with a subscription per session: the pane
that shows the session subscribes to it (a pane kept alive behind another tab
included, so its composer's Stop follows the turn), and the sidebar's live set
is fed from a subscription, not from a render of `App`.

Measured on the base (client-speed audit 2026-09-30, a copy of a real
workspace): one background `stream:start` plus one token cost 8 React commits
and 1026 component renders, `App` among the roots.

#### Scenario: a turn starts in a chat nobody is looking at
- **GIVEN** a chat in front, a second chat kept alive behind another tab, and a third open nowhere
- **WHEN** a `stream:start` and a token arrive for the second or the third
- **THEN** `App` does not render, and the component renders stay within the case's budget
- **AND** the hidden chat's composer shows Stop, and shows Send again once the turn's flag drops with no message changed

### Requirement: TABSWITCH-03 — A chat whose history was completed while hidden is final on the first frame of the return

The rest of a chat's history is merged only while its pane is hidden. The
merge re-indexes the list, so the scroll offset the pane had when it was hidden
points, over the merged list, at rows from the top of the thread. When the pane
is shown again it SHALL be placed (at the bottom, or on the row the reader had
at the top) and the rows at that place SHALL be rendered before the first frame
paints, never a frame later: the first frame of the return painted rows 29-43
of 2000 and the last message one frame after (tab-switch audit 2026-09-30).
Nothing SHALL move by a pixel or more after that frame. A frame is read after
its layout, where a pane shown again is placed, not in its animation-frame
callback, which runs before that.

#### Scenario: back to a long chat right after its first look
- **GIVEN** a chat of 2000 messages opened once on its last page and read to the bottom
- **WHEN** the user switches to another tab, the rest of its history is merged, and the user comes back
- **THEN** its last message is on screen on the first frame of the return, with no frame of other rows before it
- **AND** it does not move by a pixel or more in the frames after

#### Scenario: back to a long chat the reader had scrolled up in
- **GIVEN** a chat of 2000 messages opened on its last page, where the reader went up some 2000 px with the wheel
- **WHEN** the user switches to another tab, the rest of its history is merged above the row they were reading, and the user comes back
- **THEN** that row is on the first frame of the return at the place it had (the same row at the top, less than a pixel from its old offset), not the first row of the 400 px overscan above it
- **AND** it does not move by a pixel or more in the frames after: before, the rows were placed from sizes kept by index (stale after the merge) and moved by 72-99 px once measured, sometimes back and forth

### Requirement: TABSWITCH-04 — A tab switch never waits for the network

Switching to a tab already on the page SHALL draw its final content on the first
frame after the input, from what the client already holds (store, cache), and
SHALL read the content within 100 ms of the input, whatever the server's
latency: a slow or stalled server updates the pane afterwards and never sits in
the path of the switch.

#### Scenario: the server answers in 5 seconds
- **GIVEN** two chats open as tabs, both already read once, and every API answer delayed by 5 s
- **WHEN** the user clicks from one tab to the other and back
- **THEN** the target's last message is on the first frame after the click, read within 100 ms of the input

### Requirement: FEEDCOST-01 — The board feed costs its rows, not the width of the table

`GET /api/all-boards/tasks` is re-read by every open window on every board
event that a frame cannot settle. Building it SHALL NOT pay for work whose
result is thrown away: a per-card array of every character of an 800-character
preview to keep 240 of them, or a JavaScript object per row built the slow way
because the projection is wide. The answer SHALL stay the same: the preview cut
is the same cut, on code points, and a list row carries the same keys in the
same order with the same values.

#### Scenario: the preview cut is the same cut
- **GIVEN** strings mixing ASCII, characters of the basic plane, surrogate pairs and lone surrogates
- **WHEN** the first N code points are taken with `sliceCodePoints`
- **THEN** the result SHALL equal `Array.from(s).slice(0, N).join("")` for every N, zero and past the end included

#### Scenario: a wide row is the same row
- **GIVEN** a SELECT of more than 62 columns over every SQLite type, nulls and blobs included
- **WHEN** its rows are read with `allWideRows`
- **THEN** they SHALL deep-equal the rows of `.all()`, with the keys in the same order
- **AND** the keys SHALL come from the names the caller wrote the SELECT with, never from the order of `statement.columnNames` (Bun 1.3.8 lists it backwards past 62 columns)
- **AND** a column list that is not made of plain identifiers, no list, or a list that is not the statement's columns SHALL be read with `.all()`

#### Scenario: the feed drops only what no client reads
- **GIVEN** cards whose dispatcher bookkeeping, delegated-run ids and unread stamps all have a value
- **WHEN** the board reads `GET /api/all-boards/tasks`
- **THEN** none of the fields listed in `shared/board-feed.ts` SHALL be on a card, and every other field SHALL equal `svc.list`
- **AND** a field in that list SHALL have no reader in `client/src`, its `BoardTask` declaration aside
- **AND** a `task:updated` frame the store absorbs SHALL leave the row with the keys the feed brings, so re-reading an unchanged board publishes nothing

### Requirement: FEEDCOST-02 — A project board answers for what it draws

`GET /api/boards/:projectId/tasks?doneLimit=N` SHALL send every open card of
the board (merged child boards included) and only the N most recently closed
ones, with `doneTotal` counting every closed card. The board asks for 120 only
while no view draws a closed card: Done hidden (the default), outside the
workflow view. There the origin chips (owners, channels, «Needs you») count only
what their choice would show, so without the closed cards. With Done on screen,
and in the workflow view, the board SHALL read the whole list as before, one
request without `doneLimit` when it opens: filters, search and chips see every
closed card. Turning Done on over a capped answer SHALL send one full read, and
until it lands the flat Done column adds the missing cards to its count and to
its "show more". Past the N most recent, the capped list SHALL still carry the
closed cards the board reads with Done hidden: those whose delivery never reached
main (the Delivery control), the closed parents of its open steps, and each
project's last 50 closed cards with agent time (the countdown estimate).
Without `doneLimit` the route answers every closed card, as before.
Its rows SHALL drop the fields listed in `shared/board-feed.ts`, like the global
feed. Measured on 2026-12-15 against the real database: the topics-app board
answered 5.19 MB for 2,102 rows, 2,041 of them closed, and its compressed
answer still took 858 ms at the 95th percentile from a remote primary.

#### Scenario: a board the size of the real one stays light
- **GIVEN** a synthetic database of 9,000 tasks with the production indexes, one board holding 2,040 closed and 60 open root cards plus a merged child board
- **WHEN** the route body is built with `doneLimit=120`
- **THEN** every open card SHALL be in it, the closed ones SHALL be the 120 most recent, and `doneTotal` SHALL count them all
- **AND** no row SHALL carry a field listed in `shared/board-feed.ts`
- **AND** the answer SHALL be at most 512 KB raw and 300 KB gzip
- **AND** the list and its done count SHALL reach the tasks table through the project indexes, never a full scan, and the queue rank SHALL start from the `todo` rows (EXPLAIN QUERY PLAN)

The time is not asserted here: on a loaded runner the same build measured ten
times its idle figure, so a time bar in CI would fail at random. The latency is
measured end to end, from the client to a remote primary, by F0.2 of the
`nodo-principale-a-mano` change.

### Requirement: FEEDCOST-03 — An answer that did not change has no body

The project board list and a chat's messages SHALL carry a validator, and a
reader that sends it back SHALL get `304` with no body while the answer is the
same. The channel bridge SHALL remember what it read and send the validator, so
an unchanged thread crosses the socket once.

#### Scenario: the same thread is asked twice
- **GIVEN** a server that answers a thread with an `ETag`, then `304`
- **WHEN** the channel bridge reads the thread twice
- **THEN** the second request SHALL carry `If-None-Match` and the bridge SHALL get the same body both times

### Requirement: FEEDCOST-04 — An idle window runs no clock where a frame exists

The client SHALL NOT read the streaming snapshot on a fixed interval: it reads at
the start, on the frames that can change it, and twice after the socket comes
back; a follow-up round stays armed only while something is at work. The scripts
list, with the socket held and no ports on screen, SHALL be read on a frame, with
a round of five minutes left to repair a missed one. The scheduled jobs have no
frame for a run, so their list is read every 15 s, and only while on screen.

#### Scenario: nothing is at work
- **GIVEN** a window whose chats are all at rest
- **WHEN** time passes with no frame
- **THEN** no timer SHALL be armed for the streaming snapshot

### Requirement: FEEDCOST-05 — One read for every screen that shows the same waits

Every screen that shows the waits for a mail SHALL share one read of the whole
list and keep its own rows; a card's frame SHALL cause a read only when that card
owns a wait. A chat's live work SHALL be read again only for a frame that can
concern that chat.

#### Scenario: twenty screens show waits
- **WHEN** twenty screens join the waits for a mail
- **THEN** the server SHALL be asked once

#### Scenario: another chat moves
- **GIVEN** a chat with no row for another chat's work
- **WHEN** that other chat starts or ends a turn, or one of its processes changes
- **THEN** this chat SHALL NOT read its live work again

### Requirement: DBSLOW-01 — A statement that holds the loop names itself in the log

Every statement the server runs through `query`, `prepare` or `run` SHALL be
timed, and one that takes 250 ms or more SHALL print a `[DB-SLOW]` line with its
duration, the method, the rows of a list result and the first 200 characters of
its SQL. The same SQL SHALL print at most once a minute, and the next line SHALL
carry how many slow calls it skipped. A cached statement SHALL be timed once per
call, however many times `query` handed it out.

On 15/10/2026 a stall of the live server was sampled while it happened: the main
thread was in `sqlite3_step`, walking a b-tree and waiting on `pread`, with 50 ms
of CPU in an 844 ms stop. The system SQLite of macOS keeps its page cache in
purgeable memory, which the kernel drops under memory pressure. A native sample
cannot name the statement, because JavaScript frames are anonymous in it; this
line can.

#### Scenario: a slow statement prints its SQL
- **GIVEN** a statement that takes 300 ms
- **WHEN** it runs through `all`, `get`, `values` or `run`, or through `run` on the database
- **THEN** the log SHALL have one `[DB-SLOW] 300ms` line with the method and the SQL on one line

#### Scenario: a fast statement prints nothing
- **WHEN** statements under 250 ms run
- **THEN** the log SHALL have no `[DB-SLOW]` line

#### Scenario: once a minute per statement
- **WHEN** the same slow SQL runs twice within a minute and once more after it
- **THEN** the log SHALL have two lines, the second with `(+1 slow in the last minute)`

#### Scenario: a cached statement is timed once per call
- **WHEN** `query` hands out the same statement three times and each is run once
- **THEN** the clock SHALL be read twice per run, six times in all

### Requirement: DBSLOW-02 — The two sweeps read only the rows they need

The boot sweep of half-written messages SHALL find their chats through a partial
index of the messages with `partial = 1`, so its cost follows the half-written
rows and not the whole table. The resume sweep SHALL start from the messages of
the last 25 hours, through the timestamp index, and keep a message only when it
is the last row of its chat; it SHALL return the same rows as the query it
replaced, which took the last message of every chat first. Neither names an
index in its SQL, so a database without the index still answers, only slower.

On 15/10/2026 `[DB-SLOW]` named both on the live server: the boot sweep at
1,045 ms, the resume sweep at 374 and 259 ms, every 5 minutes. On a copy of the
321 MB database the boot sweep went from 13,664 page reads to 25, and the resume
sweep from 2,464 to 74 on the live file.

#### Scenario: the boot sweep uses the partial index
- **GIVEN** the schema of all migrations
- **WHEN** the planner explains the boot sweep
- **THEN** the plan SHALL name `idx_messages_partial` and the sweep SHALL return only the chats with a half-written message

#### Scenario: the resume sweep starts from the recent messages
- **WHEN** the planner explains the resume sweep
- **THEN** the plan SHALL name `idx_messages_timestamp` and SHALL NOT scan `messages`

#### Scenario: same rows as the query it replaced
- **GIVEN** chats whose last row is old, chats whose last row is recent, and a chat with a recent row followed by an older one
- **WHEN** the old and the new resume query run
- **THEN** they SHALL return the same rows, and the last chat SHALL be out

### Requirement: DBSLOW-03 — The reads of tasks on a timer use their own index

The reads of `tasks` that run on a timer SHALL each go through a partial index
that holds only the rows they want, and none SHALL scan the table: the boards
with queued root cards (the dispatcher tick), the count of working cards and the
board of the oldest one (the status bar), the cards parked in a wait series
(the wait sweep), the cards whose checks light is running (every 30 s), and the
parents stuck behind open children (every 10 s). The plans SHALL hold with and
without the planner's statistics.

On 15/10/2026 `[DB-SLOW]` named them at 321 to 946 ms on the live server: each
walked the whole table, about 1,400 pages. With the indexes, 23 pages each on a
copy of the database.
On 24/10/2026 the last two were still missing: 1,567 and 1,235 pages each, 44 of
the 88 `[DB-SLOW]` lines of the day. With the indexes of migration 20261024120000,
23 and 40 pages on a copy of the database.

#### Scenario: no read on a timer scans tasks
- **GIVEN** the schema of all migrations, without statistics
- **WHEN** the planner explains each of the six reads
- **THEN** each plan SHALL name its partial index and none SHALL scan `tasks`

### Requirement: DBSLOW-04 — The memory queue reads only the cards waiting for memory

The snapshot of the memory queue, rebuilt after every dispatcher tick and every
run that ends, SHALL read the running cards and the cards parked on memory by
id, with only the fields the queue decides on, and SHALL NOT hydrate any card.
A full card SHALL be read only to announce one whose place in the queue changed,
all of them in one batch; with nothing changed there SHALL be no notice and no
full read. A narrow read that fails SHALL give an empty queue, as an unavailable
feed always did.

On 16/12/2026 the `[LAG-PROFILE]` lines of the stalls at load1 6-63 named
`notifyMemoryQueue -> list -> all` under the dispatcher tick, over a second each
under CPU contention. On 22/12/2026 13 profiles of 41 still named
`notifyMemoryQueue`, hydrating each card it read.

#### Scenario: nothing changed
- **GIVEN** one running card and two parked on memory, already announced
- **WHEN** the queue is notified again
- **THEN** only the narrow reads SHALL run and no card SHALL be announced

#### Scenario: a card leaves the queue
- **WHEN** one of the two waiters stops waiting
- **THEN** it and the one that moved up SHALL be read in one batch and announced

### Requirement: DBSLOW-05 — Changing one topic reads that topic, not all of them

`PATCH /api/topics/:id` SHALL read the topic it changes by id and SHALL NOT
rebuild every topic with its relations. The check that refuses to put a topic
under itself or under one of its descendants SHALL walk the `parent_id` column
only, one row per level, and SHALL stop on a cycle already in the data. An
unknown id SHALL still answer 404, and the broadcast after the change SHALL
carry the topic as before.

On 16/12/2026 `loadTopics` in `topics-update.ts:50` was in the profiles of the stalls
at load1 6-63: the PATCH rebuilt every topic, about 470 ms in production, to
change one.

#### Scenario: a rename
- **GIVEN** a full topic load that throws
- **WHEN** a topic is renamed
- **THEN** the PATCH SHALL answer 200 and broadcast the renamed topic

#### Scenario: nesting under a descendant
- **WHEN** a topic is moved under its own grandchild, or under itself
- **THEN** the PATCH SHALL refuse it, and a legal move SHALL pass

### Requirement: DBSLOW-06 — The topics routes build only what they send

`GET /api/topics` and `GET /api/topics?archived=1` SHALL build the list shape in
the SQL: no `system_prompt` and no `browser_state` read, `hasSystemPrompt` from
the row header, and no lazy prompt left on the topic for whoever drops the
field to read back one row at a time. The live list SHALL read the relations
(links, context files, pins, disabled sources, forks, sub-agents) of the live
topics only. Creating a topic, and resuming a CLI session as one, SHALL take
`sortOrder` from a count, not from building every topic; the bulk archive of a
project SHALL read that project's topics only; the project lookups of the
topics routes SHALL read the `project_path` column, not whole topics.

On 16/12/2026 the router of the topics routes over `loadTopics` was the
heaviest profile after the wake-up: 7.1 s over the 11 real stalls. The archive
list read the prompt of each of its rows through the lazy getter it was
dropping (36 ms against 16 ms for 3,000 topics at rest), the live list read
the archive's relations (3 ms against 0.4 ms), the create built every topic to
count them (14 ms against 0.1 ms).

#### Scenario: the archive list
- **WHEN** the archive list is asked for
- **THEN** no topic of it SHALL carry a prompt getter, and a topic with a prompt SHALL say `hasSystemPrompt`

#### Scenario: a new chat
- **GIVEN** a full topic load that throws
- **WHEN** a topic is created, or a project's topics are archived in bulk
- **THEN** the route SHALL answer as before

### Requirement: STREAMB-04 — A streamed chunk costs the block being written, not the message

A reply is drawn in markdown blocks cut on stable boundaries (a blank line outside
a code fence, never inside one). Each block is a memoised component keyed by its
index: a block whose text did not change does not render, so a chunk that lands
in the last block re-parses and re-renders that block only. The cut is a function
of the text alone and only ever moves forward, except for markup that works on
the whole document (reference definitions, footnotes, `$$`, an HTML block that
is open-ended), where the message is one block, as it was before.

While the reply streams, only the tail block has its open marks closed, and the
code fence still being written is not syntax-highlighted until it closes. A code
block SHALL still know its place in the WHOLE message (the key of its Run
button), whichever block it sits in.

The work of a chunk SHALL NOT grow with the length of the message: `check:ink`
counts the components that render and the characters handed to the markdown
parser for the same chunk on a short and on a long message, and goes red when
either ratio passes its ceiling. A single code fence that is itself huge stays
linear in its own size.

#### Scenario: the same chunk on a short and a long message
- **GIVEN** a short message (5 blocks) and a long one (55 blocks), each streaming 80 characters at a time
- **WHEN** one chunk lands at the tail of each
- **THEN** the characters handed to the markdown parser SHALL be the same for both, and the components that render SHALL stay within the ceiling of `ink-budget.json`

#### Scenario: blocks draw what the whole message draws
- **GIVEN** a message with every construct and every prefix of it, streaming or settled
- **THEN** the HTML drawn in blocks SHALL equal the HTML of one markdown component over the whole text, apart from the newline react-markdown writes between top-level blocks

### Requirement: STREAMB-05 — A tail that cannot be cut is parsed at a flat cost per flush

A code fence, a list or a paragraph has no safe cut point, so its block is the whole
tail and its parse would grow with its length at every flush. While streaming, a tail
longer than 3000 characters SHALL be parsed once every ceil(length / 3000) flushes
(at most 24), the flushes in between draw the last parsed text, and a timer catches up
within 120 ms when the stream pauses. A tail that is not a continuation of the last
parsed one, and a stream that ended, are parsed at once.

#### Scenario: a 20k-character reply with no cut point
- **GIVEN** a 20000-character reply that is one fence, one list or one paragraph, streamed 80 characters at a time
- **WHEN** the late flushes are compared with the flushes at 30% of the reply
- **THEN** the mean characters parsed per flush SHALL stay under 3600 and within 2x of the early ones

### Requirement: INTERACTION-01 — The slowest interactions of a session are measured by the browser, kept, and judged against a budget

The page SHALL observe `PerformanceObserver({ type: 'event', durationThreshold: 16 })`
and keep, per session, a histogram of interaction durations (events grouped by
`interactionId`, buckets in multiples of 8 ms) plus a ring buffer of the slowest.
The p95 needs a denominator: the total comes from the browser's own count of
interactions (`performance.interactionCount`), because interactions under the
threshold are never delivered. The worst interaction of the session and the p95
SHALL be shown in the existing performance panel.

The desktop shell SHALL report the summary to the local server (loopback only,
never from a web client), and `check:inp-shell` SHALL judge two sources against
a budget recorded at the first measurement: the engine of the shell driven by the
browser test (`tests/e2e/inp-shell.spec.ts`) and the shell itself, read from
those reports. A source with no data abstains (exit 2) instead of passing. The
budget is `min(200, max(48, 4 x p95))` rounded up to 8 ms, recorded by
`--update-baseline`, and the first measurement is refused when its own p95
is already over 200 ms.

#### Scenario: a slow interaction shows in the panel
- **GIVEN** a session in which one click took 120 ms
- **WHEN** the performance panel is open
- **THEN** it SHALL show that interaction as the worst of the session and the p95 over all interactions

#### Scenario: a source with no data
- **GIVEN** no engine measurement, or no report from the shell
- **WHEN** `check:inp-shell` runs
- **THEN** it SHALL exit 2 and say which source is empty, never 0

### Requirement: QUOTA-01 — A write the browser refuses is counted and visible

`Storage.setItem` SHALL be wrapped so that a refused write (quota exceeded, or
storage denied) is counted per key and rethrown unchanged to the caller: counting
SHALL NOT swallow the error. Keys that hold something the user wrote (drafts,
layout they chose) are told apart from caches by prefix, and a refused write on
the first kind SHALL be shown in red. The performance panel SHALL show the
storage in use against the limit (WebKit counts UTF-16, two bytes a character)
and the number of refused writes.

#### Scenario: the store is full
- **GIVEN** a store with no room left
- **WHEN** the app writes a key
- **THEN** the caller SHALL still receive the error, the refusal SHALL be counted under that key, and the panel SHALL show it

### Requirement: KEPTSEC-01 — A closed sidebar section is hidden, not rebuilt

The Files and Processes sections of the project sidebar SHALL be drawn in
`<Activity>`: closed is hidden, the DOM and the state stay, and opening it again
is a repaint. The tree comes back as the same DOM node, scrolled to the pixel
where it was left. A section that was never opened SHALL NOT be mounted, so a
project with Processes closed does not pay for polling its scripts.

#### Scenario: close and open Files
- **GIVEN** a Files tree taller than the sidebar, scrolled down
- **WHEN** the user closes the section and opens it again
- **THEN** it SHALL be the same node, at the same scroll offset

#### Scenario: Processes never opened
- **GIVEN** a project whose Processes section is closed and was never opened
- **THEN** its content SHALL NOT exist in the DOM until the first opening

### Requirement: KEPTSEC-02 — Closing the last open island closes the project column, and reopening it brings that island back

When a person closes the only open island of the project column (Files, Git or
Processes, counting Git only while it has something to show), the column SHALL
close too. The closed column SHALL stay mounted and hidden, like a closed
island, and opening it again from its toggle SHALL bring back the island whose
close closed it, as the same node at the same scroll offset. A saved state with
every island closed, or a repository status not yet loaded, SHALL NOT close a
column nobody touched.

#### Scenario: close the last island
- **GIVEN** a project column with only Files open, its tree scrolled down
- **WHEN** the user closes Files
- **THEN** the column SHALL be hidden and its commands SHALL stay on the row above
- **WHEN** the user reopens the column from its toggle
- **THEN** Files SHALL be open again, the same node at the same scroll offset, and the other islands SHALL stay as they were

### Requirement: E2EDUR-01 — Uno spec e2e che rallenta davvero da una notte all'altra si segnala

Il confronto notturno delle durate e2e SHALL segnalare un file di spec solo se è
cresciuto sia oltre il 20% sia oltre 5 secondi assoluti; un file presente in una
sola delle due misure SHALL NOT contare come regressione.

#### Scenario: uno spec passa da 20 s a 30 s
- **GIVEN** due misure notturne con `a.spec.ts` a 20 s e poi a 30 s
- **THEN** il file SHALL essere segnalato con la crescita del 50%

#### Scenario: rumore su uno spec breve
- **GIVEN** `a.spec.ts` passa da 0,3 s a 0,9 s
- **THEN** SHALL NOT essere segnalato

### Requirement: TOPIC-FIRST-01 — Una topic già visitata si apre dalla copia locale, senza aspettare il server

Quando una chat ha la copia locale della sua coda (`messages-cache-*`, la stessa
coda della prima pagina, CHAT-HIST-01), riaprirla (ricarico, avvio, pane rimontata)
SHALL scoprire la lista su quelle righe appena Virtuoso le ha dipinte ferme in
fondo, SENZA aspettare la risposta della prima pagina. La risposta conferma le
righe a schermo, oppure aggiunge in fondo quelle arrivate nel frattempo, come un
messaggio che arriva sotto gli occhi.

La risposta NON SHALL anteporre righe a una lista già scoperta: quando la copia è
più corta della pagina (la fine di un turno la riscrive dimezzandola finché sta nel
tetto in byte), le righe della pagina sopra la prima della copia restano fuori come
storia parziale, e arrivano con il resto (pane nascosta, oppure «Carica i messaggi
precedenti»). Una lista virtuale indirizza le righe per indice: anteporle sotto gli
occhi disegna per un frame le righe sbagliate.

Questo requisito sostituisce, per il solo caso con copia locale, la clausola di
PERF-01 «revealed only once its TAIL is painted, authoritative and whole»: la
coda è dipinta e intera, e diventa autorevole quando arriva la risposta.

#### Scenario: al ricarico i messaggi arrivano dalla copia locale anche se il server tarda
- **GIVEN** una chat di 220 messaggi letta fino in fondo, con la copia locale scritta
- **AND** la richiesta della prima pagina trattenuta per 1,5 s
- **WHEN** la persona ricarica
- **THEN** la pane non è mai vuota: scheletro o righe dal suo primo frame
- **AND** le righe compaiono entro 30 frame (misurati 14-16; prima 75), prima che il server risponda
- **AND** nessuna riga si sposta, né all'arrivo della risposta

#### Scenario: una copia più corta della pagina non fa crescere la lista dall'alto
- **GIVEN** una chat di righe pesanti la cui copia locale tiene 10 righe e la cui prima pagina ne tiene 21
- **WHEN** la persona ricarica e la risposta arriva a lista scoperta
- **THEN** nessun frame perde l'ultimo messaggio e niente si sposta
- **AND** la chat è parziale (`data-history="partial"`): le 11 righe mancanti arrivano con il resto

#### Scenario: una risposta arrivata mentre la persona era via entra in fondo
- **GIVEN** una chat letta, e una risposta testuale arrivata sul server dopo
- **WHEN** la persona ricarica con la prima pagina trattenuta
- **THEN** la risposta compare in fondo, la vista resta in fondo, e il CLS del ritorno è 0

### Requirement: IDLE-04 — Il costo a riposo si misura sul tempo CPU vero, in ogni formato di `ps`

`scripts/idle-cost.sh` SHALL ricavare la CPU dai delta del tempo CPU cumulato, e
SHALL leggere quel tempo giusto in tutti i formati di `ps`: macOS `MMM:SS.cc`
(minuti oltre 59), Linux `HH:MM:SS` e `D-HH:MM:SS`. Una lettura sbagliata sposta
ogni percentile della misura (visto il 04/12/2026: p90 della webview falso).

#### Scenario: i cinque formati
- **GIVEN** `0:00.00`, `8399:07.58`, `1:02:03.50`, `02:03:04`, `1-02:03:04`
- **WHEN** lo script li legge con `--parse-cputime`
- **THEN** restituisce 0, 503947.58, 3723.5, 7384 e 93784 secondi

#### Scenario: la memoria è il footprint, non la RSS
- **GIVEN** un processo con RSS 2709 MB e `phys_footprint` 500 MB (server, 04/12/2026)
- **WHEN** lo script ne legge la memoria
- **THEN** conta 500 MB; la RSS vale solo dove `footprint` manca
- **AND** un riscaldamento (`WARMUP_S`) esclude il picco d'avvio solo se dichiarato nell'output

### Requirement: MEMGROW-01 - Un tool del turno ripreso non riscrive la riga intera
Quando un turno in corso viene riletto (ripresa dopo un riavvio o flusso dal
vivo), l'inizio dell'esecuzione di un tool e i suoi argomenti completi SHALL
aggiornare solo quel tool nei blocchi in memoria, senza rileggere, copiare e
riscrivere l'intera riga del messaggio. Visto il 04/12/2026: un turno da circa
220 tool riletto all'avvio ha portato il server da 0,6 a 4,7 GB in 13 secondi.

#### Scenario: inizio esecuzione e argomenti completi su una riga con blocchi
- **GIVEN** un turno che ha già blocchi salvati
- **WHEN** arrivano l'inizio dell'esecuzione di un tool e i suoi argomenti completi
- **THEN** la riga non viene riscritta per intero a ogni tool
- **AND** il tool resta visibile con i suoi argomenti

### Requirement: MEMGROW-02 - La memoria che cresce lascia una traccia di cosa contiene
Il server SHALL scrivere nel log, una sola volta per soglia, cosa occupa la
memoria (heap, memoria esterna, tipi di oggetto più numerosi) quando il suo
footprint supera 2, 4, 8 e 16 GB, così che una crescita si possa attribuire
senza un heap snapshot preso a mano. Il buffer della riga di log di un processo
che non va mai a capo SHALL avere un tetto.

#### Scenario: una soglia superata
- **GIVEN** il footprint passa da 1,5 a 4,5 GB
- **WHEN** il censimento legge la memoria
- **THEN** scrive una riga per le soglie 2 e 4 GB e non le ripete

### Requirement: MEMGROW-03 - Un'animazione finita non tiene in vita il suo elemento
Ogni animazione Web avviata dal client con `fill` che resta applicato SHALL
essere annullata appena il suo elemento esce dal documento, perché WebKit tiene
nella timeline del documento un'animazione finita che continua a riempire, e con
lei l'elemento, il suo sottoalbero e le closure dei listener.

#### Scenario: un fold chiuso a mano
- **GIVEN** un corpo di fold chiuso con l'animazione di chiusura finita
- **WHEN** il corpo esce dall'albero
- **THEN** la sua animazione è annullata e non tiene più l'elemento

### Requirement: MEMGROW-04 - La memoria di Topics si misura ogni ora e sopra soglia apre una card sola
Il server SHALL leggere ogni ora il `phys_footprint` di server, app, processi
WebKit e terminali, sommati come nel banco dell'IDE, e scrivere una riga per
lettura. Sopra la soglia SHALL aprire una card sulla board delle indagini, o
aggiornare quella già aperta, mai una seconda.

#### Scenario: due letture sopra soglia
- **GIVEN** due letture orarie sopra la soglia
- **WHEN** la seconda trova la card aperta dalla prima
- **THEN** la aggiorna e non ne apre un'altra

### Requirement: MEMGROW-05 - Il numero di memoria dell'app intera e' uno solo in README e bench/README

README.md e bench/README.md riportano lo stesso intervallo di memoria per l'app caricata (22 progetti, circa 1000 topic), quello misurato dal metodo in bench. Un test unit confronta i due file.

#### Scenario: i due file divergono
- **WHEN** uno dei due file cambia intervallo e l'altro no
- **THEN** il test di concordanza fallisce

### Requirement: RECOMPOSE-01 — Un cambio di schermo o un risveglio ricompone la finestra UNA volta, dopo il debounce
Il guscio desktop (`desktop-tauri/src-tauri/src/window_recompose.rs`) SHALL far
passare ogni notifica di cambio schermo (`NSApplicationDidChangeScreenParameters`)
e di risveglio (`NSWorkspaceDidWake`) da un cancello di debounce: una raffica si
assesta (600 ms di quiete, al massimo 5 s) e produce UNA ricomposizione, e fra
due ricomposizioni passano almeno 60 s. Entro quei 60 s una notifica di schermo
che trova la stessa disposizione degli schermi appena ridipinta è l'eco del
rimbalzo di 1px e SHALL essere scartata senza timer e senza riga di log. Un
risveglio non è mai un'eco: SHALL ottenere la sua ricomposizione, al più tardi
alla fine dei 60 s. Un orologio che torna indietro SHALL NOT scartare né
bloccare una ricomposizione. Visto il 18/12/2026: 52.348 notifiche
`display/wake` in quattro ore, a raffiche di circa 300 al minuto, e dopo un
riavvio l'app risaliva da 0,6 a 2,4 GB in 80 minuti, perché il rimbalzo
alimentava le notifiche che chiedevano il rimbalzo successivo.

#### Scenario: una raffica dopo un cambio di schermo ricompone una volta sola
- **GIVEN** 300 notifiche di cambio schermo in un minuto
- **WHEN** il cancello le riceve
- **THEN** la finestra viene ricomposta una volta per ogni finestra di 60 s, non una volta per notifica
- **AND** la ricomposizione parte dopo il debounce, non alla prima notifica

#### Scenario: l'eco del rimbalzo non riavvia il ciclo
- **GIVEN** una ricomposizione appena eseguita
- **WHEN** arriva una notifica di schermo con la stessa disposizione degli schermi
- **THEN** la notifica è scartata e non parte nessuna nuova ricomposizione

#### Scenario: un risveglio dentro i 60 s viene ridipinto
- **GIVEN** una ricomposizione eseguita da meno di 60 s
- **WHEN** la macchina si risveglia
- **THEN** la ricomposizione del risveglio è programmata alla fine dei 60 s, non scartata
