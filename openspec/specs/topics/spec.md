## Purpose

Specifies behavioral scenarios for topic lifecycle management and organizational features including creation, hierarchy, search, and collaboration indicators.

## Background

Common preconditions shared across scenarios:

- The user is logged into Topics App at http://localhost:3333
- The sidebar is visible with the topic tree
- At least one topic exists in the sidebar

## Requirements

### Requirement: TOPIC-01 — CRUD & Lifecycle

The system SHALL support creating, renaming, archiving, deleting, and restoring topics with full lifecycle management including settings, hierarchy, and templates.

**La lista di boot porta i soli topic VIVI.** Misurato il 2026-09-05 sulla
macchina di chi usa la app: 1.554 topic, 1.535 archiviati, e `GET /api/topics`
li portava tutti — 872 KB, 1,4 s a macchina carica — per le 19 righe che la
sidebar disegna, rifatti a ogni avvio e a ogni riconnessione WebSocket, e
riscritti interi in `topics-cache` a ogni cambiamento di qualunque topic. Quindi
`GET /api/topics` SHALL rispondere con i soli topic non archiviati (più
`workspaceProjects`), e gli archiviati SHALL stare dietro
`GET /api/topics?archived=1`, nella stessa forma da lista (senza `systemPrompt`
e `browserState`, con `hasSystemPrompt`). `GET /api/topics/:id` SHALL
continuare a servire intero qualunque topic, archiviato o no. Il client SHALL
caricare l'archivio DOPO il primo fotogramma — in idle, o alla prima superficie
che lo chiede: «Mostra archiviati», la palette di ricerca, un link o una
notifica che nomina una chat chiusa (che si risolve col singolo topic). Le due
metà dei vivi SHALL avere la sua cache, `topics-cache`. La metà degli archiviati
NON SHALL avere cache: nessuna riga la disegna al primo fotogramma, e il suo costo
era il 99% della quota di localStorage. La chiave `topics-archived-cache` lasciata
da una build precedente SHALL essere rimossa una volta sola (vedi STORAGE-WAL-01).
Il primo fotogramma continua a leggere dalla cache dei vivi.
Il riparo dei `parentId` orfani, che girava dentro la GET, SHALL girare una
volta alla costruzione del router.

#### Scenario: un topic archiviato non viaggia con la lista di boot
- **GIVEN** mille topic archiviati e tre vivi
- **WHEN** il client chiede `GET /api/topics`
- **THEN** la risposta SHALL contenere i tre vivi e nessun archiviato
- **AND** `GET /api/topics?archived=1` SHALL contenere i mille archiviati, nella stessa forma da lista, e nessun vivo
- **AND** `GET /api/topics/:id` di uno degli archiviati SHALL servirlo intero, `systemPrompt` compreso

#### Scenario: archiviare e riaprire dopo un ricarico
- **GIVEN** un topic archiviato, e la app ricaricata
- **THEN** il topic NON SHALL comparire in sidebar né in `topics-cache`
- **AND** l'archivio caricato NON SHALL essere scritto in nessuna cache
- **WHEN** l'utente attiva «Mostra archiviati» e clicca il topic
- **THEN** la tab SHALL aprirsi e il server SHALL riportare `archived: false`
- **AND** una riga fissata di una chat chiusa SHALL mostrare il suo nome anche su un dispositivo che parte a cache vuote

#### Scenario: Create topic via new topic button
- **GIVEN** the sidebar is visible with the topic tree
- **WHEN** the user clicks the new topic button in the sidebar header
- **THEN** a new topic dialog appears with a name input field and template options

#### Scenario: Create topic via keyboard shortcut
- **GIVEN** the application is open
- **WHEN** the user presses Cmd+Shift+N
- **THEN** a new topic dialog appears with a name input field

#### Scenario: Create topic with custom name
- **GIVEN** the new topic dialog is open
- **WHEN** the user enters a topic name and clicks Create Topic
- **THEN** the dialog closes
- **AND** the new topic appears in the sidebar

#### Scenario: Create topic from template
- **GIVEN** the new topic dialog is open
- **WHEN** the user selects the "Code Review" template
- **THEN** the name input is pre-filled with "Code Review"
- **AND** clicking Create Topic creates a topic with that name

#### Scenario: Rename topic via context menu
- **GIVEN** a topic exists in the sidebar
- **WHEN** the user right-clicks the topic and selects Rename
- **THEN** the name in the row becomes a field with the current name selected (`MENU-03`)
- **AND** entering a new name and pressing Enter updates the topic name in the sidebar

#### Scenario: Rename updates displayed name immediately
- **GIVEN** a topic has been renamed via the context menu
- **WHEN** the save action completes
- **THEN** the old name is no longer visible in the sidebar
- **AND** the new name appears in its place

#### Scenario: Delete topic with confirmation
- **GIVEN** a topic exists in the sidebar
- **WHEN** the user right-clicks the topic and selects Archive / Delete
- **THEN** a confirmation prompt appears showing the topic name
- **AND** clicking Delete removes the topic from the sidebar

#### Scenario: Cancel delete preserves topic
- **GIVEN** the delete confirmation prompt is showing for a topic
- **WHEN** the user clicks Cancel
- **THEN** the confirmation prompt closes
- **AND** the topic remains visible in the sidebar

#### Scenario: Archive topic removes from active list
- **GIVEN** a topic exists in the sidebar
- **WHEN** the user archives the topic via the context menu
- **THEN** the topic disappears from the active topics list

#### Scenario: Restore archived topic
- **GIVEN** a topic has been archived
- **WHEN** the user restores the topic from the archive view
- **THEN** the topic reappears in the active topics list in the sidebar

#### Scenario: Switch between topics updates main panel
- **GIVEN** two topics exist with different names
- **WHEN** the user clicks a different topic in the sidebar
- **THEN** the main panel updates to show the selected topic's content

#### Scenario: Topic settings modal opens from context menu
- **GIVEN** a topic is open as the active panel
- **WHEN** the user opens the context menu on the topic tab and selects Settings
- **THEN** a settings dialog appears with system prompt and context file options

#### Scenario: System prompt save persists across sessions
- **GIVEN** the topic settings dialog is open
- **WHEN** the user enters a system prompt and clicks Save
- **THEN** the prompt is saved
- **AND** reopening the settings dialog shows the saved system prompt

#### Scenario: Context files add and persist
- **GIVEN** the topic settings dialog is open
- **WHEN** the user adds a context file path and presses Enter
- **THEN** the file appears in the context files list
- **AND** the file remains in the list after saving and reopening settings

#### Scenario: Topic hierarchy with nesting
- **GIVEN** multiple topics exist in the sidebar
- **WHEN** the user drags a topic onto another topic
- **THEN** the dragged topic becomes a child nested under the target topic

#### Scenario: Newly created topic becomes active
- **GIVEN** the user has just created a new topic via the dialog
- **WHEN** the topic creation completes
- **THEN** the new topic is automatically selected in the sidebar
- **AND** the main panel displays the new topic's empty chat

#### Scenario: Delete last topic shows empty state
- **GIVEN** only one topic remains in the sidebar
- **WHEN** the user deletes that topic
- **THEN** the sidebar shows an empty state or prompt to create a new topic

#### Scenario: Duplicate topic names are allowed
- **GIVEN** a topic named "My Topic" exists in the sidebar
- **WHEN** the user creates another topic also named "My Topic"
- **THEN** both topics appear in the sidebar with the same name

### Requirement: TOPIC-02 — Organization

The system SHALL provide organizational features for topics including drag-and-drop reordering, search and filtering, unread indicators, color customization, and project folder grouping.

#### Scenario: Search filters topics by name
- **GIVEN** multiple topics exist in the sidebar
- **WHEN** the user types a search term in the topic search field
- **THEN** only topics whose names match the search term are displayed

#### Scenario: Search is case-insensitive
- **GIVEN** a topic named "My Project" exists in the sidebar
- **WHEN** the user types "my project" in lowercase in the search field
- **THEN** the "My Project" topic is displayed in the filtered results

#### Scenario: Clear search restores all topics
- **GIVEN** the search field contains a filter term with some topics hidden
- **WHEN** the user clears the search field
- **THEN** all topics are displayed again in the sidebar

#### Scenario: Search with no matches shows empty state
- **GIVEN** topics exist in the sidebar
- **WHEN** the user types a search term that matches no topic names
- **THEN** a no-results indicator is shown in the sidebar

#### Scenario: Drag-reorder changes topic position
- **GIVEN** multiple topics are visible in the sidebar
- **WHEN** the user drags a topic above or below another topic
- **THEN** the topic list updates to reflect the new position

#### Scenario: Drag-reorder persists after reload
- **GIVEN** the user has reordered topics via drag-and-drop
- **WHEN** the user reloads the page
- **THEN** the topics appear in the reordered position

#### Scenario: Unread badge appears on new message
- **GIVEN** a topic is not currently selected
- **WHEN** a new message arrives for that topic via the server
- **THEN** an unread badge with the message count appears on the topic

#### Scenario: Unread badge clears when topic is focused
- **GIVEN** a topic has an unread badge showing a message count
- **WHEN** the user clicks on that topic to select it
- **THEN** the unread badge disappears

#### Scenario: Color customization via context menu
- **GIVEN** a topic exists in the sidebar
- **WHEN** the user right-clicks the topic and selects Change color
- **THEN** a color picker submenu appears
- **AND** selecting a color applies a visual color indicator to the topic

#### Scenario: Color persists after reload
- **GIVEN** a topic has been assigned a custom color
- **WHEN** the user reloads the page
- **THEN** the topic retains its color indicator

#### Scenario: Project folder expand and collapse
- **GIVEN** a project folder section exists in the sidebar
- **WHEN** the user clicks the project folder header to collapse it
- **THEN** the folder's contents are hidden
- **AND** clicking the header again expands the folder to show its contents

#### Scenario: Sidebar sections toggle visibility
- **GIVEN** the sidebar contains multiple collapsible sections
- **WHEN** the user clicks a section header to collapse it
- **THEN** that section's items are hidden
- **AND** the section can be expanded again by clicking the header

#### Scenario: Topic with messages retains history on switch
- **GIVEN** a topic contains previous messages
- **WHEN** the user switches to another topic and then switches back
- **THEN** the original topic's message history is still visible

#### Scenario: Drag to nest topic under parent
- **GIVEN** two topics exist at the same level in the sidebar
- **WHEN** the user drags one topic directly onto another topic
- **THEN** the dragged topic becomes a nested child of the target topic

### Requirement: TOPIC-WT-01 — Optional Worktree Binding

> Promoted from `2026-05-16-add-project-worktree-domain`; the scenarios about the New Topic dialog's worktree picker, the settings-modal Worktree section and slash-command cwd resolution were dropped because the covering test exercises the topic API only. What is stated here is what that test proves: the binding round-trip and the fallback when the worktree disappears.

> Reread 27/08/2026 against the code, unchanged: migration 018 still adds a NULLABLE `worktree_id` with `ON DELETE SET NULL`, and the delete route still purges the id from the `ui_state` snapshots in the same transaction, so a deleted worktree cannot come back through a sync.

A topic MAY optionally be bound to a single worktree through the `worktree_id` foreign key. A topic with no binding SHALL behave exactly as it did before the column existed, operating inside its own `project_path`. When the bound worktree is deleted the binding SHALL be cleared, and the topic SHALL keep working against `project_path` with no user-visible error.

#### Scenario: Topic created without a worktree keeps the legacy behaviour
- **GIVEN** the user creates a topic without naming a worktree
- **WHEN** the topic is persisted
- **THEN** the created topic SHALL come back with `worktreeId` null
- **AND** it SHALL be listed by `GET /api/topics` like any other topic

#### Scenario: Topic created bound to a ready worktree
- **GIVEN** a project has a worktree that reached `status: 'ready'`
- **WHEN** the user creates a topic passing that worktree's id
- **THEN** the created topic SHALL carry that `worktreeId`

#### Scenario: Topic falls back to the project path when the worktree is deleted
- **GIVEN** a topic bound to worktree W
- **WHEN** `DELETE /api/worktrees/:id` removes W
- **THEN** the topic SHALL still exist
- **AND** its `worktreeId` SHALL be null
- **AND** its `projectPath` SHALL be unchanged

### Requirement: TOPIC-WT-02 — Il worktree di un topic si vede nella sidebar

> Il legame è `topic.worktreeId`, la stessa fonte che la striscia dei file modificati usa per decidere se nominare un ramo (`client/src/lib/changesStripBranch.ts`): la sidebar e la striscia non possono dire due cose diverse sullo stesso topic. Nome e ramo vengono dall'entità `Worktree`; il chip compare anche prima che la lista risponda, senza nome.

La sidebar DEVE mostrare, sulla riga di un topic legato a un worktree, un chip con l'icona `GitBranch` e il nome del worktree. Quando i topic vivi di un progetto stanno su PIÙ DI UN worktree, la sezione del progetto DEVE raggruppare quelle righe in una sotto-sezione per worktree — intestazione con nome e ramo, topic sotto di un passo — lasciando i topic senza worktree, i terminali e i browser nella lista base; con un solo worktree la sotto-sezione NON si disegna e resta il chip. Dall'intestazione di una sotto-sezione DEVE partire «Nuovo topic in questo worktree», che apre la stessa finestra di creazione del progetto con quel worktree già selezionato: la scelta del worktree resta nella finestra di creazione e nelle impostazioni del topic, non nasce un secondo selettore.

#### Scenario: Chip sul topic legato a un worktree
- **GIVEN** un progetto con un topic legato a un worktree pronto e un topic senza worktree, entrambi aperti dentro il progetto
- **WHEN** l'utente apre la sezione del progetto nella sidebar
- **THEN** la riga del topic legato DEVE portare un chip con il nome del worktree
- **AND** la riga del topic senza worktree NON DEVE portarlo
- **AND** nessuna sotto-sezione DEVE comparire, perché il worktree è uno solo

#### Scenario: Sotto-sezioni quando i worktree sono più di uno
- **GIVEN** un progetto con topic aperti su due worktree diversi e un topic senza worktree
- **WHEN** l'utente apre la sezione del progetto nella sidebar
- **THEN** la sezione DEVE contenere una sotto-sezione per ciascun worktree, con nome e ramo nell'intestazione
- **AND** ogni topic legato DEVE stare sotto l'intestazione del suo worktree
- **AND** il topic senza worktree DEVE restare nella lista base, fuori da ogni sotto-sezione

#### Scenario: Nuovo topic dall'intestazione della sotto-sezione
- **GIVEN** la sezione di un progetto mostra una sotto-sezione per worktree
- **WHEN** l'utente attiva «Nuovo topic in questo worktree» sull'intestazione
- **THEN** DEVE aprirsi la finestra di creazione del topic per quel progetto
- **AND** il selettore del worktree DEVE essere già su «scegli un worktree esistente» con quel worktree selezionato

### Requirement: TOPIC-09 — Project folder expand and collapse

The system SHALL give a project row in the sidebar a chevron control, separate from the
project name, that only expands and collapses the folder — it never moves focus. The
folder's children SHALL be removed from the tree while it is collapsed and returned when
it is expanded, with `aria-expanded` reporting the current state.

> A project row exists while the project has an open pane, and a project chat is listed
> as a child only when it has an open pane inside the project, a pending attention, or is
> pinned — the test raises an unread on the child to make it listable.

#### Scenario: Collapsing the folder hides its child, expanding brings it back
- **GIVEN** a project row is visible in the sidebar with a chat inside it that has a pending unread
- **AND** the project's chevron reports `aria-expanded="true"`
- **THEN** the child chat's row is visible in the sidebar
- **WHEN** the user clicks the chevron
- **THEN** `aria-expanded` becomes `"false"` and the child's row is no longer present
- **WHEN** the user clicks the chevron again
- **THEN** `aria-expanded` returns to `"true"` and the child's row is visible again

### Requirement: STATUSLINE-01 — La fascia in fondo alla sidebar dice la verità su chi c'è, e non conta chi guarda

Claude Code ha una status line configurabile; l'equivalente in Topics è la fascia
in fondo alla sidebar. È coperta da otto file di test — e fino al 25/08/2026
**nessun requisito la nominava**. È il caso peggiore da trovare: la copertura c'è
e il documento di riferimento tace, così chi legge le spec crede che la
funzionalità non esista e chi guarda i test crede che sia descritta.

Il sistema DEVE:

1. **non contare sé stessi.** La presenza risponde a «chi ALTRO c'è»: chi lavora
   da solo su due macchine deve leggere «nessuno», non «1 online»;
2. **non dire il ferro al posto della persona.** Con una persona nota su una
   sessione loopback la card nomina la persona, non «Questo computer»;
3. **contare DUE cose sole.** I segnali del lavoro sono le sessioni al lavoro
   adesso e le sessioni aperte, in quest'ordine: mai un terzo numero accanto.
   Tre cifre in fila si leggono come un mucchio, e per sapere quale si è mossa
   bisogna ricordare l'ordine dei glifi. Quello che è uscito (le sessioni in
   attesa di una risposta, i turni finiti che nessuno ha guardato, i task della
   board) è nominato uno per uno nel livello che quella riga apre e nel tooltip
   della card, quindi non si perde. Uno zero non occupa mai un posto, perché è
   il modo più largo di non dire niente;
4. **dichiarare le soglie del verdetto come decisioni di prodotto**, fuori dalla
   JSX, dove possano essere contraddette da un test;
5. **chiamare le cose col nome della relazione che disegnano.** Le persone in
   fondo alla colonna sono gli AMICI, cioè il grafo delle amicizie (FRIEND-01),
   non la rubrica di chi divide con te un'organizzazione: quella è una lista che
   nessuno ha scelto, e chiamarla «Persone» era onesto sul dato e muto sulla
   domanda. Una richiesta di amicizia che aspetta una risposta si risponde nel
   menu, senza passare da una pagina;
6. **rispondere a «con quale account sono entrato».** Il menu della card apre in
   testa un blocco ACCOUNT: dice l'indirizzo con cui si è collegati e, quando non
   c'è nessun collegamento e l'installazione ha un servizio a cui chiedere
   (ACCOUNT-01), permette di accedere o registrarsi lì dentro, senza passare
   dalle impostazioni. Dove un servizio degli account non c'è, il pannello non
   ne parla affatto: il piano gratuito non è una versione mutilata di cui
   scusarsi in un menu a tendina.

> Nota: i punti da 1 a 4 NON introducono comportamento nuovo. Descrivono ciò che
> otto file di test già verificano, e li legano a un id perché la copertura sia
> auditabile invece che solo presente.

#### Scenario: la presenza conta chi guarda

- **GIVEN** una persona sola collegata da due macchine
- **WHEN** la presenza mostra «1 online»
- **THEN** il vincolo è violato: doveva dire «nessuno»

#### Scenario: la card nomina la macchina invece della persona

- **GIVEN** una persona nota su una sessione loopback
- **WHEN** la card dice «Questo computer»
- **THEN** il vincolo è violato

#### Scenario: uno zero occupa un posto fra i segnali

- **GIVEN** i segnali del lavoro con una sola sessione aperta e nessuna al lavoro
- **WHEN** un conteggio a zero prende un posto
- **THEN** il vincolo è violato

#### Scenario: un terzo numero nella coda della riga agenti

- **GIVEN** una macchina con sessioni al lavoro, sessioni aperte e task in corso
- **WHEN** la coda della riga disegna un terzo glifo accanto ai due
- **THEN** il vincolo è violato: i conteggi sono due, al lavoro e aperte

#### Scenario: le persone in fondo sono i colleghi al posto degli amici

- **GIVEN** una persona che divide un'organizzazione con te e non è tua amica
- **WHEN** la sua faccia compare fra le chip degli amici
- **THEN** il vincolo è violato: quelle chip disegnano il grafo delle amicizie

#### Scenario: nessun account collegato e nessun modo di entrare

- **GIVEN** un'installazione con un servizio degli account e nessun collegamento
- **WHEN** il menu della card non offre nessun modo di accedere
- **THEN** il vincolo è violato

### Requirement: STATUSLINE-04 — In fondo alla colonna ci sono le PERSONE e UNA card: tutto il resto sta dietro quella card

La fascia in fondo alla sidebar SHALL essere fatta di due cose sole: le CHIP
delle persone connesse e la CARD dell'utente. Le tre pastiglie di prima — io, le
mie organizzazioni, i miei amici, ciascuna con un pannello suo — erano cinque
porte del chrome (queste tre più il menu «Topics» in alto) che portavano tutte
nella stessa casa: chi usa l'app non ha cinque identità.

**UNA CHIP PER PERSONA CONNESSA.** Le persone SHALL essere disegnate una per
una, con la faccia (o le iniziali) e il nome, su una riga che SCORRE in
orizzontale quando non ci stanno. Un conteggio non si può salutare e non si può
cliccare: «2 di 7 online» obbligava ad aprire un pannello per fare qualunque
cosa con quel due. La chip SHALL portare a quella persona.

La riga SHALL esistere solo quando c'è qualcuno: NON SHALL essere disegnata a
zero. È l'opposto della regola che valeva per le tre pastiglie (restavano a zero
perché il loro posto si imparasse) ed è coerente col motivo di quella regola: le
pastiglie erano l'unica via d'accesso, questa riga no — le stesse persone, e
anche quelle non connesse, stanno a un click nel menu della card.

**LA CARD È L'UNICA PORTA.** SHALL portare la faccia, il NOME SENZA COGNOME e il
CONSUMO di Topics (memoria, CPU, fluidità), più quanti agenti lavorano. Un fatto
sta in un posto solo: la card NON SHALL portare i problemi del Sistema (sono righe
della campanella, HUBBR-06), le quote, il carico del Mac (è nel menu) né una spia
di collegamento (SIDEBAR-STATUS-01). Il numero della memoria SHALL portare con
un clic a Processi, dove si legge cosa pesa, e il suo tooltip SHALL dirlo; il
resto della card apre il menu. Il nome SHALL leggersi intero già nella
colonna più stretta, quando lo spazio c'è.
Il cognome è la metà che una colonna da 240px tronca comunque, e resta nel
tooltip, nel nome accessibile e nel blocco account. Aprendola SHALL comparire un
menu solo, che tiene: account, amici, organizzazioni, i comandi della colonna e
lo stato della macchina.

**LE LISTE SI APRONO DI LATO**, come ogni altro sottolivello di questo menu:
vedi STATUSLINE-05, che è il requisito dove quella regola vive. Qui c'era la
regola opposta (tutto dentro il pannello, un popover per volta) e l'ha smentita
l'uso: dentro, ogni lista spingeva in giù tutte le righe sotto di sé e il menu
diventava una colonna da scorrere.

Ogni chip e la card SHALL avere un nome accessibile, e ogni stringa SHALL passare
dal dizionario.

#### Scenario: nessuno è connesso

- **GIVEN** una persona con amici, nessuno dei quali online
- **THEN** la riga delle chip NON esiste
- **AND** la card è comunque lì, e il menu elenca gli amici

#### Scenario: tre persone connesse

- **GIVEN** tre amici online
- **THEN** ci sono tre chip, una per persona, e la riga scorre in orizzontale

#### Scenario: la card non dice il cognome

- **GIVEN** una persona che si chiama «Nome Cognome»
- **THEN** la card scrive solo «Nome»
- **AND** il nome intero resta leggibile (tooltip o nome accessibile)

#### Scenario: il consumo è sulla card

- **GIVEN** un desktop con le misure disponibili
- **THEN** la card mostra memoria, CPU e fluidità senza aprire niente

#### Scenario: il Sistema ha dei problemi e una quota è finita

- **GIVEN** due problemi nel Sistema e un piano al 100%
- **THEN** la card è quella di sempre, senza numeri sulla faccia e senza quota
- **AND** la campanella li elenca, una riga ciascuno

### Requirement: TOPIC-PREVIEW-01 — Le due gemelle della potatura hanno UNA testata sola

La potatura del testo di anteprima esiste su DUE lati — quello che scrive e
quello che disegna — e SHALL produrre lo STESSO risultato. Finché solo una delle
due aveva un banco, potevano divergere in silenzio: un caso corretto di là e non
di qua, e la stessa conversazione diceva due cose diverse a seconda di quale
canale l'aveva riempita.

SHALL sparire ciò che è impalcatura e non messaggio: i blocchi di codice — anche
una recinzione APERTA, cioè un turno tagliato a metà, che SHALL portarsi via la
coda — i marcatori di struttura, il grassetto, il corsivo, le immagini, e il
contesto iniettato.

NON SHALL sparire ciò che è CONTENUTO: gli underscore dentro una parola, una
moltiplicazione, l'etichetta di un collegamento.

Gli a-capo SHALL diventare UNA riga con gli spazi compressi. Una riga
ORIZZONTALE NON SHALL diventare il primo carattere che si legge.

Un messaggio di solo codice NON SHALL lasciare niente.

Il taglio SHALL avvenire a una lunghezza massima, puntini compresi, senza
superarla; un testo corto NON SHALL essere toccato.

La potatura SHALL essere IDEMPOTENTE: il secondo lato ripassa su ciò che il primo
ha già potato.

#### Scenario: una recinzione di codice aperta
- **GIVEN** un turno tagliato a metà dentro un blocco di codice
- **THEN** la coda SHALL essere rimossa

#### Scenario: una moltiplicazione
- **GIVEN** un testo con dei simboli che somigliano a formattazione
- **THEN** NON SHALL essere trattati come formattazione

### Requirement: TOPIC-CTRL-01 — I comandi di sessione distinguono «non c'è» da «c'è ma è archiviata», e non legano MAI la radice

Gli endpoint che una sessione usa per governare sé stessa SHALL distinguere i
modi di fallire: un bersaglio ARCHIVIATO SHALL essere un rifiuto DIVERSO da uno
INESISTENTE — confonderli manda a cercare qualcosa che c'è.

Creare un progetto il cui nome ESISTE GIÀ SHALL essere un CONFLITTO dichiarato,
che NOMINA la collisione, e NON SHALL legare in silenzio la cartella esistente:
creare non è un ri-aggancio idempotente. Il conflitto SHALL reggere da OGNI
strada, e NON SHALL sovrascrivere l'impalcatura né spostare niente.

Un riferimento fatto di soli caratteri non ammessi NON SHALL MAI legare la
sessione alla RADICE dello spazio di lavoro: uno slug che si svuota, unito alla
cartella base, restituisce la cartella base.

I percorsi grezzi proposti da un agente NON SHALL essere fidati.

Aprire un progetto SHALL essere IDEMPOTENTE: la stessa superficie spostata due
volte nello stesso progetto SHALL lasciare UNA sola appartenenza.

Un comando rivolto a una sessione di TERMINALE SHALL arrivare fino alla sua
superficie. Un rifiuto SHALL essere STRUTTURATO e SHALL nominare il comando
giusto da usare al posto di quello sbagliato. Una funzione assente nella build
SHALL essere dichiarata come tale, non come una rotta inesistente, e un endpoint
sconosciuto NON SHALL essere ingoiato da un ramo generico.

#### Scenario: un progetto che esiste già
- **GIVEN** una creazione con un nome in collisione
- **THEN** SHALL essere un conflitto dichiarato, senza legare né sovrascrivere

#### Scenario: un riferimento di soli caratteri non ammessi
- **GIVEN** un riferimento che si svuota
- **THEN** NON SHALL essere legata la radice dello spazio di lavoro

### Requirement: TOPIC-PURGE-01 — Una chat rimossa sparisce da OGNI forma dello stato, e lascia una LAPIDE

Una chat archiviata o cancellata SHALL essere rimossa da OGNI forma in cui lo
stato dell'interfaccia è conservato, compresa quella GLOBALE che NON ha il campo
degli elenchi aperti: la vecchia pulizia la saltava in silenzio, e restava una
scheda fantasma che ricompariva sugli altri dispositivi.

SHALL essere riconosciuta anche la forma in cui la superficie porta un
identificativo composto.

Per ogni superficie rimossa SHALL essere lasciata una LAPIDE DUREVOLE: senza,
la pulizia viene ANNULLATA dal client, che all'idratazione unisce le proprie
superfici locali con quelle in arrivo. La mappa delle lapidi SHALL avere un
TETTO.

Il registro di ANNULLAMENTO della chiusura NON SHALL essere cancellato: SHALL
essere marcato con una lapide invece. La catena è: si chiude la scheda, il
riduttore crea il registro dell'annullamento, la cascata del ritiro archivia il
discorso — e il registro appena creato spariva.

L'operazione SHALL essere un NON-FARE dichiarato quando il discorso non c'è, e
NON SHALL sollevare su ingressi che non sono oggetti.

Il ritiro SHALL essere il ROVESCIO esatto: archiviare marca, ripristinare
ritira, e i vicini SHALL restare intatti.

#### Scenario: lo stato globale delle superfici
- **GIVEN** una chat presente solo nello snapshot globale
- **THEN** SHALL essere rimossa, e SHALL restare una lapide

#### Scenario: il registro dell'annullamento
- **GIVEN** una chiusura appena annullabile
- **THEN** il registro NON SHALL essere cancellato

#### Scenario: la tab del browser della chat archiviata non si riapre da sola
- **GIVEN** una chat con la sua tab del browser interno salvata fra le superfici di un progetto (`browser:<id>` in `nonChatPanes`) o nello snapshot globale
- **WHEN** la chat viene archiviata, oppure il server riparte con righe salvate prima di questa regola
- **THEN** la tab SHALL sparire da ogni forma dello stato, così che la finestra del progetto, quando si monta (anche perché un agente vi apre una pagina), NON SHALL riaprirla
- **AND** le tab del browser di chat NON archiviate SHALL restare intatte

#### Scenario: una finestra vecchia non rimette la tab della chat archiviata
- **GIVEN** una finestra che ha ancora `browser:<id>` di una chat archiviata nel suo stato salvato in locale
- **WHEN** si idrata, o riceve l'archiviazione, e poi riscrive lo stato UI al server (PUT singolo o bulk)
- **THEN** la finestra NON SHALL mostrarla e il server SHALL scartarla in scrittura, da `nonChatPanes` e da `panes`/`groups` dello snapshot
- **AND** la tab del browser di una chat attiva SHALL essere salvata com'è

### Requirement: STATUSLINE-02 — I conteggi della tessera Board stanno dentro la tessera

Dal 11/12 (LAYOUT-43) la Board è una tessera della riga di navigazione, non più una
riga con riquadri dei progetti e riepilogo «più N»: di CHI sono i task lo dice il
sotto-tab Board di ogni progetto. Restano i conteggi della tessera.

I conteggi SHALL stare DENTRO la tessera a ogni larghezza misurata (402, 375, 768,
1440), e la tessera dentro la sua riga.

Un conteggio SHALL contare il lavoro APERTO: le card in attesa di te e quelle in
corso, al massimo due conteggi. Ciò che è chiuso o in coda (`done`, `todo`,
`backlog`) NON SHALL annunciarsi.

Dal 22/12 (card 76c69af7) ogni conteggio è un numero in una pastiglia sulla riga
del glifo: ambra a destra le card che aspettano te, azzurra a sinistra quelle in
corso; il colore dice lo stato e il tooltip lo dice a parole. Sotto il nome non
c'è niente: il «Frenato» prende il posto di sinistra, con il solo segno di pausa.

#### Scenario: la tessera conta solo il lavoro aperto
- **GIVEN** una board con una card in corso, due in coda (`todo`) e una chiusa (`done`)
- **THEN** la tessera Board SHALL mostrare solo il conteggio «in corso: 1», con la sua frase nel tooltip
- **AND** NON SHALL mostrare conteggi per `todo` o `done`

#### Scenario: i conteggi non sbordano
- **GIVEN** la sidebar a 402, 375, 768 e 1440
- **THEN** ogni conteggio SHALL stare dentro la tessera Board

#### Scenario: il badge di chi aspetta te non copre il glifo
- **GIVEN** dodici card in revisione sulla board
- **THEN** la tessera Board SHALL mostrare «12» nel badge accanto all'angolo del glifo
- **AND** il rettangolo del badge NON SHALL intersecare quello del glifo

### Requirement: STATUSLINE-03 — Il numero di versione dice quale CODICE è a schermo

Il chip di versione preferisce `/api/version` — il numero che il server rilegge
fresco dal package.json — così un bump si vede subito invece di aspettare una
ricostruzione. `public/` però è un artefatto di deploy che si muove SOLO quando
qualcuno lancia `bun run build:client` (decisione misurata in
`docs/build-watch-decision.md`). Quando il bundle resta indietro, quel chip
mostra il numero del REPO mentre a schermo gira il codice vecchio: misurato il
29/08/2026, bundle fermo alla 2.2.211 col repo alla 2.2.215.

I due fatti stanno GIÀ nel client: `__APP_VERSION__` è cotto nel bundle al
`vite build`, `/api/version` è letto vivo dal server. Il sistema SHALL
CONFRONTARLI e SHALL dichiarare la divergenza dove si legge il numero, con il
gesto che la chiude.

Un fatto MANCANTE NON SHALL essere una divergenza: senza server raggiungibile,
o quando il server risponde `0.0.0` perché non ha potuto leggere niente, il
segnale SHALL tacere. Sotto il server di sviluppo (HMR) il segnale SHALL tacere
comunque: lì il codice a schermo è vivo e la define cotta è ferma all'avvio, e
la loro differenza non è una deriva.

#### Scenario: il bundle è indietro rispetto al repo
- **GIVEN** un bundle cotto alla 2.2.211 e un server che risponde 2.2.215
- **THEN** la divergenza SHALL essere dichiarata, con entrambi i numeri

### Requirement: STATUSLINE-03b — Un fatto MANCANTE non è una divergenza

Il rovescio di STATUSLINE-03, e sta in un requisito suo perché è la metà che
un cancello di regressione dimentica per prima: il confronto ha due termini, e
quando il secondo non c'è il segnale SHALL tacere invece di inventare una
deriva.

Vale in tre modi: server irraggiungibile, server che risponde `0.0.0` perché
non ha potuto leggere niente, e server di sviluppo (HMR) — lì il codice a
schermo è vivo mentre la define cotta è ferma all'avvio, e la loro differenza
non è una deriva ma il funzionamento normale.

#### Scenario: nessun server da interrogare
- **GIVEN** un bundle cotto e nessuna versione di repo
- **THEN** NON SHALL essere dichiarata nessuna divergenza

### Requirement: STATUSLINE-03c — Il numero in evidenza dice anche quale GUSCIO aggiorna l'updater

Su una macchina di sviluppo i numeri veri sono TRE e non due: il guscio nativo
installato (quello che l'updater sostituisce davvero), il bundle client in
`public/` (quello che gira a schermo) e il `package.json` del repo (quello che
`/api/version` legge). Misurati: 2.2.179, 2.2.211, 2.2.214.

Il chip SHALL continuare a seguire il CLIENT: è il segnale «il deploy è
atterrato», e sovrascriverlo con il numero del guscio faceva leggere un client
appena consegnato col numero vecchio. Ma quando guscio e client divergono il
chip SHALL DIRLO, nominando il numero del guscio, senza che si debba aprire
niente: altrimenti l'avviso di nuova versione che il guscio merita davvero
sembra un difetto dell'avviso.

L'avviso di aggiornamento del guscio NON SHALL essere zittito in modalità di
sviluppo: la consegna a caldo aggiorna il client, non il guscio, e tacerlo
toglierebbe l'unico segnale che dice a che versione è l'app installata.

Lo stato «installazione di sviluppo» (`devReload`, cioè `topics-dev.json`)
SHALL essere leggibile ACCANTO AL NUMERO e non solo dentro il pannello della
versione, perché è la ragione per cui il secondo numero resta indietro.

*(Diceva «dalla riga di stato». Quella riga sul desktop non esiste più — il suo
contenuto è nel menu «Topics», SIDEBAR-STATUS-01 — e il vincolo era sul posto
sbagliato: non contava che fosse una BARRA, contava che il fatto stesse dove si
legge il numero invece che dietro un altro gesto. Il badge accanto al chip
soddisfa questo, in tutti e due i posti in cui il chip vive.)*

#### Scenario: guscio alla 2.2.179, client alla 2.2.214
- **GIVEN** il ponte del guscio che risponde 2.2.179 e un client alla 2.2.214
- **THEN** il chip SHALL mostrare 2.2.214 e SHALL nominare anche la 2.2.179

#### Scenario: app installata e allineata
- **GIVEN** guscio e client sullo stesso numero
- **THEN** il chip SHALL restare largo un numero solo

### Requirement: TOPIC-LINK-01 — Un collegamento fra discorsi è SIMMETRICO e si scrive ATOMICAMENTE

Un collegamento fra due discorsi SHALL valere da ENTRAMBE le parti, e SHALL essere
scritto ATOMICAMENTE: un guasto a metà NON SHALL poter lasciare un verso senza
l'altro.

Ripeterlo NON SHALL duplicarlo. Toglierlo SHALL toglierlo da entrambe le parti, e
un collegamento verso un discorso SPARITO SHALL comunque potersi togliere.

Una richiesta senza bersaglio SHALL essere rifiutata come malformata; verso un
discorso inesistente SHALL essere dichiarata assente. Toglierlo da un discorso che
non esiste SHALL essere dichiarato assente.

#### Scenario: un guasto a metà scrittura
- **GIVEN** l'interruzione fra i due versi
- **THEN** NON SHALL restare un collegamento a senso unico

#### Scenario: un bersaglio già cancellato
- **GIVEN** un collegamento verso un discorso sparito
- **THEN** SHALL comunque potersi togliere

### Requirement: TOPIC-10 — La fine di un turno non SOVRASCRIVE ciò che è stato scritto DURANTE

La chiusura di un turno NON SHALL riscrivere TUTTE le colonne del discorso a
partire dall'oggetto letto quando la richiesta è ARRIVATA: ciò che è stato scritto
a metà turno — il legame con un progetto, per esempio — era ancora vuoto in quella
fotografia, e la chat si ritrovava fuori dal progetto.

L'istante di ultimo aggiornamento SHALL comunque avanzare.

Il messaggio INIZIALE di un discorso SHALL fare andata e ritorno e SHALL potersi
azzerare. Oltre una lunghezza massima SHALL essere rifiutato. I caratteri di
controllo SHALL essere tolti, e gli a-capo e le tabulazioni CONSERVATI.

#### Scenario: un progetto legato a metà turno
- **GIVEN** una scrittura durante il turno
- **THEN** SHALL sopravvivere alla chiusura

#### Scenario: un messaggio iniziale con caratteri di controllo
- **GIVEN** un testo con caratteri non stampabili
- **THEN** SHALL essere ripulito, conservando a-capo e tabulazioni

### Requirement: SIDEBAR-STATUS-01 — Lo stato sta dietro UNA porta; fuori resta solo cio' che non puo' aspettare un gesto

La colonna dei topic SHALL NOT tenere una barra di stato in fondo. Cio' che quella
barra diceva — come va la macchina, che versione e', come si riavvia — SHALL
vivere dietro UN GESTO SOLO.

Quel gesto SHALL essere la CARD DELL'UTENTE in fondo alla colonna (STATUSLINE-04).
Per un mese e' stato il titolo «Topics» in alto, e la ragione per cui non lo e'
piu' non e' un ripensamento sul posto: e' che le porte erano diventate cinque —
tre pastiglie in fondo e un menu in alto — e portavano tutte nella stessa casa.
In alto SHALL restare la sola parola «Topics», accanto ai comandi della finestra:
NON SHALL essere un accordion e NON SHALL portare un pallino suo.

Dentro il menu le statistiche SHALL essere RIGHE, una per fatto — prestazioni,
versione, riavvio — larghe quanto le voci che stanno sopra (cronologia,
impostazioni) e con lo stesso attacco a sinistra. NON SHALL essere una striscia
orizzontale di cifre: una striscia dice le stesse cose in un carattere che si
legge solo avvicinandosi, e in un menu fatto di righe si legge come un residuo.
E SHALL essere la STESSA implementazione su desktop e su telefono: due copie
della stessa risposta sono due copie che un giorno rispondono diverso. Sul
telefono il menu resta appeso al titolo — la' la colonna e' un cassetto e la
fascia dell'identita' non esiste — ma le voci SHALL essere quelle, non una copia.

Il taglio non e' «tutto dentro». Un ALLARME non e' una statistica: dire «sei
offline» o «mi sto riconnettendo» dietro un gesto significa che l'app e'
scollegata e chi la guarda non lo sa finche' non apre un menu. Quindi le righe
che NOMINANO il guasto (WebSocket non connesso, avvio degradato, avviso sui dati)
SHALL comparire in fondo alla colonna, sopra la fascia, senza aprire niente, e
solo quando c'e' qualcosa da dire.

LA CARD NON SHALL PORTARE UNA SPIA. Fino al 23/12 ne aveva una, prima un pallino
e poi un portatile, che diceva insieme il carico del Mac e l'allarme: due volte
chi la guardava non ha capito cosa fosse, e l'allarme era gia' scritto in parole
una riga piu' su. Sul telefono il pallino resta sulla porta Profilo
(MOBILE-CHROME-07).

L'identita' resta desktop-only. Gli scenari di questo requisito cominciavano
TUTTI con «GIVEN un desktop», e intanto quelle righe erano le uniche superfici
dell'app che nominano lo stato della connessione: sul telefono non esisteva
nessun elemento che dicesse «Offline» o «Reconnecting…», e il pallino — a
cassetto chiuso — e' largo zero e fuori schermo. Il telefono e' il dispositivo
che la rete la perde davvero. Quindi l'allarme del trasporto SHALL essere a
schermo anche sotto i 768px SENZA aprire il cassetto; l'identita' no.

#### Scenario: il telefono perde la rete
- **GIVEN** un telefono a 390x844 col cassetto CHIUSO e la connessione caduta
- **THEN** un elemento a schermo SHALL nominare lo stato («Offline» o
  «Reconnecting…»)
- **AND** NON SHALL essere necessario aprire il cassetto per leggerlo

#### Scenario: la colonna a tutto a posto
- **GIVEN** un desktop con WebSocket connesso e nessun avviso
- **WHEN** si guarda la colonna dei topic
- **THEN** in fondo NON c'e' nessuna barra di stato: solo le chip e la card
- **AND** in alto c'e' la sola parola «Topics», senza chevron e senza pallino
- **AND** sulla card non c'e' nessuna spia

#### Scenario: l'allarme si legge senza aprire niente
- **GIVEN** un desktop col WebSocket non connesso, o un avvio degradato
- **THEN** in fondo alla colonna compare la riga che NOMINA il guasto
- **AND** compare SOLO in quel caso: a tutto a posto quella riga non esiste

#### Scenario: la connessione cade
- **GIVEN** la stessa colonna, col menu CHIUSO
- **WHEN** il WebSocket passa a non connesso
- **THEN** in fondo alla colonna compare la riga che nomina il guasto
- **AND** succede senza che nessuno abbia aperto niente

#### Scenario: i numeri si leggono dal menu
- **GIVEN** un desktop
- **WHEN** si apre il menu dalla card dell'utente
- **THEN** la riga delle prestazioni dice memoria e CPU senza espandere altro
- **AND** premendola il pannello delle prestazioni compare DI LATO, non dentro
  la colonna (STATUSLINE-05)

#### Scenario: una riga per fatto, come le voci sopra
- **GIVEN** un desktop col menu della card aperto
- **THEN** prestazioni, versione e riavvio sono tre righe distinte, una sotto
  l'altra
- **AND** ciascuna attacca dove attacca «Cronologia» ed è larga quanto lei

#### Scenario: l'identita' non si muove
- **GIVEN** un desktop
- **THEN** la card dell'identita' e' in fondo alla colonna, non in alto
- **AND** e' lei ad aprire il menu che tiene stato, comandi e persone

### Requirement: CONNECTION-PROGRESS-01 — L'allarme di connessione dice la fase vera, da quanto e il prossimo tentativo

L'allarme di connessione (SIDEBAR-STATUS-01, colonna su desktop e fascia sopra la
barra in basso sul telefono) SHALL nominare la fase in corso: primo collegamento,
connessione persa, server irraggiungibile (dopo 10 s senza socket), server che si
riavvia (annunciato dal frame `server:restarting` prima di chiudere), accesso
revocato (chiusura 4003: definitiva, nessun nuovo tentativo), riallineamento dopo
la riapertura. Accanto SHALL dire da quanto il filo è caduto e, dal secondo
tentativo in poi, il suo numero e fra quanti secondi parte il prossimo, o che un
tentativo è in corso, e
SHALL offrire «Riprova ora», che riparte subito e azzera l'attesa.

Lo stato della connessione SHALL avere UNA fonte: lo stato che il gancio della
socket espone e quello che l'allarme mostra SHALL essere lo stesso, senza un
secondo stato ritardato accanto. Un'interruzione che finisce entro 2 s, all'avvio
come dopo una perdita e qualunque ne sia la causa, NON SHALL mostrare niente: né
l'allarme, né la spia, né il riallineamento che la chiude. Oltre i 2 s l'allarme
SHALL comparire. Un accesso revocato SHALL essere detto subito. La soglia SHALL
essere una sola, uguale su desktop e telefono.

Un progresso SHALL essere contato solo dove il totale è noto: il riallineamento
ha tre passi (socket aperta, `welcome`, `ui-state:init`) e si legge «passo N di
3» con una barra a tre segmenti; i tentativi non hanno un totale e NON SHALL
avere una barra. Il riallineamento SHALL comparire solo dopo una perdita, NON
all'avvio, e NON SHALL restare oltre 10 s dall'apertura. Se il server torna su
una versione diversa, il riallineamento SHALL nominarla. Ogni perdita nuova SHALL
contare il tempo da sé, non da una perdita precedente. Senza niente da dire
l'allarme NON SHALL occupare altezza.

#### Scenario: deploy
- **GIVEN** il server che annuncia il riavvio e chiude
- **THEN** l'allarme SHALL dire «Il server si sta riavviando» con tempo e prossimo tentativo
- **AND** alla riapertura SHALL mostrare «passo N di 3» e la nuova versione

#### Scenario: rete persa a lungo
- **GIVEN** tentativi che falliscono ognuno in meno di 10 s
- **THEN** dopo 10 s dal distacco l'allarme SHALL dire «Server irraggiungibile»

#### Scenario: dispositivo revocato
- **GIVEN** la socket chiusa con codice 4003
- **THEN** l'allarme SHALL dire «Accesso revocato» e NON SHALL partire un nuovo tentativo

#### Scenario: avvio sano
- **GIVEN** un primo collegamento che riesce
- **THEN** il riallineamento NON SHALL comparire

#### Scenario: ricaricamento con un collegamento che torna subito
- **GIVEN** una pagina ricaricata il cui collegamento fallisce e torna entro 2 s
- **THEN** l'allarme e la spia NON SHALL comparire in nessun fotogramma

### Requirement: SIDEBAR-COLOR-01 — Il colore scelto per un topic e' uno swatch quadrato, mai un pallino

Il colore che chi usa l'app sceglie per un topic SHALL essere disegnato come uno
SWATCH QUADRATO (angoli quasi vivi). NON SHALL essere un cerchio: ogni indicatore
di STATO della colonna (serve attenzione, sta lavorando, ha finito) e' rotondo, e
un colore scelto con la stessa forma si legge come uno stato che non c'e'.

#### Scenario: un colore scelto accanto a un pallino di stato
- **GIVEN** un topic con un colore scelto
- **THEN** il colore SHALL avere angolo quadrato e NON SHALL usare `rounded-full`

### Requirement: STATUSLINE-05 — I livelli del menu utente si aprono DI LATO, e gli agenti in corso si contano dal pulsante

Le voci del menu della card SHALL essere raggruppate per gerarchia, separate da
una riga sottile, ciascuna con la sua icona: account, persone, comandi della
colonna, macchina e app.

NESSUNA ECCEZIONE, ed e' la meta' che mancava: la regola valeva per le liste di
persone e per gli agenti, mentre «prestazioni e sistema» e «versione» si
aprivano ancora DENTRO la colonna. Un menu in cui due voci su sei si comportano
in modo diverso non ha una regola, ha due abitudini. Quindi QUALUNQUE voce con
un sottolivello SHALL aprirlo di lato.

Un livello annidato NON SHALL aprirsi ad accordion. Un accordion spinge in giu'
tutte le righe sotto di se': con tre sezioni il menu diventa una colonna da
scorrere e la voce che si e' appena premuta non e' piu' dove la si era lasciata.
Il livello SHALL aprirsi come un secondo pannello ACCANTO alla riga, a destra, e
a sinistra quando a destra non c'e' spazio. SHALL essere lo STESSO componente di
menu di tutta l'app (una seconda implementazione di tendina diverge il giorno
dopo su posizione, chiusura e occlusione della pane browser nativa), quindi il
pannello ospite NON SHALL cambiare altezza quando un livello si apre.

Il livello SHALL aprirsi al passaggio del puntatore e da tastiera con la freccia
DESTRA; la freccia SINISTRA SHALL chiuderlo e riportare il fuoco sulla riga da
cui e' partito. Escape SHALL chiudere UN livello per volta: il primo il livello,
il secondo il menu.

Gli agenti attivi SHALL essere UNA riga di riepilogo col conteggio, e l'elenco
SHALL stare nel livello che quella riga apre.

QUELLA RIGA E' ANCHE QUELLA DELLE PRESTAZIONI. «Chi sta lavorando» e «quanto
costa questa macchina» erano due voci una sopra l'altra, e sono la stessa
domanda a due ingrandimenti: il numero senza i nomi non dice cosa spegnere, i
nomi senza il numero non dicono se conviene. SHALL essere una voce sola, che in
coda porta i conteggi e il consumo (memoria e CPU, leggibili senza aprire
niente) e nel livello i nomi di chi lavora («Agenti e lavori», HUBBR-13, coi
filtri In corso, In attesa e Finiti) accanto alle misure («Prestazioni»).
Il dettaglio di QUANTO PESA CIASCUNA SEZIONE (le sessioni, i pannelli browser,
i task in memoria) SHALL essere leggibile in quel livello, e cio' che e' piu'
grande di una schermata SHALL scendere di un livello ancora invece di allungare
il primo: la macchina in se' (processi, dischi, il server) e' l'esempio.

I COMANDI DELLA COLONNA SHALL essere GERARCHIZZATI, non una fila piatta. Sei
righe alla pari («mostra archiviati», «vista per stato», «riunisci i pannelli»,
«disponi a griglia», «cronologia», «impostazioni») costringono a leggerle tutte
per trovarne una: SHALL essere raccolte per soggetto (cosa mostra la colonna,
com'e' disposta la finestra), e la voce che le raccoglie SHALL dire in coda come
sta adesso, cosi' il raggruppamento non costa lo sguardo che fa risparmiare.

LE IMPOSTAZIONI SHALL portare direttamente alla loro sezione. Aprire il
pannello e poi cercare la riga dentro sono due ricerche per una intenzione
sola: il livello SHALL elencare le sezioni, e ciascuna SHALL aprire il pannello
GIA' su quella. L'elenco SHALL essere lo stesso dato da cui il pannello disegna
la sua colonna, mai una seconda lista scritta a mano.

IL CONTEGGIO DEGLI AMICI SHALL comparire solo quando c'e' qualcuno online (o
qualcuno da accettare). «0 di 7 online» spende la coda della riga sull'unico
stato che non ha niente da dire, e un totale che non cambia mai non e' una
notizia: e' la stessa regola che le chip in fondo alla colonna gia' seguono.

Il pulsante che apre il menu SHALL portare, gia' a menu chiuso, il numero degli
agenti che stanno lavorando, come pastiglia numerica dello stesso stile dei badge
di notifica. Quel numero e la lista SHALL venire dalla STESSA derivazione: un
badge che conta con una regola sua e' un badge che un giorno dice due mentre la
lista ne mostra tre, e chi guarda crede al badge.

#### Scenario: un gruppo con sottolivello
- **GIVEN** un desktop col menu della card aperto
- **WHEN** si preme una riga che ha un sottolivello
- **THEN** il pannello del livello SHALL cominciare al bordo destro del menu che
  lo possiede, o oltre
- **AND** il menu che lo possiede NON SHALL diventare piu' alto
- **AND** il livello NON SHALL essere un discendente del pannello ospite

#### Scenario: dalla tastiera
- **GIVEN** il fuoco su una riga con sottolivello
- **WHEN** si preme la freccia destra
- **THEN** il livello SHALL aprirsi
- **AND** la freccia sinistra SHALL richiuderlo col fuoco di nuovo sulla riga
- **AND** Escape SHALL chiudere prima il livello e poi il menu

#### Scenario: due agenti al lavoro
- **GIVEN** due sessioni che stanno rispondendo
- **THEN** il pulsante in fondo alla colonna SHALL mostrare 2 a menu chiuso
- **AND** il livello degli agenti SHALL elencare quelle due sessioni
- **AND** il numero sul pulsante SHALL essere esattamente quante righe elenca

#### Scenario: le prestazioni non si aprono dentro
- **GIVEN** un desktop col menu della card aperto
- **WHEN** si preme la riga degli agenti e delle prestazioni
- **THEN** il livello SHALL aprirsi ACCANTO alla riga
- **AND** SHALL contenere sia i nomi di chi sta lavorando sia le misure
- **AND** il menu che lo possiede NON SHALL diventare piu' alto

#### Scenario: anche la versione
- **GIVEN** lo stesso menu
- **WHEN** si preme la riga della versione
- **THEN** il pannello della versione SHALL aprirsi di lato, non sopra il menu
- **AND** il numero, il segno di build vecchia e il badge «dev» SHALL restare
  leggibili sulla riga, senza aprire niente

#### Scenario: nessun amico online
- **GIVEN** una persona con amici, nessuno dei quali online e nessuna richiesta
- **THEN** la riga degli amici NON SHALL portare nessun conteggio
- **AND** appena uno di loro e' online la coda SHALL dire quanti

#### Scenario: dritto a una sezione delle impostazioni
- **GIVEN** il menu della card aperto
- **WHEN** si apre il livello delle impostazioni e si sceglie una sezione
- **THEN** il pannello SHALL aprirsi gia' su quella sezione

### Requirement: TOPIC-COLOR-01 — Il colore scelto per una chat si vede sulla riga e sulla tab

Un colore scelto con «Cambia colore» o nelle impostazioni della chat SHALL vedersi
come un segno colorato prima del nome sulla riga della chat nella colonna e sulla
sua tab. Il colore che una chat ha senza che nessuno l'abbia scelto (il default
salvato alla creazione o dalla colonna del database) NON SHALL dipingersi, così la
colonna di chi non ha mai scelto un colore non cambia. È il «visual color indicator»
che TOPIC-02 chiede già.

#### Scenario: scegliere un colore
- **GIVEN** una chat senza colore scelto
- **THEN** la sua riga e la sua tab non hanno il segno colorato
- **WHEN** scelgo un colore con «Cambia colore»
- **THEN** la riga e la tab hanno il segno di quel colore
- **AND** dopo un ricarico il segno c'è ancora

### Requirement: AGCFG-01 — Anagrafica di Jarvis e Visione nella vista Agenti

The Agents view SHALL open, where jarvis-channels is installed, on a registry with one tab per always-on agent (Jarvis, Visione) carrying the channels' health from `jarvis-channels health`, the incoherences of its configuration, its personality (`IDENTITY.md`, `SOUL.md`) editable and saved explicitly, its model and accounts (tokens named by their Keychain entry, never shown), its chats with a switch for «Risponde» and one for «Solo se citato», and its scheduled jobs with a switch each. A switch SHALL write only that agent's rule (Visione's chat carries Visione's account). Without jarvis-channels the view SHALL stay the sessions list.

#### Scenario: Switches write to the right agent
- **GIVEN** Jarvis and Visione both with a rule for the same Discord chat
- **WHEN** Visione's «Solo se citato» is switched on and Jarvis's morning brief switched off
- **THEN** `/api/agent-config/chat` SHALL receive Visione's account and `/api/agent-config/job` the job's id with `paused: true`, and the note SHALL say it is saved

### Requirement: AGCFG-02 — Scritture sicure nei file di jarvis-channels

Every write from the registry SHALL be validated, SHALL copy the file into `jarvis-channels/backups/` first and SHALL replace it atomically; a refused input SHALL leave the file identical. A change to `config.json` SHALL restart the service only with no turn in flight (`inflight.json` empty), otherwise SHALL say it applies at the next restart.

#### Scenario: Bad input leaves the file untouched
- **GIVEN** the configuration files
- **WHEN** an edit names a chat that does not exist, a non-boolean switch, a file outside IDENTITY/SOUL or an empty personality
- **THEN** it SHALL be refused and the file SHALL be byte-identical

### Requirement: AGCFG-03 - Istruzioni per chat, chi può scrivere e orari dei lavori

From the registry a chat row SHALL open in place on its own instructions and on who may write (ids, empty means everyone), and a job row on its schedule (a 5-field cron, every N minutes, or once at a time). Saving SHALL go through the same safe write as AGCFG-02; a schedule jarvis-channels cannot run SHALL be refused and the file left identical. A chat both agents answer because it is routed to Visione SHALL read «due agenti, voluto» and SHALL NOT be listed as an incoherence.

#### Scenario: Instructions, senders and schedule are saved
- **GIVEN** a chat with its instructions and a job at 8:00
- **WHEN** the senders become «921, 502» and the job's cron «30 7 * * 1-5»
- **THEN** `/api/agent-config/chat` SHALL receive the senders as a list with the instructions, and `/api/agent-config/job` the new cron

### Requirement: TOPIC-DONE-01 - A chat that says it is done is archived

A topic SHALL be archived like any other archive when all of these hold: its last message is an assistant reply untouched for 30 minutes; somebody SAID it is done, either with `declare_close_state` or with one of the phrases in `finishedSessionPhrases` (defaults built in, not negated) in that last message, and nothing took it back (CHAT-CLOSE-02: no person, no wake, no other hook's turn, no failed turn, no question after it); its close verdict is `closable`, so nothing is pending (a card that carries its own work is not, CHAT-CLOSE-02); no card it left to the board is still going on without carrying its own work (one in the backlog never counts); no person has it on screen (an awake window with it in front or in a pane that has a box in the layout, never a tab behind another; the next pass tries again); no work of the session is alive and its todo list has nothing open; its own checkout, when it has one, holds no uncommitted work (a git that does not answer counts as unsaved; a chat in the shared project folder is not read, since a change there cannot be told to be its own); and, when `turn-end` hooks run on that chat, the end-of-work turn is on record after the statement and ended well. That turn is the one asked for by a hook its owner declared `endOfWork` (HOOKS-04): with `turn-end` hooks and none declared so, no chat SHALL be archived by itself. A missing end-of-work turn SHALL be shown beside the button, which it does not block. A chat that is merely quiet SHALL NOT be archived. With the setting unset the built-in defaults SHALL apply, and with `off` nothing SHALL be archived, declared chats included. A chat archived this way SHALL be reopened, where it was, when a person opens it or writes into it; the card it opened SHALL keep a link to it. A chat a person brought back from the archive SHALL NOT be archived by itself until it has a newer assistant reply. A chat that had a tab SHALL be listed, under its name, in the history of closed tabs, however it was archived by somebody other than the window.

#### Scenario: Only the quiet finished chat is archived
- **GIVEN** three open chats: one ended with the phrase 90 minutes ago, one where the user wrote after the phrase, one ended with it a minute ago
- **WHEN** the sweep runs
- **THEN** only the first SHALL be archived

#### Scenario: Said, but still waiting
- **GIVEN** a chat that ended with the phrase 90 minutes ago and has an open pull request wait, and a quiet chat that never said it is done
- **WHEN** the sweep runs
- **THEN** neither SHALL be archived

#### Scenario: The end-of-work turn of a hook
- **GIVEN** an install with a `turn-end` hook declared `endOfWork` and a chat that said it is done
- **WHEN** the turn that hook asked for is still running, ended with an error or never started, or only another hook's turn is on record
- **THEN** the chat SHALL stay open
- **WHEN** that turn ends well, or the install has no `turn-end` hook
- **THEN** the chat SHALL be archived after 30 quiet minutes

#### Scenario: Something came after the statement
- **GIVEN** a chat declared closable an hour ago, after which a person wrote from a channel, a wake brought news, a turn died or a question was left
- **WHEN** the sweep runs
- **THEN** it SHALL NOT be archived

#### Scenario: A person is looking
- **GIVEN** a finished chat in front in an awake window
- **WHEN** the sweep runs
- **THEN** it SHALL stay open
- **WHEN** the person puts something else in front and the sweep runs again
- **THEN** it SHALL be archived

#### Scenario: Written into after the sweep
- **GIVEN** a chat the sweep archived
- **WHEN** a person sends a message into it
- **THEN** it SHALL be open again, with its tab, before the turn starts

#### Scenario: Reopened to be read
- **GIVEN** a chat the sweep archived
- **WHEN** a person reopens it, reads it and goes elsewhere
- **THEN** the sweep SHALL leave it open
- **WHEN** a newer reply says again it can be closed and stays untouched for 30 minutes
- **THEN** it SHALL be archived

#### Scenario: Unsaved work in the chat's own checkout
- **GIVEN** a finished chat whose own checkout holds an uncommitted file
- **WHEN** the sweep runs
- **THEN** it SHALL stay open
- **WHEN** the work is committed or only tooling files remain
- **THEN** it SHALL be archived

### Requirement: TOPIC-LISTED-01 - A chat created for the person shows under its project without being opened

A chat created through `POST /api/topics` inside a project with its first message (`initialMessage`, how a hand-off from another agent arrives) or with `listed: true` SHALL be marked `listed`. A chat that creates or opens a project by an explicit gesture (`create_project`, `open_project`, `/project`) SHALL be marked `listed` with no person's action, whoever the chat's parent is, even when another chat of the project is already listed, so that archiving one leaves the project to the others. A chat that enters a project with no other listed chat without such a gesture (`PATCH` of `projectPath`, move, auto-bind) SHALL be marked too, and a sub-agent is never marked that way, except by a move that names a registered project (`move_chat` with `project_path`): it SHALL be marked, whether or not it keeps its parent or already worked in that folder. Unlisted, archived, standalone, sub-agent, adopted and card chats do not count as another listed chat, and a standalone or card chat is never marked. A bare chat created in a project without either SHALL NOT be marked, so it stays tab-driven (TOPIC-09), and the sidebar SHALL list a listed chat under its project as a closed row while it has no open tab, whether its turn is running or finished, until it is archived. A board card session, or a sub-agent that only works in a folder, SHALL NOT be listed. A listed sub-agent in a project SHALL be drawn under the project, not under its parent and not left out with an agent's sessions; its chat SHALL NOT be archived by the end of its turn, by `stop_agent` or by the ended sub-agents sweep, so a resume by its parent finds the project where it was; once the person archives it, a later resume SHALL NOT list it again. `PATCH /api/topics/:id` with `listed` SHALL set or clear the mark.

#### Scenario: A handed-over chat is visible with no tab
- **GIVEN** a chat created with `POST /api/topics` in a project, never opened, and a board card session in the same project
- **WHEN** the sidebar is built
- **THEN** the project row SHALL hold the handed-over chat as a closed row, and SHALL NOT hold the card session

#### Scenario: An unlisted chat already there does not hide the newcomer
- **GIVEN** a project with a live chat that was never opened and is not `listed`
- **WHEN** another chat is moved into the project
- **THEN** the moved chat SHALL be `listed`

#### Scenario: A chat an agent hands over sits under the project, not with the agent
- **GIVEN** a chat in an agent's folder
- **WHEN** a chat is created with `POST /api/topics` for a project, with its first message, and later renamed
- **THEN** the project row SHALL hold it with no tab, and it SHALL NOT be one of the agent's sessions

#### Scenario: A project made by a sub-agent of an agent's chat is visible
- **GIVEN** a sub-agent (a `subagents` row) whose parent is a chat in an agent's folder
- **WHEN** it creates a project with `create_project` and its turn ends
- **THEN** the sidebar SHALL show the project holding the sub-agent's chat with no tab and no pin, and after the project is archived it SHALL NOT come back

#### Scenario: The parent stops and resumes the sub-agent that holds a project
- **GIVEN** a sub-agent that created a project and whose turn has ended
- **WHEN** its parent calls `stop_agent`, and later `send_to_agent`
- **THEN** the sidebar SHALL hold the project with the sub-agent's chat after each call

#### Scenario: Two chats asked for one project
- **GIVEN** a project one chat created and a second chat opened with `open_project`
- **WHEN** the first chat is archived
- **THEN** the sidebar SHALL still show the project, holding the second chat

#### Scenario: A project made by a chat with no tab is visible
- **GIVEN** a chat that no tab holds
- **WHEN** it creates a project with `create_project`
- **THEN** the chat SHALL be `listed`, and the sidebar SHALL show the project holding it
