## Purpose

Specifies behavioral scenarios for the application layout system including panel grid splitting, resizing, persistence, sidebar navigation, pane tab management, add-pane menu, and mobile responsiveness.

## Background

Common preconditions shared across scenarios:
- The user is logged into Topics App at http://localhost:3333
- The main application layout is visible with a sidebar on the left and a content area on the right
- At least one topic exists and is open as a chat pane in the tab bar

## Requirements

### Requirement: LAYOUT-01 — PanelGrid, Split, Resize & Persistence

The system SHALL support splitting the panel grid horizontally and vertically, resizing split panels via drag dividers, moving panes between groups, and persisting layout state across page reloads. The system SHALL fetch the latest state from the server on load and re-render with fresh data when it differs from the cached localStorage state, ensuring stale browser sessions display current state. This applies to both the top-level grid layout (PanelGrid) and project-internal layouts (ProjectWindow).

#### Scenario: Top-level grid split layout restored from server on fresh session
- **GIVEN** the user had a split grid layout (e.g., two panels side by side)
- **AND** the layout was saved to the server
- **WHEN** the user opens the app from a different browser session with no localStorage
- **THEN** the server's grid layout is fetched and applied
- **AND** the split layout is displayed correctly

#### Scenario: Split Right creates correct horizontal multi-column layout
- **GIVEN** a chat pane is open in the tab bar
- **WHEN** the user right-clicks the tab and selects Split Right
- **THEN** a vertical col-resize divider appears between the two panels
- **AND** both panels have their own independent tab bars
- **AND** the divider can be dragged to resize

#### Scenario: Split Down creates correct vertical multi-row layout
- **GIVEN** a chat pane is open in the tab bar
- **WHEN** the user right-clicks the tab and selects Split Down
- **THEN** a horizontal row-resize divider appears between the two panels
- **AND** both panels are stacked vertically
- **AND** the divider can be dragged to resize

#### Scenario: Project-internal split layout restored from server
- **GIVEN** a project window had a split layout (e.g., Files + Terminal side by side)
- **AND** the layout was saved to the server
- **WHEN** the user reloads the page
- **THEN** the project window restores with the same split layout and pane arrangement

#### Scenario: Mixed project and chat panels in multi-column split
- **GIVEN** a project panel and a chat panel are both open
- **WHEN** they are displayed in a multi-column layout (side by side)
- **THEN** both panels render with their own independent tab bars
- **AND** a col-resize divider separates them

#### Scenario: Project window nested multi-row multi-column splits
- **GIVEN** a project window is open with multiple panes
- **WHEN** the user performs Split Right and Split Down within the project window
- **THEN** the project window displays 3+ panes in a grid layout
- **AND** both row-resize and col-resize dividers are functional

#### Scenario: Mixed layout persists across reload
- **GIVEN** the user has a project panel and a chat panel in a multi-column split
- **AND** the layout was saved to the server
- **WHEN** the user reloads the page
- **THEN** both the project and chat panels are restored in the same multi-column layout

#### Scenario: Repositioning a tab does not reload the pane
- **GIVEN** a group holds several tabs and their panes are mounted (a browser pane has its page loaded, a chat pane its scroll position)
- **WHEN** the user drags a tab to another position inside the same strip
- **THEN** the tabs appear in the new order immediately
- **AND** no pane is detached from the document: no page is reloaded, no loader appears, nothing is fetched again
- **AND** the panes that were not dragged are left untouched

#### Scenario: A browser pane that changes group keeps its page
- **GIVEN** a browser pane is showing a loaded page inside a group
- **WHEN** the user drags its tab out of that group and into another one
- **THEN** the page is NOT reloaded: same document, same scroll, same session, and no loader is shown over it
- **AND** the pane itself is not rebuilt either, and neither is any other pane: see SPLITPERF-01

#### Scenario: Multi-row multi-column top-level grid
- **GIVEN** the user has performed Split Down (creating 2 rows) and Split Right within one row
- **WHEN** the grid renders
- **THEN** both row-resize and col-resize dividers are visible
- **AND** each cell has its own independent tab bar

#### Scenario: Stale project layout is replaced by fresh server state on load
- **GIVEN** a project window was previously opened with a specific tab layout
- **AND** the layout was changed on another device (or the server state was updated directly)
- **WHEN** the user opens a browser tab with stale localStorage referencing the old layout
- **THEN** the project window initially renders with the cached layout
- **AND** within a short time the project window re-renders with the server's current layout
- **AND** the final displayed state matches the server state

#### Scenario: User edits during fetch window are preserved
- **GIVEN** the app loads with stale localStorage and the server fetch is in flight
- **WHEN** the user adds or closes a pane before the server response arrives
- **THEN** the user's local changes are preserved
- **AND** the server response does not overwrite the user's changes

#### Scenario: Split Right via tab context menu creates side-by-side panels
- **GIVEN** at least two chat panes are open in the tab bar
- **WHEN** the user right-clicks a tab and selects Split Right from the context menu
- **THEN** a vertical column-resize divider appears between two panel groups
- **AND** both panel groups display their own tab bars

#### Scenario: Split Down via tab context menu creates above/below panels
- **GIVEN** at least two chat panes are open in the tab bar
- **WHEN** the user right-clicks a tab and selects Split Down from the context menu
- **THEN** a horizontal row-resize divider appears between two panel groups
- **AND** the panels are arranged vertically with one above the other

#### Scenario: Resize split panels by dragging col-resize divider
- **GIVEN** the panel grid has been split horizontally with a column-resize divider visible
- **WHEN** the user drags the column-resize divider to the right
- **THEN** the left panel group becomes wider and the right panel group becomes narrower
- **AND** the divider position updates to follow the drag

#### Scenario: Resize split panels by dragging row-resize divider
- **GIVEN** the panel grid has been split vertically with a row-resize divider visible
- **WHEN** the user drags the row-resize divider downward
- **THEN** the top panel group becomes taller and the bottom panel group becomes shorter
- **AND** the divider position updates to follow the drag

#### Scenario: Split layout persists after page reload
- **GIVEN** the user has split the panel grid and a resize divider is visible
- **WHEN** the user reloads the page
- **THEN** the split layout is restored with the same divider arrangement
- **AND** the panel groups reappear with their tabs

#### Scenario: Splitting works in project windows
- **GIVEN** a project window is open with at least one tab in its tab bar
- **WHEN** the user right-clicks a tab in the project window
- **THEN** a context menu appears with available actions

#### Scenario: Move pane between groups removes it from the source group
- **GIVEN** the panel grid has two groups with multiple tabs each
- **WHEN** a pane is moved from the source group to the target group
- **THEN** the pane is removed from the source group's tab bar
- **AND** the pane appears in the target group's tab bar
- **AND** the target group activates the moved pane

#### Scenario: Move last pane from group collapses that group
- **GIVEN** the panel grid has two groups where one group contains only a single tab
- **WHEN** the last pane is moved from that group to the other group
- **THEN** the now-empty group is removed from the layout
- **AND** the remaining group expands to fill the available space

#### Scenario: No duplicate tabs in initial state
- **GIVEN** the user opens the application
- **WHEN** the tab bar renders with open panels
- **THEN** no tab label appears more than once in the tab bar

#### Scenario: Main area has sufficient dimensions
- **GIVEN** the application is loaded in a standard desktop viewport
- **WHEN** the main content area renders
- **THEN** the main area width is greater than 400 pixels
- **AND** the main area height is greater than 300 pixels

#### Scenario: Tab bar height remains compact
- **GIVEN** a panel group is visible with a tab bar
- **WHEN** the tab bar renders
- **THEN** the tab bar height is less than 60 pixels

#### Scenario: Grid rows and columns respect maximum limits
- **GIVEN** the panel grid has existing splits
- **WHEN** the user attempts to split beyond the maximum allowed columns or rows
- **THEN** the grid does not exceed 4 columns or 4 rows

> Note: Maximum grid limits are enforced in source code but have limited direct E2E test coverage for the boundary case.

#### Scenario: Drag no-op when dropping tab on same position
- **GIVEN** a tab is being dragged within the same tab bar
- **WHEN** the user drops the tab at the same position it started from
- **THEN** no layout change occurs
- **AND** the tab order remains unchanged

#### Scenario: Layout state saved to server via API
- **GIVEN** the user has open panels in the application
- **WHEN** the panel state changes
- **THEN** the open panels list is saved to the server via the panels API endpoint
- **AND** the panel order is saved to the server via the panel-order API endpoint

#### Scenario: Layout state restored from persistence on load
- **GIVEN** panel state was previously saved to the server
- **WHEN** the user navigates to the application
- **THEN** the previously open panels are restored in the tab bar
- **AND** the main content area renders the restored panels

#### Scenario: StandaloneChatGroup renders with tab bar and chat content
- **GIVEN** the user opens a topic from the sidebar
- **WHEN** the chat pane loads
- **THEN** a tab bar is visible above the chat content
- **AND** the message input textbox is visible below the message list

#### Scenario: Closing all panels produces a clean empty state
- **GIVEN** multiple panels are open
- **WHEN** all panels are closed
- **THEN** no tabs remain in the tab bar
- **AND** reloading the page does not restore any stale panels

#### Scenario: Closing a split panel removes it without ghost panels
- **GIVEN** the panel grid has been split with a solo panel visible
- **WHEN** the user closes the tab in the solo panel
- **THEN** the solo panel group is removed from the layout
- **AND** the number of panel tab bars decreases

### Requirement: LAYOUT-02 — Sidebar, Pane Tabs, Add-Pane Menu & Mobile

The system SHALL support sidebar toggle, pane tab bar interactions including close and the tab sheet (`TABSHEET-01`), add-pane menu for inserting new pane types, project window sub-panels, tab drag reorder, connection status display, and mobile responsive layout.

#### Scenario: Sidebar toggle via keyboard shortcut
- **GIVEN** the sidebar is currently visible
- **WHEN** the user presses the keyboard shortcut to toggle the sidebar
- **THEN** the sidebar becomes hidden
- **AND** pressing the shortcut again makes the sidebar visible

#### Scenario: Sidebar toggle via toggle button
- **GIVEN** the sidebar toggle button is visible in the interface
- **WHEN** the user clicks the sidebar toggle button
- **THEN** the sidebar visibility toggles between visible and hidden

#### Scenario: Pane tab bar shows close button on each tab
- **GIVEN** a panel group has tabs in its tab bar
- **WHEN** the user views the tab bar
- **THEN** each tab displays a close button

#### Scenario: Right-click tab opens context menu with Close and Split options
- **GIVEN** a chat pane tab is visible in the tab bar
- **WHEN** the user right-clicks the tab
- **THEN** the tab sheet opens from the tab
- **AND** its first level includes a Close option
- **AND** its Disposizione level includes a Split Right option
- **AND** its Disposizione level includes a Split Down option

#### Scenario: Close tab via context menu
- **GIVEN** the sheet of a closable tab is open
- **WHEN** the user clicks the Close option
- **THEN** the tab is removed from the tab bar without a countdown
- **AND** the tab sheet is dismissed

#### Scenario: Add pane button opens dropdown menu
- **GIVEN** a panel group has a tab bar with an add pane button
- **WHEN** the user clicks the add pane button
- **THEN** a dropdown menu appears with pane type options

#### Scenario: Add pane menu lists available pane types
- **GIVEN** the add pane dropdown menu is open
- **WHEN** the user views the menu options
- **THEN** the menu includes options such as Files, Terminal, Git, Browser, Board, and Agents

#### Scenario: Select pane type from add pane menu adds new tab
- **GIVEN** the add pane dropdown menu is open
- **WHEN** the user selects a pane type from the menu
- **THEN** a new tab of that type is added to the tab bar

#### Scenario: ProjectWindow opens with sub-panels and tab bar
- **GIVEN** a project exists in the sidebar
- **WHEN** the user clicks the project entry in the sidebar
- **THEN** a project window opens with at least one tab in its tab bar

#### Scenario: ProjectWindow add-pane menu shows utility pane types
- **GIVEN** a project window is open
- **WHEN** the user clicks the add pane button in the project window
- **THEN** the dropdown menu shows utility types including Terminal, Git, and Browser

#### Scenario: Tab drag reorder within tab bar
- **GIVEN** multiple tabs are visible in a single tab bar
- **WHEN** the user drags a tab to a different position within the same tab bar
- **THEN** the tab order is rearranged to reflect the new position

> Note: Tab drag reorder uses HTML5 draggable attribute. E2E tests verify tabs are draggable but full reorder assertion is limited due to pointer event interaction complexity.

#### Scenario: Connection status indicator shows connected state
- **GIVEN** the application is loaded and the WebSocket connection is established
- **WHEN** the user views the connection status indicator
- **THEN** the indicator displays a connected status
- **AND** the indicator has an accessible label indicating the connection state

#### Scenario: Mobile viewport renders content at 375px width
- **GIVEN** the viewport is set to 375 pixels wide
- **WHEN** the application loads
- **THEN** meaningful content is rendered on the page
- **AND** the layout adapts to the narrow viewport

#### Scenario: Mobile sidebar may start hidden
- **GIVEN** the viewport is at mobile width
- **WHEN** the application loads
- **THEN** the sidebar may be initially hidden to maximize content area
- **AND** the main content or a navigation element is visible

#### Scenario: Project window internal pane layout persists across reload
- **GIVEN** a project window is open with a custom pane arrangement
- **WHEN** the user adds a non-chat pane and the layout is saved to the server
- **AND** the user reloads the page and reopens the project
- **THEN** the project window restores the previously saved pane arrangement
- **AND** the server layout data matches what was saved before the reload

#### Scenario: Cross-device panel sync updates without stale overwrites
- **GIVEN** the application is connected via WebSocket
- **WHEN** another device updates the panel state via the server API
- **THEN** the local panel list is updated to include the new panels
- **AND** the per-device focused panel is not overwritten by the sync

> Note: Cross-device sync is also relevant to the broader real-time collaboration system.

#### Scenario: Close Others removes all other tabs at once
- **GIVEN** three or more tabs are open in the tab bar
- **WHEN** the user right-clicks a tab and selects Close Others from the tab sheet
- **THEN** all other tabs are removed
- **AND** only the right-clicked tab remains

#### Scenario: Clicking tabs updates focus correctly
- **GIVEN** multiple tabs are visible in the tab bar
- **WHEN** the user clicks on different tabs in sequence
- **THEN** each clicked tab becomes the active tab
- **AND** the content area updates to show the selected pane
- **AND** the total tab count remains stable

### Requirement: CHROME-01 — Le righe di chrome NON dipingono e NON sfocano: le schede galleggiano

Le righe di chrome NON SHALL dipingere uno sfondo proprio: fra contenuto e barre
ci deve essere CONTINUITÀ, e uno sfondo proprio produce un gradino visibile —
misurato su entrambi i temi e su entrambi i gusci, fino a quattordici livelli di
differenza.

La barra delle schede NON SHALL nemmeno SFOCARE ciò che le passa sotto
(«volevo senza sfondo non blurrato», l'utente 29/08): una banda smerigliata si
legge come uno sfondo tanto quanto una tinta, e ciò che questa barra deve
mostrare sono le CARD delle schede appoggiate sul trascritto, senza niente in
mezzo.

LA SCHEDA SHALL avere un fondo OPACO e NON SHALL sfocare ciò che le sta dietro.
Il fondo era pieno al 93-99% e la sfocatura lavorava su quel resto, che a occhio
non si distingue; ma il motore dà uno strato grafico suo a ogni elemento che
filtra. Era uno strato per ogni scheda aperta: con 60 schede, 60 dei 100 strati
della finestra (misurato il 31/12).

La leggibilità dei nomi sopra il testo in movimento SHALL essere retta dal FONDO
DELLA SCHEDA, preso dalla superficie che il design system usa per ciò che
galleggia su contenuto denso (`--popover-bg`), e NON da un'ombra sull'etichetta.

Un'ombra sul testo NON SHALL essere usata. Era il rimedio a un terreno che
mancava — la scheda portava un velo al 5-30% e il trascritto ci passava
attraverso — e con un fondo vero diventa una seconda risposta a una domanda che
non esiste più, che si legge come una sbavatura attorno alle lettere. Misurato:
col velo e senza ombra il caso peggiore era 1,05:1; col fondo del design system
e senza ombra è 14,44:1 in chiaro e 11,58:1 in scuro.

Il fondo SHALL essere DERIVATO dal token, non ricopiato: il giorno in cui la
superficie dei popover viene ritarata, le schede SHALL seguirla.

Sotto il guscio nativo SHALL dipingere UNA SOLA superficie — il guscio della
finestra — e NESSUNA riga, né la prima né quella annidata.

La barra delle schede SHALL essere FUORI dal flusso, e la conversazione SHALL
cominciare SOTTO di lei: il varco in cima SHALL valere ESATTAMENTE l'altezza della
barra, e scorrendo i messaggi SHALL passare davvero dietro. Risalendo in cima, il
primo messaggio SHALL fermarsi al fondo della barra.

#### Scenario: una riga di chrome
- **GIVEN** una qualunque riga di chrome, in entrambi i temi
- **THEN** NON SHALL avere uno sfondo opaco proprio

#### Scenario: la barra delle schede
- **GIVEN** la barra delle schede, in entrambi i temi
- **THEN** il suo `backdrop-filter` SHALL essere `none`
- **AND** la card di una scheda NON SHALL sfocare, e il suo fondo SHALL essere opaco

#### Scenario: la conversazione che scorre
- **GIVEN** una chat che scorre sotto la barra
- **THEN** i messaggi SHALL passare dietro, e il varco in cima SHALL valere l'altezza della barra

### Requirement: CHROME-02 — Fra due righe impilate passa UN passo, e uno split le allinea

Fra due righe di chrome impilate SHALL passare UN SOLO passo, non due sommati:
sono state segnalate come «troppo lontane».

L'altezza della riga figlia e la variabile che il resto della pagina usa per
scostarsene SHALL COINCIDERE, o sotto la barra resta un vuoto.

In uno SPLIT le barre della STESSA riga SHALL essere ALLINEATE: stessa altezza,
stessa posizione, stesse schede alla stessa quota.

Col DITO la riga NON SHALL stringersi, e il varco SHALL restare quello della riga.

#### Scenario: due righe impilate
- **GIVEN** la riga dell'applicazione e quella del progetto
- **THEN** fra loro SHALL passare un solo passo

#### Scenario: uno split
- **GIVEN** due barre affiancate
- **THEN** SHALL avere la stessa altezza e la stessa quota

### Requirement: CHROME-03 — Il comando e la scheda hanno la STESSA misura, e la stessa aria

I comandi ai capi della barra e le schede SHALL avere la STESSA misura: comandi
più grandi delle schede nella stessa riga producono arie diverse, ed è stato
segnalato due volte.

L'aria sopra e sotto SHALL essere la stessa per entrambi, e ogni comando SHALL
stare alla STESSA distanza dal proprio bordo, specchiata ai due capi. La striscia
delle schede SHALL fermarsi alla stessa distanza prima del comando, ai due capi, e
a inizio scorrimento la prima scheda NON SHALL toccarlo.

La misura SHALL cambiare col MODO D'USO — puntatore o dito — e la coerenza SHALL
valere in entrambi.

Su TELEFONO la striscia SHALL sparire e al suo posto SHALL comparire il NOME della
superficie; l'unico comando SHALL avere la misura da dito e la stessa aria, e la
riga svuotata NON SHALL spostarsi.

#### Scenario: un comando e una scheda nella stessa riga
- **GIVEN** entrambi
- **THEN** SHALL avere la stessa misura e la stessa aria

#### Scenario: schede di tipo diverso
- **GIVEN** chat, pagina e terminale aperti nella stessa barra
- **THEN** tutte le schede SHALL avere la stessa altezza

#### Scenario: il telefono
- **GIVEN** una finestra da telefono
- **THEN** SHALL restare un comando solo, con la misura da dito

#### Scenario: i comandi del progetto nel titolo del telefono
- **GIVEN** la finestra di un progetto con una chat dentro, larga 390
- **THEN** i comandi del progetto stanno nella riga del titolo, alti come il tasto della barra laterale e interi dentro la riga (09/12: da 44 venivano tagliati sopra e sotto), con l'area di tocco da 44 sotto un dito
- **AND** con la fascia dell'home indicator il compositore sta appena sopra di lei: dentro una chat la fila in basso non c'è (`MOBILE-CHROME-17`)

### Requirement: CHROME-04 — Il cerchio di chiusura cade dove cadeva il segno che sostituisce

Il comando che chiude una scheda SHALL atterrare ESATTAMENTE dove stava il segno
che sostituisce: se compare spostato, l'occhio vede il contenuto saltare.

Nessuna riga di testo SHALL nascere su una FRAZIONE di pixel: ereditare
l'interlinea del corpo del documento produce quote frazionarie, e il testo si vede
sfocato.

Un numero dentro un pallino SHALL essere centrato sui DUE assi, e la centratura
SHALL reggere con un carattere tipografico OSTILE: centrare sulla scatola del
testo invece che sui glifi produce uno scarto che cambia col font, e il banco
SHALL provarlo con un riferimento costruito apposta.

Il glifo di caricamento SHALL nascere su coordinate INTERE.

Col DITO l'area del comando di chiusura SHALL raggiungere la misura minima, il
glifo disegnato SHALL restare piccolo, e il tocco SHALL chiudere e poter ANNULLARE
senza colpire la scheda sottostante.

#### Scenario: un carattere tipografico ostile
- **GIVEN** un font con metriche diverse
- **THEN** il numero SHALL restare centrato

#### Scenario: il dito sul comando di chiusura
- **GIVEN** un tocco
- **THEN** SHALL chiudere, e l'annullamento SHALL essere raggiungibile

### Requirement: CHROME-05 — Le tre facce di una scheda sono la STESSA superficie

Una scheda ha tre facce — la tessera fissata, la riga nell'elenco, la scheda nella
barra — e SHALL condividere fondo, margini interni, corpo del testo e raggio: le
spaziature e i colori sono stati segnalati come incoerenti, e le misure lo
confermavano su tutti e tre gli assi.

Una riga SELEZIONATA SHALL distinguersi da una a riposo: entrambe dipinte, e con
fondi DIVERSI.

Fra due righe adiacenti SHALL passare lo stesso varco che passa fra due tessere, e
il filo che separa i fissati SHALL avere lo stesso spazio SOPRA e SOTTO.

Una tessera fissata SHALL essere alta esattamente quanto una riga.

Il comando di riga SHALL cadere alla stessa distanza dal bordo su riga e su
scheda, SHALL essere sempre l'ULTIMO elemento — nessun segnale alla sua destra —
e i segnali quieti che copre NON SHALL SPOSTARSI al passaggio del puntatore: SHALL
solo sbiadire.

#### Scenario: tessera e riga
- **GIVEN** la stessa scheda nelle due forme
- **THEN** SHALL avere lo stesso fondo, gli stessi margini e lo stesso corpo

#### Scenario: il passaggio del puntatore
- **GIVEN** i segnali quieti coperti dal comando
- **THEN** NON SHALL spostarsi, SHALL solo sbiadire

### Requirement: CHROME-06 — Un permalink apre IN-APP, e uno morto lo dice

Il collegamento permanente a una superficie SHALL essere lo STESSO da OGNI strada
che lo offre — il menu della scheda, il menu nell'elenco, la tavolozza dei
comandi — e SHALL identificare il SOGGETTO, non la finestra che lo mostra.

Un collegamento verso QUESTA applicazione, aperto dalla chat, SHALL aprirsi
DENTRO, senza passare dal navigatore di sistema e senza cambiare l'indirizzo della
pagina. La regola SHALL valere per TUTTE le forme: intercettarne una sola era
un'asimmetria.

Un collegamento MORTO SHALL ricadere sul navigatore esterno invece di restare
MUTO, e NON SHALL coniare una superficie fantasma.

A FREDDO un collegamento SHALL aprire la superficie giusta e LASCIARLE il fuoco,
anche quando l'idratazione della pagina arriva dopo e proverebbe a riprenderselo.
L'indirizzo SHALL essere CONSUMATO.

Una superficie GIÀ APERTA ma non a fuoco SHALL riceverlo.

Un soggetto INESISTENTE SHALL essere DICHIARATO tale. Una CARTELLA che esiste sul
disco SHALL essere un soggetto valido anche se non è mai stata registrata: la
risoluzione è asimmetrica fra ciò che vive sul disco e ciò che vive nel database.

Il gesto di copia SHALL scrivere negli appunti VERI.

#### Scenario: un collegamento verso questa applicazione
- **GIVEN** un permalink self-origin in chat
- **THEN** SHALL aprirsi dentro, senza navigatore esterno

#### Scenario: un soggetto inesistente
- **GIVEN** un permalink verso qualcosa che non c'è
- **THEN** SHALL essere dichiarato, senza coniare niente

### Requirement: CHROME-07 — I tre stati di una superficie si distinguono, e si raggruppano

Gli stati di una sessione — chi ASPETTA una decisione, chi ASPETTA una risposta,
chi LAVORA — SHALL essere distinguibili sulla scheda e nella riga, per segno E per
testo.

SHALL esistere una vista che li RAGGRUPPA: chi aspetta te, chi sta lavorando, il
resto.

La sezione «Attende te» SHALL contenere ogni riga che la sidebar colora come in
attesa, ambra o blu: per le chat l'unione `awaitingFeedbackTopics ∪
awaitingInputTopics`. Una chat ferma su una domanda o su un permesso dentro
l'app ha lo stream ancora aperto, e NON SHALL finire in «Al lavoro»: chi aspetta
precede chi lavora. I segnali della vista SHALL venire da una sola funzione pura
(`sidebarStateSignals`), la stessa che usa la coda di CHAT-WAIT-03.

La differenza fra chi aspetta e chi lavora SHALL essere visibile come TINTA e
RITMO, non solo come attributo: un esito verde non la dimostra a nessuno.

#### Scenario: le tre sessioni insieme
- **GIVEN** una in attesa di decisione, una in attesa di risposta, una al lavoro
- **THEN** SHALL essere distinguibili per segno e per testo

#### Scenario: la vista per stato
- **GIVEN** più sessioni
- **THEN** SHALL essere raggruppate per chi aspetta e chi lavora

#### Scenario: una domanda dentro l'app sta in «Attende te»
- **GIVEN** su `:13334`, vista per stato, una chat con lo stream aperto e l'ultima riga con `mcp__topics__ask_user_question` in `waiting_for_input`, che `GET /api/topics/streaming` riporta `waiting`
- **THEN** la sua riga sta in `sidebar-state-section-awaiting`
- **AND** non sta in `sidebar-state-section-working`

### Requirement: CHROME-13 — La gerarchia di fuoco della barra si MISURA, in tre gradini

La scheda che stai guardando, la scheda attiva di un gruppo che NON ha il fuoco e
una scheda a riposo SHALL essere tre superfici DIVERSE, e la differenza SHALL
essere un numero: fra due gradini adiacenti il rapporto di contrasto fra i due
fondi compositati SHALL valere almeno 1,1:1 — la soglia di percettibilità che
questo progetto usa già ovunque — e fra la scheda selezionata e una a riposo
almeno 1,25:1.

L'ordine dei tre gradini SHALL essere quello del fuoco: selezionata più staccata
dal fondo della pagina di quanto lo sia l'attiva-non-a-fuoco, che a sua volta
SHALL staccarsi più di una a riposo. Una scala che si inverte è peggio di una
piatta: dice il contrario.

La regola SHALL valere in tema CHIARO e in tema SCURO, e la misura SHALL essere
fatta sui fondi COMPOSITATI: quattro alpha dello stesso colore del fondo sono
quattro superfici diverse sulla carta e una sola sullo schermo.

Il gradino lo dice il fondo: il NOME SHALL avere l'inchiostro pieno su tutte e tre.
Un'attiva senza fuoco col nome più tenue di quelle a riposo direbbe il contrario.

Una scheda di PROGETTO SHALL rispondere alla stessa scala: è la superficie con
cui si legge se il progetto è quello selezionato.

#### Scenario: la scheda selezionata contro una a riposo
- **GIVEN** due schede nella stessa barra, una selezionata
- **THEN** i due fondi compositati SHALL distare almeno 1,25:1, nei due temi

#### Scenario: l'attiva di un gruppo senza fuoco
- **GIVEN** uno split con due celle, il fuoco in una sola
- **THEN** l'attiva dell'altra cella SHALL stare FRA la selezionata e una a riposo, a più di 1,1:1 da entrambe

#### Scenario: la scheda di un progetto
- **GIVEN** una scheda di progetto selezionata accanto a una chat a riposo
- **THEN** i due fondi SHALL distare almeno 1,25:1

### Requirement: CHROME-14 — Una scheda di progetto si legge come tale, in ogni stato

Una scheda di progetto SHALL portare un'icona sola, intera, tanto a riposo quanto
SELEZIONATA: il logo del progetto se ne ha uno, altrimenti l'icona di tipo
progetto. Sul logo NON SHALL esserci un secondo segno: il logo dice già di quale
progetto si tratta, e a 14 px un glifo sopra si legge come una macchia (1/1). Il
solo segno ammesso sull'angolo è l'avviso di condivisione con un'organizzazione
(TABSLOT-03), largo zero: dice che qualcun altro legge questa sessione.

#### Scenario: progetto col suo logo
- **GIVEN** una scheda di progetto che ha un logo, con le tab in alto o di lato
- **WHEN** è a riposo, poi selezionata
- **THEN** SHALL mostrare il logo intero e nessun altro segno, e il nome NON SHALL spostarsi

#### Scenario: progetto senza favicon, a riposo
- **GIVEN** una scheda di progetto che non ha un'icona spedita
- **THEN** SHALL portare comunque il marcatore di tipo progetto

#### Scenario: progetto senza favicon, selezionato
- **GIVEN** la stessa scheda, ora selezionata
- **THEN** il marcatore di tipo SHALL restare visibile

#### Scenario: una chat non lo porta
- **GIVEN** una scheda di chat, in qualunque stato
- **THEN** NON SHALL portare il marcatore di tipo progetto

### Requirement: CHROME-12 — Prima si ferma, poi si chiude, e il segnale di lavoro sta in coda

Al passaggio del mouse, o col fuoco da tastiera, lo slot di una tab (TABSLOT-02)
SHALL diventare UN comando, nello stesso punto del segnale che sostituisce:
FERMARE se la tab ha un turno vivo che si può fermare, altrimenti CHIUDERE.
Fermato il turno, lo stesso slot SHALL diventare CHIUDERE. Nella tab SHALL NON
comparire mai Ferma e Chiudi affiancati. La tab di un PROGETTO SHALL NON offrire
Ferma: un clic accanto alla chiusura fermerebbe tutti i suoi agenti.

Su un dispositivo touch, dove il passaggio del mouse non esiste, il comando
SHALL stare sulla tab selezionata, con la stessa regola.

Il comando di stop SHALL essere lo STESSO del compositore della chat: un secondo
percorso per fermare un turno è un secondo modo di fermarlo a metà.

Nella riga della barra laterale il binario dei comandi resta com'era: Ferma e
poi Chiudi, in quest'ordine, e il segnale di lavoro ULTIMO, nello slot del
comando di chiusura.

Il glifo di caricamento SHALL essere UNO per tutte le superfici e SHALL venire
dal set di icone del prodotto: mai un'emoji, mai un disegno di questa sola
superficie.

Un tempo che SCORRE SHALL distinguersi da un tempo FINITO per il MOVIMENTO, non
per la tinta: il numero vivo SHALL restare nell'inchiostro normale del testo e
SHALL conservare la propria animazione.

#### Scenario: la scheda che streama
- **GIVEN** una tab di chat con un turno in corso
- **WHEN** ci si passa sopra col mouse o ci si arriva da tastiera
- **THEN** lo slot SHALL mostrare Ferma, e nessun Chiudi accanto

#### Scenario: fermare e poi chiudere
- **GIVEN** una tab con un turno in corso
- **WHEN** si preme Ferma nello slot
- **THEN** il turno SHALL terminare, la tab SHALL restare aperta, e lo stesso slot SHALL diventare Chiudi

#### Scenario: la scheda ferma
- **GIVEN** una tab senza turno in corso
- **THEN** lo slot al passaggio SHALL mostrare il solo comando di chiusura

#### Scenario: il progetto
- **GIVEN** una tab di progetto con figli al lavoro
- **WHEN** ci si passa sopra
- **THEN** lo slot SHALL mostrare Chiudi, mai Ferma

### Requirement: PANE-01 — Il crollo di UNA superficie non porta giù le altre

Ogni superficie della griglia SHALL avere il PROPRIO recinto d'errore. Con un
recinto solo attorno all'INTERA griglia, insieme alla superficie rotta sparivano
quelle sane: terminali attaccati, chat in streaming, navigatori.

La superficie rotta SHALL mostrare il proprio errore e un modo per RIPROVARE; la
barra delle schede SHALL restare viva; le altre superfici SHALL continuare a
funzionare.

Una superficie il cui SOGGETTO non esiste più NON SHALL abbattere la finestra:
la barra SHALL restare, il corpo SHALL DEGRADARE dichiarando che non si trova, e
si SHALL poter navigare altrove.

SHALL esistere la CONTROPROVA: senza guasti, NESSUNA superficie SHALL mostrare un
errore.

#### Scenario: un pezzo di codice che non carica
- **GIVEN** una superficie il cui codice fallisce il caricamento
- **THEN** solo quella SHALL mostrare l'errore

#### Scenario: un soggetto che non esiste
- **GIVEN** una superficie attiva il cui soggetto non risolve
- **THEN** la finestra SHALL restare viva

### Requirement: CHROME-08 — La zona di trascinamento la mette il DISEGNO, e nessuna resta scoperta

L'attributo che rende una zona trascinabile SHALL essere messo dal DISEGNO della
pagina, non da un osservatore delle modifiche: con molti terminali attivi quello
produceva migliaia di eventi al secondo.

Spostato il costo, il rischio diventa la DIMENTICANZA: NESSUNA zona dichiarata
SHALL restare senza il proprio attributo, comprese quelle montate DOPO l'avvio.

Le SCHEDE NON SHALL trascinare la finestra.

Sotto la preferenza di MOTO RIDOTTO i comandi NON SHALL spostarsi, e l'angolo
della barra SHALL restare raggiungibile: un comando incollato a mezzo pixel dal
bordo intercetta il gesto e fa scadere ciò che ci prova.

#### Scenario: una zona montata dopo l'avvio
- **GIVEN** chrome che compare dopo il primo disegno
- **THEN** SHALL portare il proprio attributo

#### Scenario: il moto ridotto
- **GIVEN** la preferenza attiva
- **THEN** i comandi NON SHALL spostarsi, e l'angolo SHALL restare raggiungibile

### Requirement: CHROME-09 — Il vetro c'è anche su Windows, ed è di FINESTRA INTERA

Sotto il guscio nativo la finestra SHALL avere un fondo smerigliato NATIVO su
entrambe le piattaforme, non solo su macOS: vibrancy per-regione sul Mac, tenda
DWM su Windows 11.

Su Windows la tenda SHALL essere **Acrylic**, non Mica: Mica campiona soltanto lo
sfondo del desktop, quindi con un'altra finestra dietro non mostrerebbe nulla di
ciò che c'è davvero sotto — che è esattamente l'intento del disegno sul Mac. La
scelta SHALL restare UNA costante sola, così passare a Mica costa una riga.

La tenda SHALL seguire il tema chiaro/scuro dalla STESSA porta che già
sincronizza il cromo nativo (il comando che riceve la MODALITÀ, non il tema
risolto), e la modalità «sistema» SHALL leggere l'OS invece di pinnare un tema.

Il fondo della webview SHALL essere TRASPARENTE: un fondo opaco viene steso
sopra la tenda prima che la pagina disegni, e annulla qualunque backdrop DWM.
Per la stessa ragione la pagina SHALL dipingere traslucida dietro una classe
CONDIVISA fra le piattaforme, non dietro la classe di macOS: senza quella classe
il vetro nativo c'è e non si vede.

IL LIMITE È PARTE DEL CONTRATTO, non un difetto da inseguire. Le tende DWM sono
di FINESTRA INTERA e non esiste un equivalente per-regione: su Windows i varchi
fra le carte SHALL essere smerigliati anche loro, e NON trasparenti come sul
Mac, dove cadono sul desktop vero. Le chiamate per-regione (le IPC della
vibrancy) NON SHALL partire fuori da macOS.

Quando la preferenza di sistema «effetti di trasparenza» è SPENTA, Windows
appiattisce ogni backdrop: l'assenza di vetro in quel caso NON SHALL essere
letta come un difetto dell'applicazione, ed è il primo valore da rileggere prima
di toccare il codice.

#### Scenario: la finestra su Windows 11
- **GIVEN** il guscio desktop su Windows 11, con gli effetti di trasparenza attivi
- **THEN** la finestra SHALL portare la tenda Acrylic, e il fondo della webview SHALL essere trasparente

#### Scenario: il tema cambia
- **GIVEN** l'utente sceglie chiaro, scuro o «sistema»
- **THEN** la tinta della tenda SHALL seguire, dalla stessa porta del cromo nativo

#### Scenario: i varchi fra le carte
- **GIVEN** la finestra smerigliata su Windows
- **THEN** i varchi SHALL essere smerigliati, NON trasparenti, e nessuna IPC per-regione SHALL partire

### Requirement: SHEET-01 — Il foglio SEGUE il dito, e il tocco che chiude non aziona

Un foglio che entra dal basso SHALL SEGUIRE il dito durante il gesto: il bordo
SHALL stare dove è il dito, entro una tolleranza stretta.

Al RILASCIO SHALL decidere il GESTO, non solo la posizione: una corsa BREVE e
LENTA NON SHALL chiudere niente, e il foglio SHALL tornare al suo posto.

Con un pannello aperto, il PRIMO tocco fuori SHALL solo CHIUDERE, e il SECONDO
SHALL azionare: prima si chiude quello che sta davanti, perché non si vede
nemmeno dove si sta toccando.

#### Scenario: il gesto in corso
- **GIVEN** un dito che trascina il foglio
- **THEN** il bordo SHALL seguirlo entro la tolleranza

#### Scenario: un pannello aperto
- **GIVEN** un tocco fuori dal pannello
- **THEN** SHALL chiudere soltanto, senza azionare ciò che c'è sotto

### Requirement: PREVIEW-01 — Più evidenze si sfogliano, e la scheda di consegna non si ripete sulla card

Quando le evidenze sono più di una SHALL essere SFOGLIABILI: puntini che dicono
QUANTE sono, la ROTELLA che le muove — con il gestore NON passivo, o la pagina
scorre invece — un puntino che porta dritto alla sua, e il click che apre la vista
ingrandita SENZA aprire il pannello del task.

Nella vista ingrandita SHALL essere possibile navigare da TASTIERA, con un
contatore che dice dove si è.

La scheda riassuntiva della consegna NON SHALL comparire sulla card, dove
ripeterebbe ciò che c'è già — misurata sulla bacheca vera, quasi metà delle card
in review ne mostrava una. Il controllo SHALL essere accompagnato dalla
CONTROPROVA che le anteprime VERE restano.

I file della consegna SHALL stare in un elenco APRIBILE: chiuso mostra il
CONTEGGIO, aperto i PERCORSI. Aprirlo NON SHALL aprire il pannello del task, e non
SHALL restare in uno stato di attesa perpetua.

#### Scenario: tre evidenze
- **GIVEN** più evidenze sulla stessa card
- **THEN** SHALL essere sfogliabili, e i puntini SHALL dire quante sono

#### Scenario: l'elenco dei file
- **GIVEN** l'elenco chiuso
- **THEN** SHALL mostrare il conteggio, e aprirlo NON SHALL aprire il pannello

### Requirement: PREVIEW-02 — La prova di consegna si vede aperta e a schermo intero, con il cursore prima/dopo

Nel dettaglio della card la prova SHALL stare in cima alla Conversazione, larga
quanto il pannello e già aperta, senza clic. Un clic sulla prova, dal dettaglio o
dall'anteprima sulla card, SHALL aprirla a schermo intero: fondo scuro, immagine
alla risoluzione vera, zoom con rotella e pizzico, frecce se le prove sono più di
una, chiusura con Esc o con la X.

Se la prova è un prima/dopo (due file, o un affiancato con le etichette
prima/dopo o reference/dopo) lo schermo intero SHALL mostrare un cursore che scorre
fra Prima e Dopo sulla STESSA immagine, con le etichette; sul telefono il cursore
SHALL trascinarsi col dito.

#### Scenario: prima e dopo dalla card
- **GIVEN** una card con un file prima e un file dopo
- **WHEN** si clicca l'anteprima, si sposta il cursore e si preme Esc
- **THEN** SHALL aprirsi la vista con le due etichette, il cursore SHALL muoversi e Esc SHALL chiuderla

### Requirement: TYPO-01 — Nessun glifo viene tagliato dalla propria riga

Nessuna coda e nessun accento SHALL essere TAGLIATO dalla riga che lo contiene:
un'interlinea pari esatta al corpo del testo crea una riga alta quanto il
carattere, ma i glifi vivono nella scatola del FONT e ne escono sopra e sotto — a
tagliare è il contenitore che nasconde l'eccedenza.

La verifica SHALL guardare i glifi VERI — code discendenti e lettere accentate —
non l'altezza dichiarata.

#### Scenario: una coda discendente
- **GIVEN** un testo con lettere che scendono sotto la linea di base
- **THEN** NON SHALL essere tagliato

#### Scenario: una lettera accentata
- **GIVEN** un accento sopra la linea del corpo
- **THEN** NON SHALL essere tagliato

### Requirement: TOOLTIP-01 — Il suggerimento nostro sostituisce quello nativo, e lo RIMETTE

Il suggerimento dell'applicazione SHALL sostituire quello nativo al passaggio del
puntatore, e SHALL RIMETTERE l'attributo nativo quando il puntatore esce: toglierlo
e non rimetterlo è una regressione di accessibilità SILENZIOSA — a schermo sembra
tutto a posto, anzi meglio, e intanto chi legge con un lettore di schermo ha perso
il testo.

Un click SHALL chiuderlo SUBITO, invece di lasciarlo appeso.

SHALL essere MULTIRIGA: è metà della ragione per cui esiste. E NON SHALL mostrare
una chiave di traduzione grezza.

#### Scenario: il puntatore esce
- **GIVEN** un elemento che aveva un suggerimento nativo
- **THEN** l'attributo nativo SHALL tornare

#### Scenario: un click
- **GIVEN** il suggerimento aperto
- **THEN** SHALL chiudersi subito

### Requirement: CONTRAST-01 — Il contrasto si CALCOLA, e un token vale in TUTTI e due i temi

Il rapporto di contrasto del testo sui token dell'interfaccia SHALL essere
CALCOLATO contro una soglia, non giudicato a occhio. E' la classe di difetti che
una passata visiva non trova e un conto trova sempre: misurato il 2026-08-26 su
Topics installata, `--text-muted` dava **4,42** contro il fondo del chrome e
`--kbd-text` **4,44** contro il fondo del tasto — sotto il 4,5 che il testo
normale richiede, e di un margine che l'occhio non vede. Le sei voci sotto soglia
erano tutte tipo piccolo (11-12px): «No active items», «Persone», il numero di
versione in fondo alla colonna, le didascalie dei tasti.

Ogni token SHALL avere un valore VALIDO in ENTRAMBI i temi, e la prova SHALL
guardarli tutti e due. Un token con un valore del tema scuro dentro il tema
chiaro non degrada: sparisce. `--bg-panel` era `#1e1e1e` anche in chiaro, e il
suggerimento risultava testo `rgb(26,27,28)` su `rgb(30,30,30)` — un rapporto di
**1,03 su 21**, cioe' un rettangolo nero vuoto, mentre ogni altra proprieta'
(opacita', posizione, dimensione) diceva che era a posto.

#### Scenario: cio' che e' scritto nel fumetto della persona
- **GIVEN** un messaggio o un commento della persona con un link, un nome citato
  con la chiocciola, una citazione, del codice o una risposta a una domanda
- **WHEN** si legge nel tema chiaro o in quello scuro, a riposo o sotto il puntatore
- **THEN** ogni testo SHALL stare ad almeno 4,5:1 dal fumetto, la linea della
  citazione ad almeno 3:1, e un link SHALL restare sottolineato

#### Scenario: un token di testo sotto soglia
- **GIVEN** un token di testo il cui rapporto calcolato e' sotto 4,5
- **THEN** il banco SHALL fallire e SHALL nominare il token

#### Scenario: un token valido in un tema solo
- **GIVEN** un token che nel tema opposto porta il valore dell'altro
- **THEN** il banco SHALL fallire

#### Scenario: un messaggio vocale nel fumetto della persona
- **GIVEN** un messaggio vocale della persona, nel tema chiaro o in quello scuro
- **WHEN** e' fermo, sotto il puntatore o in riproduzione
- **THEN** i suoi colori SHALL venire dai token del fumetto, mai da un bianco
  fisso: i tempi SHALL stare ad almeno 4,5:1, e pulsante, segno, barra e parte
  gia' ascoltata ad almeno 3:1 dal fondo su cui stanno

### Requirement: UI-READ-01 — Bersagli, testo e contrasto si MISURANO su ogni superficie di ogni giorno

Ogni superficie che si tocca ogni giorno (sidebar e banner di versione, menu
utente e impostazioni, chat con i tool chiusi e aperti, composer e selettore
del modello, board con card, impostazioni e scheda del task, pane browser e
menu «+») SHALL rispettare tre numeri, nei due temi:

- **bersaglio**: l'area che RICEVE il click, misurata con `elementFromPoint`
  dal centro verso i bordi, SHALL essere almeno **24×24 px** a 1440×900 con il
  mouse (WCAG 2.2 AA, 2.5.8) e almeno **44×44 px** a 390×844 con il dito.
  L'area può venire dal box o da uno pseudo-elemento (`.tap-expand`,
  `.tap-expand-y`), purché sia l'elemento a rispondere: un bersaglio coperto da
  un altro conta zero;
- **testo**: ogni testo visibile SHALL stare ad almeno **11 px**
  (`--text-mini`). Sotto resta solo `--text-nano`, riservato a un conteggio o
  a un monogramma dentro una scatola fissa, nei file che `check:typography`
  elenca;
- **contrasto**: axe-core `color-contrast` SHALL non trovare niente, in chiaro
  e in scuro.

Una deroga SHALL stare in un elenco nel test, una riga col perché, e per i
bersagli con la misura a cui è stata accettata: sotto quella misura torna rosso.

Misurato il 04/10 prima delle correzioni: 258 rilievi, fra cui la X del banner
di aggiornamento a 8×12 (area 8×16 col mouse) e i banner del telefono dipinti
DIETRO la fila di bottoni in basso, dove un tocco su «Ricarica» finiva su
«Cerca».

#### Scenario: un bersaglio sotto soglia
- **GIVEN** un comando la cui area che risponde è 20×20 a 1440×900
- **THEN** `tests/e2e/usability-audit.spec.ts` SHALL fallire e SHALL nominare il
  selettore, la misura e il file del componente

#### Scenario: un bersaglio coperto
- **GIVEN** un bottone il cui centro è risposto da un altro elemento
- **THEN** il test SHALL fallire nominando chi lo copre

#### Scenario: un testo sotto 11 px
- **GIVEN** un testo visibile a 10 px su una delle superfici
- **THEN** il test SHALL fallire, e `check:typography` SHALL rifiutare la classe
  `text-micro` e `text-nano` fuori dai file che la riservano

#### Scenario: una deroga che peggiora
- **GIVEN** un bersaglio in deroga accettato a 36×44
- **WHEN** scende a 36×36
- **THEN** il test SHALL tornare rosso

### Requirement: EMPTY-01 — Il vuoto è una PRIMITIVA, leggibile nei due temi

Lo stato VUOTO SHALL essere una primitiva condivisa, non scritto a mano da ogni
pannello.

SHALL essere LEGGIBILE in ENTRAMBI i temi, raggiungendo il contrasto minimo per il
suo ruolo.

#### Scenario: una ricerca senza risultati
- **GIVEN** la cronologia cercata per una parola che non ha
- **THEN** il vuoto SHALL raggiungere il contrasto minimo

#### Scenario: il tema chiaro
- **GIVEN** il tema chiaro
- **THEN** il vuoto SHALL restare leggibile

### Requirement: RELOAD-01 — Un ricaricamento CHIESTO si annuncia, uno non chiesto resta muto

Un ricaricamento marcato dal guscio nativo SHALL ANNUNCIARSI a schermo: il difetto
non era il ricaricamento, era il SILENZIO — l'applicazione aveva obbedito, e
nessuno dei due lo sapeva.

Un ricaricamento NON marcato SHALL restare MUTO.

Il segno SHALL valere UNA volta sola.

#### Scenario: un ricaricamento chiesto dal guscio
- **GIVEN** il segno lasciato dal guscio
- **THEN** SHALL comparire l'annuncio

#### Scenario: un secondo ricaricamento
- **GIVEN** nessun segno nuovo
- **THEN** NON SHALL comparire niente

### Requirement: LAYOUT-20 — Le tessere fissate stanno in RIGHE, e nessun gesto perde o duplica una tessera

La disposizione delle tessere fissate SHALL essere a RIGHE, e OGNI operazione —
spostare, inserire una riga, riordinare dentro una riga, fondere ciò che arriva
da un altro dispositivo — SHALL essere INVARIANTE sull'insieme delle chiavi:
nessuna persa, nessuna duplicata, a nessun indice.

La riconciliazione SHALL essere IDEMPOTENTE anche quando l'elenco dei fissati
arriva con un DOPPIONE: il ramo dei mancanti lo accodava due volte e solo il giro
dopo lo raddrizzava, cioè la funzione dichiarata idempotente non lo era.

Uno spostamento verso DESTRA dentro la stessa riga NON SHALL scavalcare di uno, e
l'anteprima mostrata durante il gesto SHALL coincidere con il risultato del
rilascio. L'UNICA tessera di una riga, rilasciata sulla PROPRIA riga, NON SHALL
muoversi: togliendola prima, la riga svuotata spariva e l'indice puntava a quella
dopo — rimetterla dov'era FONDEVA due righe, in modo persistente e senza
annullamento.

Una tessera che occupa GIÀ una riga intera NON SHALL avere come bersaglio una
riga nuova sopra o sotto. Ogni bersaglio PERMESSO SHALL cambiare davvero
qualcosa: nessun bersaglio che accetta il rilascio e non fa niente.

La fusione con ciò che arriva da fuori SHALL rimettere ogni tessera NASCOSTA
accanto al vicino con cui stava, e una riga interamente nascosta SHALL rinascere
al suo posto, non in coda. Un riordino fatto con un filtro attivo SHALL RESTARE:
bastava riordinare due tessere con una ricerca attiva per appiattire su una riga
sola una disposizione fatta a mano, senza annullamento.

Le larghezze di una riga SHALL restare EQUE: una tessera aggiunta a una riga
equa NON SHALL nascere più stretta delle altre, e togliere una tessera SHALL
lasciare le altre uguali fra loro. Una riga arrivata STORTA da un client vecchio
SHALL essere raddrizzata. Le proporzioni salvate NON SHALL essere conservate:
nessuno può averle volute, non esiste un gesto per ridimensionare una tessera.

Il rilascio SHALL posare la tessera nella CELLA indicata, non in coda, e su una
riga NUOVA esattamente dove è stato lasciato.

#### Scenario: la tessera unica della sua riga
- **GIVEN** un rilascio sulla propria riga
- **THEN** NON SHALL succedere niente, e le righe NON SHALL fondersi

#### Scenario: un riordino con un filtro attivo
- **GIVEN** una ricerca che nasconde alcune tessere
- **THEN** la disposizione fatta a mano SHALL sopravvivere

### Requirement: LAYOUT-21 — Una tessera è alta quanto una riga, e l'aria del comando la lascia il CENTRAGGIO

Una tessera fissata SHALL essere alta ESATTAMENTE quanto una riga, su ENTRAMBI i
modi d'uso: l'invariante ha retto finora per INTERVENTO MANUALE — quando il
riquadro del comando è cresciuto, lo spazio interno è stato schiacciato a mano per
tenere ferma la tessera.

Il rientro del comando SHALL essere DERIVATO — la metà della differenza fra
tessera e comando — non SCELTO, e SHALL essere INTERO: un valore che produce mezzo
pixel è già stato un difetto. Lo spazio riservato SHALL essere largo quanto il
comando che vi si appoggia, e il rientro SHALL essere POSITIVO su entrambi i
rami, o i tre spazi coincidono e l'invariante smette di dire qualcosa.

I valori dichiarati nelle classi SHALL corrispondere ai numeri usati per il
calcolo: un valore scritto a mano da una parte e non dall'altra è come la riga è
diventata di un'altra misura senza che la tessera lo sapesse.

#### Scenario: la misura del comando cambia
- **GIVEN** un riquadro di comando più grande
- **THEN** il rientro SHALL riderivarsi, e la tessera SHALL restare alta come la riga

#### Scenario: un rientro frazionario
- **GIVEN** una differenza dispari
- **THEN** il banco SHALL fallire

### Requirement: LAYOUT-22 — Il tetto di una sezione si DERIVA dal numero di sezioni

Il tetto di altezza di una sezione di colonna SHALL essere DERIVATO dal numero di
sezioni che la colonna monta davvero, non scritto come frazione fissa: aggiungerne
una lasciando il tetto fermo darebbe a tre sezioni piene tutto lo spazio e
all'ultima zero.

Il tetto SHALL essere una PERCENTUALE del contenitore, non dell'altezza della
finestra: richiede un contenitore con un'altezza definita, ed è quello il
contratto.

#### Scenario: una sezione in più
- **GIVEN** un numero di sezioni diverso
- **THEN** il tetto SHALL cambiare di conseguenza

#### Scenario: l'unità del tetto
- **GIVEN** il valore calcolato
- **THEN** SHALL essere relativo al contenitore, non alla finestra

### Requirement: PANE-02 — L'identificativo di una superficie si COSTRUISCE, e ciò che è indirizzabile lo dichiara

L'identificativo di una superficie SHALL essere costruito dal suo TIPO e dalla sua
chiave, in forma STABILE dove una chiave esiste, e con un valore sorteggiato solo
dove non esiste. Ogni forma SHALL avere il proprio riconoscitore e il proprio
estrattore, e i due SHALL fare andata e ritorno.

Una chiave che porta un percorso SHALL essere CODIFICATA nell'identificativo e
GREZZA nella chiave di fissaggio: fissare nel contratto la forma codificata era
fissare il difetto per cui la colonna non trovava mai il progetto fissato da una
scheda. La normalizzazione SHALL essere IDEMPOTENTE e NON SHALL esplodere su una
codifica illeggibile.

La chiave di SESSIONE di una chat NON SHALL essere l'identificativo nudo: era
proprio quello a farsi passare per una sessione. Un discorso SCONOSCIUTO SHALL
dare «niente», non l'identificativo nudo.

Ciò che compare nei menu di creazione SHALL essere deciso da una DICHIARAZIONE
sull'ambito, non da un filtro scritto a mano nel menu: perdendolo, una superficie
comparirebbe anche dove il suo motore non c'è e aprirebbe una superficie vuota. I
tipi FISSI NON SHALL comparire mai, e un tipo singolo già presente SHALL essere
escluso.

L'indirizzabilità SHALL essere DICHIARATA: i tipi il cui identificativo è
sorteggiato a ogni apertura NON SHALL essere indirizzabili, e quel «niente» È il
cancello della voce di menu. Per una differenza il progetto SHALL essere quello
del CONTENUTO, non quello della finestra che lo ospita: altrimenti il collegamento
copiato ricompone un percorso che non esiste.

Un tipo senza una propria configurazione SHALL ricadere su quella predefinita.

#### Scenario: un progetto fissato da una scheda
- **GIVEN** la chiave di fissaggio
- **THEN** SHALL essere la forma grezza, non quella codificata

#### Scenario: una differenza ospitata da un altro progetto
- **GIVEN** un file di un progetto aperto dentro un altro
- **THEN** l'indirizzo SHALL portare il progetto del file

### Requirement: PANE-13 — Lo scorrimento ripristinato si CLAMPA dentro ciò che è davvero scorribile

Un offset di scorrimento ripristinato SHALL essere limitato all'intervallo
REALMENTE disponibile: un dispositivo che aveva più contenuto lascia un valore che
sull'altro non esiste.

Un valore assente, negativo o non finito SHALL valere zero. Un contenuto più
corto della finestra SHALL dare zero, non un valore negativo.

#### Scenario: contenuto più corto della finestra
- **GIVEN** nessuno scorrimento possibile
- **THEN** l'offset SHALL essere zero

#### Scenario: un offset più grande del massimo
- **GIVEN** un valore ripristinato troppo grande
- **THEN** SHALL essere limitato al massimo

### Requirement: PANE-04 — Il registro delle mutazioni è un anello LIMITATO che avvisa tutti

Le azioni sul deposito delle superfici SHALL essere registrate in ORDINE, in un
anello di dimensione LIMITATA: oltre il tetto escono le più vecchie.

Ogni registrazione SHALL avvisare OGNI iscritto, e l'iscrizione SHALL restituire
il modo per disdirsi.

#### Scenario: oltre il tetto
- **GIVEN** più azioni della capacità
- **THEN** SHALL restare le più recenti, in ordine

#### Scenario: più iscritti
- **GIVEN** più ascoltatori
- **THEN** SHALL essere avvisati tutti

### Requirement: PANE-05 — Uno Spazio cancellato NON RESUSCITA, e lo spazio predefinito non è un record

Gli Spazi SHALL essere creati, rinominati e cancellati in modo SOFT — con una
lapide DENTRO il record — e le superfici che vi appartenevano SHALL tornare al
predefinito.

Lo spazio PREDEFINITO NON SHALL MAI essere un record: l'appartenenza a esso SHALL
essere codificata come ASSENZA, e la creazione o la cancellazione del predefinito
SHALL essere rifiutata. Un'appartenenza assente vuol dire PREDEFINITO, non
«ignoto»: riaprire una superficie NON SHALL teletrasportarla nello spazio attivo
solo perché quello è attivo.

Cancellare lo spazio ATTIVO SHALL riportare la finestra al predefinito.
Cancellare uno spazio che localmente non si conosce SHALL comunque coniare una
lapide, o la cancellazione non si propaga.

La fusione fra dispositivi SHALL essere PER IDENTIFICATIVO, mai in blocco:
creazioni DISGIUNTE da due dispositivi SHALL sopravvivere ENTRAMBE. Fra due
versioni dello stesso vince la più recente — ma la CANCELLAZIONE è ASSORBENTE: una
rinomina con un istante PIÙ ALTO, per corsa o per orologio sfasato, NON SHALL
resuscitare uno spazio cancellato.

Il conteggio che governa il tetto SHALL ignorare le lapidi, o dopo abbastanza
cicli di creazione e cancellazione il comando di creazione sparirebbe per sempre.

Uno spazio ignoto, cancellato o assente SHALL risolversi sul predefinito. Lo
spazio ATTIVO SHALL restare locale al dispositivo: l'idratazione NON SHALL
toccarlo.

#### Scenario: una rinomina che corre con la cancellazione
- **GIVEN** una rinomina con un istante più alto della lapide
- **THEN** lo spazio NON SHALL resuscitare

#### Scenario: molti cicli di creazione e cancellazione
- **GIVEN** più cicli del tetto
- **THEN** il comando di creazione SHALL restare disponibile

### Requirement: LAYOUT-23 — La disposizione del navigatore di un task si riconcilia con le schede vere

La disposizione a gruppi, righe e colonne delle schede del navigatore di un task
SHALL essere RICONCILIATA con le schede realmente aperte: una scheda nuova SHALL
essere accodata al gruppo a fuoco e attivata; una tolta SHALL sparire dal suo
gruppo; chiudere quella attiva SHALL dare il fuoco a una superstite; un gruppo che
si svuota SHALL sparire con la sua colonna.

La riconciliazione SHALL essere IDEMPOTENTE e SHALL restituire lo STESSO oggetto
quando non cambia niente.

Le divisioni SHALL comportarsi come dichiarato: a destra una seconda colonna con
la larghezza dimezzata, in basso una pila, a riga intera una riga che si estende
con le altezze divise. Dividere l'ULTIMA superficie di un gruppo solo SHALL essere
un non-fare.

Una superficie ORFANA SHALL poter prendere il posto attivo solo se è del tipo
giusto: una che non lo è NON SHALL rubarlo.

Il banco SHALL esercitare la regola VERA, non una copia riscritta a mano: quella
prova la riconciliazione e non prova la regola.

Quando il server ha CANCELLATO la riga, la scrittura ancora in coda SHALL essere
ANNULLATA: senza, la riga torna in vita qualche centinaio di millisecondi dopo —
ed è così che questi record diventavano immortali. Il caso di CONTROLLO — senza
l'annullamento la scrittura parte davvero — SHALL esistere, o il banco non
potrebbe fallire.

Un carico malformato SHALL essere rifiutato, e uno valido SHALL fare andata e
ritorno.

#### Scenario: il server ha cancellato la riga
- **GIVEN** una scrittura ancora in coda
- **THEN** SHALL essere annullata

#### Scenario: una superficie orfana di un altro tipo
- **GIVEN** un'orfana che non è del tipo atteso
- **THEN** NON SHALL prendere il posto attivo

### Requirement: A11Y-01 — Un comando fatto di sola icona ha un NOME

Un comando che contiene SOLO un'icona SHALL portare un nome accessibile. Al
momento del rilievo erano diciassette, e quasi tutte erano CHIUSURE: le
impostazioni, l'ispettore, il dettaglio di un task, le scorciatoie, l'avviso
temporaneo, la scheda dell'editor, i due cartelli di esito.

Il setaccio SHALL essere STRETTO: la prima versione segnalava qualunque comando
senza testo letterale e ne trovava quasi novanta, metà dei quali falsi positivi.
La regola SHALL guardare i comandi il cui unico contenuto è un componente-icona.

L'elenco dei sorgenti esaminati SHALL essere verificato non vuoto.

#### Scenario: un comando con la sola icona
- **GIVEN** nessun nome accessibile dichiarato
- **THEN** il banco SHALL fallire

#### Scenario: un comando con del testo accanto all'icona
- **GIVEN** un contenuto che non è solo l'icona
- **THEN** NON SHALL essere segnalato

### Requirement: LAYOUT-24 — Le superfici a schermo intero prendono il piano da una COSTANTE

Una superficie che copre lo SCHERMO INTERO NON SHALL scriversi il proprio piano a
mano: i valori trovati andavano da poche decine a quasi diecimila, scelti uno per
volta. È la forma esatta del difetto per cui una tavolozza finiva migliaia di
livelli SOTTO un menu già aperto, e sembrava che aprisse tutto.

Il piano SHALL venire da una COSTANTE condivisa, e le superfici già riparate SHALL
prenderlo da lì.

Le eccezioni dichiarate SHALL esistere ancora dove sono dichiarate, e il debito
noto SHALL essere STRETTO e non crescere.

Il setaccio SHALL essere visto riconoscere sia la forma arbitraria sia quella
della scala predefinita, e SHALL lasciare stare i piani PICCOLI interni a un
componente.

#### Scenario: una superficie nuova a schermo intero
- **GIVEN** un piano scritto a mano
- **THEN** il banco SHALL fallire

#### Scenario: un piano piccolo dentro una card
- **GIVEN** un valore locale non a schermo intero
- **THEN** NON SHALL essere segnalato

### Requirement: DEEPLINK-01 — Un link che non porta da nessuna parte deve almeno DIRLO

Il clic su un collegamento della propria origine dentro un testo formattato SHALL
avere tre esiti, e NESSUNO dei tre SHALL essere il silenzio.

Un vicolo cieco con niente di aperto SHALL aprire FUORI dall'app, in silenzio: è
un ripiego che si vede.

**Aperto a metà e poi arreso SHALL AVVISARE**, e NON SHALL aprire anche fuori. Era
il terzo esito, ed era muto: la rotta interna apriva la finestra di progetto, il
secondo salto si arrendeva, e non succedeva più niente — nessuna pane, nessun
avviso, nessun ripiego.

Una rotta riuscita NON SHALL produrre né avvisi né aperture esterne.

Un collegamento a un task appartiene al proprio cassetto: NON SHALL produrre né
avvisi né ripieghi da qui.

Ciò che non è della propria origine — o una finestra staccata — SHALL andare al
browser esterno.

#### Scenario: la rotta si arrende dopo aver aperto qualcosa
- **GIVEN** un primo salto riuscito e un secondo che fallisce
- **THEN** SHALL comparire un avviso, e NON SHALL aprirsi niente fuori

#### Scenario: un collegamento estraneo
- **GIVEN** un collegamento a un'altra origine
- **THEN** SHALL aprirsi nel browser esterno

### Requirement: MODAL-01 — Con un modale aperto, Escape NON arriva al turno

La regola che decide se Escape può interrompere il turno SHALL leggere il DOM, non
un elenco scritto a mano: con un modale che quell'elenco non nominava — le
impostazioni, l'elenco degli agenti, l'editor di profilo, la lente delle anteprime
— Escape cadeva nel ramo «niente da chiudere» e ammazzava il turno in streaming
dietro al modale.

Nessun modale nel DOM SHALL lasciare Escape libero di interrompere il turno. UNO
solo VISIBILE SHALL bastare a fermarlo, anche in mezzo a molti nascosti.

Un modale montato ma NON disegnato NON SHALL contare.

**Il velo di sfondo NON SHALL essere la superficie**: conta la card, non il velo.

I popover e i menu NON SHALL essere modali: hanno il proprio Escape.

Ogni marcatore di modale SHALL essere anche un marcatore di copertura nativa: è il
legame che tiene insieme questa regola e quella delle viste native.

#### Scenario: un modale nascosto
- **GIVEN** un modale montato ma non disegnato
- **THEN** Escape SHALL restare libero di interrompere il turno

#### Scenario: un modale visibile
- **GIVEN** almeno un modale disegnato
- **THEN** Escape NON SHALL raggiungere l'interruzione del turno

### Requirement: MOTION-01 — Le due copie della tabella del movimento restano UGUALI

Durate e curve del movimento vivono in DUE posti — nel modulo, perché le
animazioni scritte in codice lo importano, e come proprietà personalizzata nel
foglio di stile, perché un fotogramma chiave non può importare un modulo. Due
copie sono un debito: si cambia un numero di qua, si dimentica di là, e da quel
momento la stessa cosa si muove a due velocità a seconda di chi la anima.

OGNI durata del modulo SHALL esistere nel foglio di stile con lo STESSO numero, e
ogni curva SHALL esistere con la STESSA definizione.

Le durate SHALL stare in SCALA: un riscontro, una comparsa, uno spostamento, un
viaggio, in quest'ordine crescente.

L'animazione di un elemento SHALL essere un non-fare — senza sollevare — dove
l'interfaccia di animazione non esiste, e chi ha chiesto MENO movimento NON SHALL
vederne.

#### Scenario: una durata cambiata in un solo posto
- **GIVEN** un numero modificato nel modulo ma non nel foglio di stile
- **THEN** la verifica SHALL fallire

#### Scenario: chi ha chiesto meno movimento
- **GIVEN** la preferenza di movimento ridotto
- **THEN** NON SHALL essere animato niente

### Requirement: MOTION-02 — La preferenza di movimento si chiede UNA volta, e si legge SEMPRE aggiornata

Il punto NON è il valore restituito: è QUANTE VOLTE si costruisce un osservatore
di media query. Il difetto misurato era più di settecento oggetti vivi in poco più
di un'ora a schermo FERMO, e nasceva da una costruzione dentro un effetto senza
dipendenze — cioè a ogni ridisegno. Una verifica sul solo valore sarebbe restata
verde con il difetto dentro.

SHALL essere costruito UN SOLO osservatore anche su migliaia di chiamate.

La lettura SHALL restituire la preferenza CORRENTE, non quella dell'istante in cui
l'osservatore è stato memorizzato: una cache del valore trasformerebbe un
risparmio in un bug.

La query interrogata SHALL essere quella giusta.

Senza l'interfaccia delle media query SHALL rispondere «nessuna preferenza» e NON
SHALL RITENTARE a ogni chiamata. Fuori dal browser SHALL rispondere lo stesso:
chi non ha un sistema operativo non ha una preferenza.

#### Scenario: mille chiamate
- **GIVEN** mille letture consecutive
- **THEN** SHALL essere costruito un solo osservatore

#### Scenario: la preferenza cambia dopo la memorizzazione
- **GIVEN** un cambio di preferenza a osservatore già costruito
- **THEN** la lettura SHALL riportare il valore nuovo

### Requirement: MOTION-03 — Una comparsa messa in pausa non SHALL lasciare niente di invisibile

Con la finestra non a fuoco ogni animazione è messa in pausa (`.anims-paused` su
`<html>`), e per le animazioni che CICLANO è esattamente ciò che si vuole: nessuno
sta guardando e il compositore smette di lavorare.

Per una comparsa ONE-SHOT è invece una trappola, e non teorica. Una comparsa parte
dal primo fotogramma a `opacity: 0` e ci arriva per `animation-fill-mode`; metterla
in pausa a tempo zero significa inchiodarla lì, perché non esiste più un orologio
che la muova. L'elemento resta montato, misurato, pieno di contenuto — e
INVISIBILE finché la finestra non torna a fuoco. Chi non è mai a fuoco non lo vede
mai: la PWA sul telefono in secondo piano, una seconda finestra, un agente che
guida una pane browser.

Ogni classe di comparsa ONE-SHOT il cui primo fotogramma sta a `opacity: 0` SHALL
essere SPENTA sotto `.anims-paused` — `animation: none`, non «in pausa» — così
l'elemento salta al suo stato naturale invece di restare al fotogramma zero.

La regola SHALL essere verificata leggendo il foglio di stile, non ricordandosela:
una classe nuova che nasce senza essere spenta SHALL far fallire la verifica. Le
animazioni che CICLANO NON SHALL essere toccate: una pausa lì non lascia niente di
invisibile, perché al ritorno del fuoco riprendono da sole.

#### Scenario: una comparsa nasce mentre la finestra non è a fuoco
- **GIVEN** `.anims-paused` attivo e un elemento con una comparsa one-shot da `opacity: 0`
- **THEN** l'elemento SHALL essere visibile

#### Scenario: una classe di comparsa nuova che nessuno ha spento
- **GIVEN** una classe one-shot col primo fotogramma a `opacity: 0`, assente dall'elenco
- **THEN** la verifica SHALL fallire

#### Scenario: un'animazione che cicla
- **GIVEN** una classe con `infinite` e primo fotogramma a `opacity: 0`
- **THEN** NON SHALL essere richiesta nell'elenco

### Requirement: MOTION-04 — A floating surface settles in and fades out, without costing a frame

Every menu, dropdown, popover and context menu, the notification panel, the
settings dialog and the command palette SHALL enter and leave through ONE shared
mechanism: an entrance class on the shared surface styles and one exit
primitive, never a per-component animation.

The entrance SHALL animate only compositor properties (opacity, scale) on the
motion-token curve `--ease-standard`, and SHALL last at most 120ms for a menu
or popover and at most `--motion-fast` for a dialog's veil. A dialog's veil
SHALL fade in with its panel instead of landing at full opacity on the first
frame.

A menu or popover's entrance SHALL NOT change its box: on the frame it is
inserted, the surface SHALL measure at its final width and height. The menus
place themselves by measuring the panel on that frame, and a scaled-down box
places them wrong (over the anchor, or clamped short of the viewport edge).

Under reduced motion a style change on an element that declares no transition
SHALL land on the same frame: the rule that stops motion SHALL NOT give every
element a transition of its own.

The first ⌘K SHALL keep what the user typed when the palette's chunk arrives
while it is open: the palette SHALL NOT remount on the switch from the lazy
path to the loaded one.

On close the surface SHALL leave the DOM in the same commit as before: focus,
hit-testing and accessibility SHALL see it gone at once. What fades SHALL be an
inert, aria-hidden copy without ids or test ids that never takes a click, on
`--ease-exit`, within the same budgets, and SHALL remove itself. Under reduced
motion, or with the window in the background, there SHALL be no copy.

`--ease-standard` and every other motion token SHALL be declared exactly once
in the stylesheet: a later declaration wins the cascade by source order.

#### Scenario: a menu opens and closes
- **GIVEN** the add menu, a sidebar context menu or the notification panel
- **WHEN** it opens
- **THEN** it SHALL be inserted with an entrance of at most 120ms on `--ease-standard`, at its final size on its first frame
- **AND WHEN** Escape closes it, it SHALL leave the DOM and an inert copy SHALL fade out and remove itself

#### Scenario: a dialog opens and closes
- **GIVEN** settings or the command palette
- **THEN** the veil SHALL fade in over at most `--motion-fast`, and on close veil and panel SHALL fade out together

#### Scenario: every other floating surface uses the same entrance and exit
- **GIVEN** the sidebar user menu and its levels, the app tooltip, the composer's mention menu, the context inspector, the file tree's context menu, the git branch and history popovers, the floating browser window's add menu, an empty browser pane's address sheet, the keyboard shortcuts, new topic, chat settings, changelog, confirmation, file search and project share dialogs, and the image lightbox
- **WHEN** one opens and then closes
- **THEN** it SHALL enter through the shared surface styles and leave through the shared exit copy, within the same budgets

#### Scenario: a phone sheet rises and goes back down
- **GIVEN** a bottom sheet under 768px (a `Menu` sheet, the Topics menu, the context inspector)
- **WHEN** it opens
- **THEN** it SHALL slide up over at most `--motion-base` on `--ease-standard`, and its scrim SHALL fade in over at most `--motion-fast`
- **AND WHEN** it closes, an inert copy of the sheet SHALL slide back down and a copy of its scrim SHALL fade out, within `--motion-fast`

#### Scenario: a fold opens with a fade
- **GIVEN** a native `<details>` fold or the changelog's internal section
- **WHEN** it opens
- **THEN** what it reveals SHALL fade in over at most `--motion-fast`, animating opacity only

#### Scenario: a toast closed by hand
- **WHEN** the close button of a toast is pressed
- **THEN** the toast SHALL fade out over `--motion-fast` like a timed dismissal, and then leave the DOM

#### Scenario: a new floating surface is built from the shared pieces
- **GIVEN** a component that portals a surface or renders a menu, tooltip or dialog
- **THEN** it SHALL take its card from the shared surface styles or a shared primitive, and a direct user of an entering style SHALL call the shared exit (`floatingSurfaces.test.ts`)

#### Scenario: the curve at runtime
- **THEN** `--ease-standard` read from the document SHALL be the token of `lib/motion.ts`

#### Scenario: the first ⌘K of a session
- **GIVEN** the palette's chunk already loaded by the idle warm-up
- **WHEN** ⌘K is pressed for the first time
- **THEN** the palette SHALL NOT wait for a Suspense reveal: no fallback commit, no 300ms throttle

#### Scenario: the first ⌘K before the warm-up
- **GIVEN** ⌘K pressed before the palette's chunk has loaded
- **WHEN** the chunk arrives, the user types, and the app re-renders
- **THEN** the palette SHALL be the same element with the same query

#### Scenario: reduced motion does not delay a style change
- **GIVEN** the preference for reduced motion
- **WHEN** an element with no declared transition changes width
- **THEN** the new width SHALL be read back at once, and no transition SHALL run

### Requirement: EXTERNAL-01 — Aprire fuori una volta sola

L'apertura di un indirizzo fuori dall'app SHALL avvenire UNA volta per gesto. Una
ripetizione RAVVICINATA dello STESSO indirizzo SHALL essere ingoiata: è la guardia
contro il doppio clic, che altrimenti apre due finestre.

Indirizzi DIVERSI NON SHALL essere mai deduplicati fra loro, e lo stesso indirizzo
SHALL essere di nuovo apribile una volta trascorsa la finestra.

Un indirizzo vuoto SHALL essere ignorato.

L'apertura SHALL passare per la porta unica che conosce sia il guscio nativo sia
il browser.

#### Scenario: un doppio clic
- **GIVEN** due aperture ravvicinate dello stesso indirizzo
- **THEN** SHALL aprirsi una sola volta

#### Scenario: due indirizzi diversi
- **GIVEN** due aperture ravvicinate di indirizzi diversi
- **THEN** SHALL aprirsi entrambe

### Requirement: LAYOUT-25 — La tinta di una cella la decide il TIPO della pane, non il posto nell'albero

Il fondo di una cella SHALL dipendere dal TIPO della pane che ospita, e NON dalla
sua posizione nell'albero del riquadro.

La pane del browser SHALL stare nel livello smerigliato insieme a chat e bacheca:
l'unica parte che si vede è la striscia di comandi in cima — nessuna delle due
barre ha un fondo proprio — e il contenuto web dipinge il proprio opaco per conto
suo.

Le pane che si dipingono il chrome da sole SHALL restare trasparenti.

Il fondo OPACO SHALL restare dove c'è testo denso da tenere nitido.

NESSUNA regola di foglio di stile SHALL decidere più questa tinta: la decisione sta
in un posto solo.

#### Scenario: una pane browser
- **GIVEN** una cella che ospita una pane browser
- **THEN** SHALL stare nel livello smerigliato

#### Scenario: testo denso
- **GIVEN** una cella che ospita testo denso
- **THEN** il fondo SHALL restare opaco

### Requirement: LAYOUT-26 — Il riquadro dell'accordion esiste solo dove qualcosa si apre: nessuna riga riserva un riquadro vuoto

Dal 27/12 la freccia sta a sinistra su ogni riga che si apre, progetti compresi
(LAYOUT-48). Una riga che non ha niente
da aprire (chat senza figli, terminale, browser, righe di utilità) NON SHALL
riservare in cima all'albero il riquadro vuoto dell'accordion (card 7a60e80e). Sotto
un genitore il suo nome SHALL stare sulla colonna dei nomi dei fratelli.

Una riga che SI apre (una chat o un terminale con sotto-agenti) SHALL aprirsi
con il riquadro dell'accordion, e quel riquadro SHALL essere lo STESSO del
chevron, non una seconda misura.

Sotto (profondità 1 e oltre) il rientro di profondità resta leggibile dal
margine della riga (LAYOUT-30), non da un riquadro.

La riga della bacheca e la tessera fissata, in forma di RIGA come di GRIGLIA,
NON SHALL riservarlo.

Le righe chiuse che non appartengono a nessun progetto (browser, pagine di
utilità, chat e terminali aperti fuori da un progetto) NON SHALL avere un
progetto come genitore e SHALL chiudere la lista in un blocco loro, dopo le
righe di progetto, ciascun lato nell'ordine che aveva.

La verifica NON SHALL essere a occhio: le `left` delle etichette della colonna
SHALL avere UN solo valore per ciascun livello di profondità fra le righe che
non si aprono.

#### Scenario: una riga di progetto e una chat senza figli, in cima all'albero
- **GIVEN** una riga di progetto e una chat senza figli allo stesso livello, in cima
- **THEN** nessuna delle due SHALL aprirsi con un riquadro vuoto dell'accordion

#### Scenario: una riga chiusa senza progetto sotto un progetto chiuso
- **GIVEN** un progetto chiuso e, chiusi dopo, un browser e una chat che non stanno in nessun progetto
- **THEN** browser e chat NON SHALL essere figli del progetto
- **AND** SHALL stare in un blocco loro, dopo la riga del progetto

#### Scenario: una riga annidata
- **GIVEN** una chat, un terminale o un browser sotto un progetto
- **THEN** NON SHALL riservare il riquadro dell'accordion: si apre col glifo o col nome

#### Scenario: la tessera fissata, in riga o in griglia
- **GIVEN** una tessera che non si apre
- **THEN** NON SHALL riservare il riquadro dell'accordion

#### Scenario: la riga della bacheca
- **GIVEN** la riga «Board» sopra il blocco dei fissati
- **THEN** NON SHALL riservare il riquadro dell'accordion

### Requirement: LAYOUT-27 — La colonna dei NOMI è UNA: lo slot del glifo di testa lo riservano anche le righe senza glifo

Misurato sulla card 018fd91f, sidebar alla larghezza di default: il nome di una
chat partiva a 34px dal bordo, quello di un progetto a 56 (la favicon stava in una
scatola sua da 14px, l'ultimo glifo fuori dallo slot condiviso), quello della
bacheca, delle utilità, dei terminali e dei browser a 60. Tre incolonnamenti nella
stessa lista, e nessuna riga sbagliata da sola.

**RIBALTATO IL 29/08/2026.** «Vedo ancora spazio prima delle label nelle tab
della sidebar» (l'utente): la colonna unica si comprava con una scatola VUOTA
davanti a ogni nome di chat, e quella scatola E' lo spazio di cui si parla. Il
baratto era fra un incolonnamento che si legge scorrendo l'occhio in verticale e
dell'aria morta che si guarda tutto il giorno: adesso vince l'aria.

Una riga che NON disegna un glifo di testa NON SHALL riservarne la scatola: il
suo nome comincia al padding della riga. Una chat NON SHALL guadagnare un
marchio proprio per riempirla — i marchi (Claude / Codex) restano delle sessioni
agente vere.

Ogni glifo di testa SHALL stare nello STESSO slot, favicon di progetto compresa:
una scatola scritta a mano accanto allo slot condiviso rifà lo stesso difetto più
piccolo. Il DISEGNO può restare più stretto dello slot: allinea la scatola, non
l'inchiostro.

La verifica NON SHALL essere a occhio, e NON SHALL limitarsi alle righe con
`role="treeitem"`: la riga di progetto non lo è, e la coppia che il difetto
riguarda resterebbe fuori dalla misura.

#### Scenario: una chat e un progetto allo stesso livello
- **GIVEN** una chat di primo livello e un progetto di primo livello
- **THEN** il nome della chat SHALL cominciare a SINISTRA di quello del progetto

#### Scenario: una riga di chat
- **GIVEN** una chat, che non porta nessun glifo di testa
- **THEN** NON SHALL riservare il riquadro del glifo

#### Scenario: due righe che un glifo ce l'hanno
- **GIVEN** un progetto e un terminale di primo livello
- **THEN** i due nomi SHALL cominciare dallo STESSO pixel

### Requirement: ROWGLYPH-01 — A project without a favicon draws no glyph box, and a bare name starts right after the accordion

A sidebar row whose leading glyph would be EMPTY SHALL NOT draw the glyph box:
a project whose folder carries no favicon is such a row, exactly like a chat.
Its name SHALL begin right after the accordion box, and the ink of that name
SHALL be within `SIDEBAR_LABEL_GUTTER_BARE_MAX` of the sidebar edge at depth
zero, at the SAME x as a chat that draws no glyph. A row that DOES draw a
glyph (a project with a favicon, the board, a terminal, a browser) SHALL start
one glyph box plus its gap later, within `SIDEBAR_LABEL_GUTTER_MAX`
(LAYOUT-30).

There are therefore TWO name columns, with and without a glyph, and the glyph
box is the ONLY thing allowed to move a name to the right. A placeholder that
holds the space of an icon nobody has SHALL NOT be drawn: it was the "lot of
useless space" between the accordion and the name reported on 2026-09-03
(card 058ea722), and it is the case ROWALIGN-01 used to require.

The check SHALL be a measurement: the first ink of the name, read with a
`Range` rect on the text node, against the sidebar's left edge.

#### Scenario: a project without a favicon, next to a chat
- **GIVEN** a project whose folder has no favicon and a chat at the same level
- **THEN** neither row draws a glyph box
- **AND** the two names start at the same x, within the bare budget

#### Scenario: a row with a glyph
- **GIVEN** the board row, which draws its glyph
- **THEN** its name starts to the right of the bare rows, within `SIDEBAR_LABEL_GUTTER_MAX`

### Requirement: POPOVER-01 — Uno alla volta, ma un FIGLIO non caccia il genitore

L'apertura di un popover ESCLUSIVO SHALL chiudere i FRATELLI e NON SHALL chiudere
il GENITORE: se il trigger del nuovo vive DENTRO il pannello del vecchio, il
vecchio è il suo contenitore e chiuderlo chiuderebbe anche il nuovo.

Senza un trigger noto SHALL chiudere TUTTO: chi non ha un ancoraggio non può essere
figlio di nessuno. Un riferimento non montato NON SHALL contare come contenitore.

Un popover NON esclusivo NON SHALL cacciare nessuno e SHALL restare accanto agli
altri.

La registrazione SHALL contare, e la funzione restituita SHALL deregistrare. Un
secondo popover esclusivo SHALL prendere il posto del primo, lasciandone UNO. Lo
sfrattato SHALL uscire dal registro PRIMA di essere chiuso, e deregistrare uno già
sfrattato NON SHALL scalare il conto di chi lo ha sostituito.

Le sotto-superfici SHALL essere esposte separatamente. La chiusura di tutti SHALL
svuotare il registro e chiudere tutto, sotto-superfici comprese.

#### Scenario: un popover aperto da dentro un altro
- **GIVEN** un trigger che vive nel pannello del popover già aperto
- **THEN** il genitore NON SHALL essere chiuso

#### Scenario: deregistrare uno già sfrattato
- **GIVEN** un popover sostituito e poi deregistrato
- **THEN** il conto di chi lo ha sostituito NON SHALL essere scalato

### Requirement: POPOVER-02 — Un popover resta sul suo bottone anche con la tastiera dell'iPad su

Menu, picker, fogli delle tab, tooltip, menu contestuali, l'iframe di una pagina
web e le anteprime di trascinamento SHALL stare dove stanno senza tastiera,
rispetto al bottone, allo slot o al dito che li posiziona, anche quando la
tastiera dell'iPad è aperta. Con la tastiera su, Safari accorcia il viewport e
scorre tutta la pagina per mostrare il campo, box `fixed` compresi (422 px in
orizzontale e 337 in verticale su un 11" con il composer in fondo, misurati il
14/10). Il rettangolo client segue quello scroll, quindi un box `fixed` messo lì
lo conta due volte e finisce fuori posto, spesso fuori dallo schermo.

La posizione SHALL quindi essere calcolata in coordinate client, come prima, e
SHALL essere spostata nel riferimento dei box `fixed` (`lib/fixedFrame`) solo
quando diventa `top`/`left`/`bottom` o una traslazione. Dove quel riferimento
coincide con la finestra (desktop, Mac, iPad senza tastiera) NON SHALL cambiare
nulla.

Fuori da questo requisito: i fogli dal basso del layout mobile, anche quello di
un iPad in verticale, che non si posizionano da un rettangolo.

#### Scenario: un comando digitato apre il suo pannello con la tastiera su
- **GIVEN** un iPad in orizzontale con la tastiera della chat aperta
- **WHEN** si apre il menu «+» del composer, il pannello dell'autonomia o
  l'ispettore del contesto
- **THEN** il pannello SHALL restare attaccato al suo bottone e SHALL stare tutto
  sopra la tastiera: se è più alto dello spazio che resta, si accorcia e scorre

#### Scenario: il bottone di una riga sparisce mentre il mouse va al menu
- **GIVEN** un menu aperto da un bottone che c'è solo sotto il puntatore
- **WHEN** il puntatore lascia la riga per raggiungere una voce
- **THEN** il menu SHALL restare dov'è e la voce SHALL essere cliccabile; un
  pannello guidato dalla sua pagina (la scheda di una card, i suggerimenti di un
  campo) SHALL invece sparire quando quella pagina non è più a schermo

#### Scenario: la finestra del browser del topic con la tastiera su
- **GIVEN** la stessa tastiera aperta
- **WHEN** è aperto il foglio di una tab della finestra, o si apre il suo menu «+»
- **THEN** il foglio SHALL restare appeso alla tab e il menu accanto al «+»

#### Scenario: la pagina di un pannello browser nell'iframe
- **GIVEN** la stessa tastiera aperta e una pagina che il Mac non ospita
- **THEN** l'iframe SHALL continuare a coprire esattamente lo slot del suo pannello

### Requirement: SCROLLDELTA-01 — Si scorre di quel tanto che basta, e non si scorre se è già dentro

Il calcolo dello scorrimento verso un bersaglio SHALL restituire ZERO quando il
bersaglio è già dentro la finestra, e SHALL contare come dentro anche il bersaglio
a FILO dei due bordi, senza margine.

Oltre il bordo finale SHALL portare AVANTI quel tanto che basta; prima del bordo
iniziale SHALL portare INDIETRO, cioè un valore negativo.

Il margine SHALL STACCARE dal bordo invece di appoggiarci sopra il bersaglio.

Un bersaglio più grande della finestra SHALL essere allineato al suo inizio,
invece di restare irraggiungibile.

I numeri SHALL essere quelli del riquadro visibile, che NON SHALL essere assunto
partire da zero.

#### Scenario: il bersaglio è già visibile
- **GIVEN** un bersaglio interamente dentro la finestra
- **THEN** lo scorrimento SHALL essere zero

#### Scenario: un bersaglio più alto della finestra
- **GIVEN** un bersaglio che non ci sta
- **THEN** SHALL essere allineato al suo inizio

### Requirement: CHROME-METRIC-01 — Le misure della striscia di comandi le dice UNA fonte

Le misure della riga di chrome SHALL uscire tutte dalle stesse costanti, e la
costante che dichiara i pixel SHALL dire DAVVERO i pixel della classe
corrispondente: due fonti per la stessa misura si separano al primo ritocco.

Il comando in coda SHALL lasciare alla riga la stessa aria della tab accanto, e
il comando in testa SHALL avere lo STESSO incasso di quello in coda. Gli incassi
orizzontali SHALL cadere su pixel INTERI.

La riserva della striscia SHALL essere bordo più box più la stessa aria del bordo,
e la riserva a SINISTRA SHALL essere quella specchiata.

La riga subordinata SHALL essere box più UN solo incasso, e i due numeri SHALL
uscire dalla stessa fonte. Il comando SHALL starci dentro la riga.

Il margine di una card SHALL essere METÀ del passo di colonna, e SHALL stare
scritto nella classe; il passo ORIZZONTALE SHALL essere lo stesso, dalla stessa
costante; e mezzo passo SHALL essere un numero INTERO di pixel.

Il box del comando in coda SHALL avere la stessa misura su entrambi i rami.

Le due famiglie di altezza SHALL restare DUE, e NON SHALL sovrapporsi. La tab SHALL
restare della misura del dito, e il soffitto SHALL uscire dal conto. Lo stile
dell'etichetta SHALL essere il tipo più il colore, e NON una seconda scala.

#### Scenario: mezzo passo di colonna
- **GIVEN** il passo di colonna dichiarato
- **THEN** la metà SHALL essere un numero intero di pixel

#### Scenario: due famiglie di altezza
- **GIVEN** l'altezza di riga e quella di card
- **THEN** SHALL restare distinte

### Requirement: TABOPEN-01 — Un permalink NON conia una pane: apre ciò che ESISTE

Il collegamento a una superficie SHALL nascere sull'origine del SERVER quando è
dichiarata, e su quella della pagina altrimenti. Un percorso di progetto NON SHALL
mai finire NUDO nella URL. Un bersaglio incoerente NON SHALL produrre un
collegamento: è il cancello della voce di menu.

Il bersaglio SHALL essere riconosciuto solo sulla PROPRIA origine, in forma
assoluta o relativa, e SHALL leggere anche gli alias storici — è un SOVRAINSIEME
del bersaglio dei soli task. Un'origine estranea, o spazzatura, SHALL valere
NIENTE, e chi chiama apre nel browser esterno.

**«Propria origine» SHALL comprendere ENTRAMBE le porte in loopback su cui
questa app si serve**: il proxy del guscio e il server dietro di lui. Il guscio
può coniare un solo indirizzo — la sua webview non conosce altra porta — mentre
il client web e le descrizioni dei tool dell'agente ne coniano un altro, e un
permalink che attraversa fra le due SHALL aprire la tab invece di uscire nel
browser, dove diventerebbe una SECONDA COPIA dell'app sullo stesso WebSocket e
sullo stesso pane-store. Il percorso di BOOT era già cieco all'origine: qui
smette di essere il click l'unico in disaccordo. Il confine SHALL restare
stretto: un'ALTRA origine locale — qualunque altra porta, anche in loopback —
NON SHALL diventare nostra per il solo fatto di essere locale.

Ogni tipo SHALL avere il proprio ramo, tutti su eventi che l'app già gestisce: la
chat porta il TOPIC e mai l'identificativo della pane; il terminale passa dalla
porta che guarda ENTRAMBE le superfici; il progetto apre o mette a fuoco la propria
finestra; il task delega al cassetto, che è già l'unico proprietario di quella
rotta. Una chiave vuota o un tipo ignoto SHALL AVVISARE e NON SHALL materializzare
niente.

**Un soggetto NON CONFERMATO NON SHALL MAI diventare una pane.** Un topic, un
progetto, una sessione di terminale che il server non conosce NON SHALL emettere
niente e NON SHALL rubare il fuoco; un file SHALL essere verificato sul PROGETTO
che lo ospita. Un SÌ SHALL essere ricordato, un NO NO: la domanda non si ripete a
ogni riasserzione.

**La guardia SHALL rifiutare il NOTO-CATTIVO, non ciò che non ha potuto
verificare.** Server irraggiungibile, risposta non riuscita, corpo illeggibile:
SHALL instradare LO STESSO e DIRLO. Un «non ho potuto chiedere» NON SHALL
sedimentarsi in cache come un sì, e il ritentativo NON SHALL applicarsi a un «non
esiste» — è una risposta, ripeterla non la cambia.

Un file o un confronto SHALL fare DUE salti, e il secondo SHALL aspettare la
finestra; una finestra che non si monta mai SHALL esaurire il ritentativo e
AVVISARE — e quell'avviso NON SHALL valere «non ho aperto niente», perché il primo
salto è già scattato. Senza il progetto ospite un file NON è indirizzabile.

L'intento di FUOCO NON SHALL essere armato per un bersaglio privo di
identificativo di pane deterministico. Una pane browser esiste già e va TROVATA,
non coniata: il fuoco lo dà lo store; se nessuna superficie la possiede ma
appartiene a un TASK SHALL essere aperto il task; senza superficie e senza indizio
SHALL essere AVVISATO; e un riquadro persistito che la contiene senza saperla
nominare NON SHALL produrre un falso allarme.

Il consumo della rotta dalla URL SHALL aprire il bersaglio e poi RIPULIRE la
rotta per SOSTITUZIONE, mai per aggiunta; una rotta illeggibile SHALL essere
consumata comunque, per non ripresentarsi; NON SHALL toccare gli alias; senza
permalink SHALL essere un non-fare; e SHALL restituire l'annullatore SOLO se ha
armato qualcosa. In una finestra STACCATA NON SHALL toccare la URL, NON SHALL
instradare e NON SHALL persistere niente: il collegamento va al browser esterno.

L'apertura dopo l'idratazione NON SHALL instradare NIENTE finché lo stato non è
arrivato; con l'idratazione già avvenuta SHALL aprire subito senza aspettare il
ripiego; un'idratazione che non arriva MAI SHALL comunque far scattare il ripiego
a tempo; e SHALL aprirsi UNA volta sola. Annullato NON SHALL aprire nemmeno quando
l'idratazione arriva.

#### Scenario: un topic che il server non conosce
- **GIVEN** un permalink verso un soggetto inesistente
- **THEN** NON SHALL essere emesso niente e NON SHALL nascere nessuna pane

#### Scenario: il server non risponde
- **GIVEN** la verifica del soggetto impossibile
- **THEN** SHALL essere instradato lo stesso, dichiarando che non si è potuto chiedere

### Requirement: MORPH-01 — Si animano solo le lettere NUOVE, dentro un BUDGET

Quando una frase viene riscritta SHALL essere animato SOLO il pezzo cambiato: il
prefisso e il suffisso in comune sono la parte che dice «è sempre lo stesso», e NON
SHALL muoversi.

Un testo identico NON SHALL avere niente da animare. Una coda aggiunta SHALL
animare solo la coda. Una parola cambiata in mezzo SHALL lasciare fermi i due capi.
Una riscrittura che ha solo TOLTO NON SHALL avere lettere da far entrare. Un testo
che compare per la PRIMA volta NON SHALL essere trattato come una riscrittura.

La durata SHALL essere un BUDGET: una parola e una riga intera SHALL costare lo
STESSO tempo, perché oltre una soglia il passo si stringe da sé. Senza questo, la
stessa animazione sarebbe elegante su una parola e interminabile su una frase.

La scomposizione in parole SHALL tenere le parole INTERE e trattare gli spazi come
pezzi a sé. Senza niente da spezzare SHALL uscire vuota.

#### Scenario: una parola cambiata in mezzo
- **GIVEN** due frasi che differiscono solo al centro
- **THEN** i due capi NON SHALL muoversi

#### Scenario: una riga intera
- **GIVEN** una riscrittura molto lunga
- **THEN** SHALL restare dentro lo stesso budget di tempo

### Requirement: TABREF-01 — Un permalink resta LEGGIBILE, e ciò che non lo è non diventa un link a metà

Un segmento SICURO SHALL restare in chiaro — il collegamento si legge a occhio —
e qualunque altra cosa SHALL essere codificata in una forma che NON contiene mai
un punto né una barra: sono i due caratteri che fanno leggere un percorso come
un'altra cosa.

Una codifica CORROTTA SHALL valere NIENTE, mai un'eccezione.

La costruzione e la lettura SHALL fare il giro completo per ogni tipo. Il tipo
pannello SHALL ammettere SOLO i tipi che si sanno davvero aprire. Il browser
SHALL portare il proprio contesto, con o senza gli indizi di proprietà. Un file e
un confronto SHALL portare SEMPRE il progetto ospite. Una chiave VUOTA NON SHALL
produrre un collegamento.

Gli alias storici SHALL restare LEGGIBILI, e tutto ciò che non è un permalink
SHALL valere NIENTE.

La lettura SHALL accettare sia un indirizzo assoluto sia un percorso nudo, la
query SHALL sopravvivere al giro attraverso un indirizzo intero, e la spazzatura
SHALL valere NIENTE.

Il collegamento SHALL essere costruito sull'origine dichiarata; NESSUN punto SHALL
comparire nel percorso nemmeno per un progetto che ha un'estensione nel nome; e un
bersaglio non costruibile SHALL valere NIENTE — non un indirizzo a metà.

La descrizione di un bersaglio SHALL dire il TIPO e la CHIAVE.

#### Scenario: un progetto con un punto nel nome
- **GIVEN** un percorso che contiene un'estensione
- **THEN** il collegamento NON SHALL contenere punti nel percorso

#### Scenario: una codifica corrotta
- **GIVEN** un segmento illeggibile
- **THEN** SHALL valere niente, senza sollevare

### Requirement: TABRES-01 — Risolvere un permalink DICE lo stato, non lo cambia, e non esplode mai

Un riferimento che la grammatica non riconosce SHALL valere NIENTE, non un
errore. SHALL essere accettato sia un percorso nudo sia un indirizzo assoluto, e
gli alias storici SHALL risolvere.

Per una CHAT: una pane viva al livello dell'app SHALL essere APERTA, col titolo
dell'ARGOMENTO; aperta dentro una finestra di progetto SHALL risolvere anche
quando non è una pane; una nella pila delle chiuse SHALL essere CHIUSA anche se
il record porta titolo e indirizzo; una lapide STANTÌA NON SHALL chiudere una
pane VIVA; solo lapidi SHALL valere chiusa; un argomento che esiste ma che
nessuna superficie mostra SHALL essere chiuso; uno ARCHIVIATO SHALL essere
archiviato anche con la tab aperta; e uno INESISTENTE SHALL essere sconosciuto —
col titolo NON inventato.

La cartella di lavoro SHALL seguire la copia di lavoro PRONTA, non il percorso
del progetto, e una funzione iniettata SHALL avere la precedenza sul ripiego.

Per un TERMINALE: una pane viva con elenco VUOTO SHALL restare aperta con un
titolo neutro; con l'elenco, titolo e cartella SHALL venire da lì; senza né pane
né elenco SHALL essere SCONOSCIUTO — «sconosciuto» e «non esiste» sono due
risposte diverse.

Per un BROWSER: dentro una finestra di progetto il titolo SHALL venire dal
contesto VIVO; la tab di un TASK SHALL avere la propria superficie; la presenza
nel riquadro di un task SHALL bastare anche senza inventario; una pane NATIVA
registrata senza istantanea SHALL essere viva lo stesso; nessuna traccia SHALL
essere sconosciuto, e il passo successivo SHALL essere dichiarato.

Per FILE e CONFRONTO: la pane SHALL essere trovata per PERCORSO e non per
identificativo; confronto e file SHALL essere DUE tab distinte sullo stesso
percorso; senza tab aperta SHALL essere CHIUSO e mai sconosciuto — il percorso è
il soggetto; e un percorso di progetto con un PUNTO SHALL sopravvivere al giro
completo.

Per un PROGETTO: finestra aperta SHALL dare titolo dal registro e il passo
successivo; progetto noto con finestra chiusa SHALL essere chiuso; percorso ignoto
SHALL essere sconosciuto.

Per un TASK: la forma storica SHALL continuare a risolvere; la cartella di un task
dispacciato SHALL essere la COPIA DI LAVORO del suo argomento; archiviato SHALL
essere archiviato, inesistente sconosciuto.

**L'esistenza SHALL essere ASIMMETRICA.** Una CARTELLA che sta sul disco SHALL
essere un soggetto valido — chiusa, NON sconosciuta — anche se nessuna tabella la
conosce; una cartella che NON esiste SHALL essere sconosciuta, ed è il caso che
chi chiama deve rifiutare; un FILE non è un progetto, solo una directory conta; un
progetto REGISTRATO SHALL restare noto anche se la cartella non è montata; e una
CHAT inventata SHALL continuare a essere rifiutata.

**Il perimetro della domanda al filesystem SHALL essere stretto**: SHALL passare
solo un percorso assoluto e GIÀ NORMALIZZATO, e una traversata NON SHALL MAI
diventare una domanda al disco.

La chiave di progetto NON SHALL essere presa per buona: una riga il cui compendio
non inverte su nessun percorso noto SHALL uscire dichiarata tale, e in una
collisione REALE il percorso che il collegamento porta con sé SHALL disambiguare.

**La risoluzione NON SHALL MAI SCRIVERE**: nessuna riga di stato SHALL cambiare —
né valore né contatore di revisione — dopo un numero qualunque di risoluzioni.

E SHALL DEGRADARE, non esplodere: un database privo di ogni tabella SHALL
rispondere lo stesso.

#### Scenario: una cartella sul disco che nessuna tabella conosce
- **GIVEN** un percorso esistente e non registrato
- **THEN** SHALL essere «chiuso», non «sconosciuto»

#### Scenario: dieci risoluzioni di fila
- **GIVEN** più chiamate consecutive
- **THEN** nessuna riga di stato SHALL cambiare

### Requirement: SPAFB-01 — Il guscio si serve alle NAVIGAZIONI, e non maschera un 404

Il guscio SHALL essere servito per un collegamento profondo alla bacheca e per un
percorso di navigazione nudo.

**Una rotta di interfaccia SCONOSCIUTA NON SHALL essere mascherata**: resta un
«non trovato», o ogni errore di indirizzo diventa una pagina bianca che sembra
funzionare. Lo stesso vale per un ARTEFATTO mancante — un percorso con
un'estensione — e per il canale del socket, che NON SHALL MAI essere il guscio.

I metodi che non LEGGONO NON SHALL MAI ricevere il guscio. Il metodo di sola
intestazione SHALL comportarsi come quello di lettura: stessa decisione su ogni
percorso.

Un cliente che NON dichiara di volere una pagina NON SHALL ricevere il guscio.

I permalink SHALL contare come navigazioni, compresi quelli con due segmenti
codificati; uno scritto A MANO che contiene un PUNTO SHALL ricevere comunque il
guscio — è un permalink, non un artefatto; e gli alias storici SHALL restare
navigazioni.

Su un PERMALINK il cliente che accetta QUALUNQUE tipo SHALL ricevere il guscio:
un indirizzo della app non può rispondere «non esiste» a seconda di chi bussa, e
chi apre un permalink è spesso il gestore dei collegamenti del sistema o una
vista incorporata, che dichiarano il tipo jolly e non una pagina. Chi chiede
esplicitamente ALTRO, e nulla che possa essere una pagina, SHALL continuare a
ricevere il «non trovato».

#### Scenario: una rotta di interfaccia sconosciuta
- **GIVEN** un percorso di interfaccia inesistente
- **THEN** SHALL restare «non trovato»

#### Scenario: un permalink con un punto nella chiave
- **GIVEN** un permalink scritto a mano
- **THEN** SHALL ricevere il guscio

#### Scenario: un permalink aperto da chi accetta qualunque tipo
- **GIVEN** un permalink chiesto con il tipo jolly
- **THEN** SHALL ricevere il guscio, non un «non trovato» di testo

#### Scenario: la pagina autonoma di una vista è un permalink
- **GIVEN** una vista generativa salvata, il cui indirizzo `show_view` restituisce come `/v/<id>`
- **WHEN** lo si apre con `Accept: */*` (un agente, un link handler, un'anteprima)
- **THEN** il server SHALL servire il guscio con 200, come per `/tab/` e `/task/`
- **AND** chi chiede solo `application/json` SHALL ricevere ancora il suo 404

### Requirement: STATIC-01 — Gli artefatti si classificano per FORMA, non per un elenco scritto a mano

Il caso che ha rotto l'installazione per un mese: un file di radice non era
nell'elenco di nomi scritto a mano, quindi rispondeva «non trovato» mentre il
documento principale lo caricava.

I file di RADICE che ci sono SHALL essere serviti, e un artefatto NUOVO alla
radice NON SHALL richiedere di aggiornare nessun elenco: la classificazione è per
FORMA.

Le cartelle degli artefatti SHALL essere servite anche IN PROFONDITÀ.

NON SHALL passare di qui: le rotte di interfaccia; una rotta di client senza
estensione, che resta al ripiego del guscio; un permalink, MAI — nemmeno con un
punto nella chiave; una traversata fuori dal pacchetto; e una cartella di secondo
livello non dichiarata.

Le cartelle con nomi versionati o stabili SHALL essere dichiarate IMMUTABILI,
mentre i file di RADICE NON SHALL essere fissati nella memoria del browser:
decidono cosa viene servito dopo, e fissarli congela il prossimo dispiegamento.

#### Scenario: un artefatto nuovo alla radice
- **GIVEN** un file aggiunto alla radice del pacchetto
- **THEN** SHALL essere servito senza toccare nessun elenco

#### Scenario: un permalink con un punto
- **GIVEN** una chiave che contiene un punto
- **THEN** NON SHALL essere trattato come artefatto

### Requirement: STATIC-02 — Gli artefatti di testo si servono già compressi

Chi entra dal ponte esterno riceve gli artefatti compressi al bordo. Chi entra
direttamente dalla rete di casa li scaricava INTERI: due milioni di byte contro
mezzo milione, una volta per dispositivo dopo ogni rilascio.

Quando il richiedente dichiara di accettare una codifica e il fratello già
compresso esiste accanto all'artefatto, SHALL essere servito quel fratello, con
la codifica dichiarata nella risposta. La preferenza SHALL essere per la
codifica più efficace fra quelle accettate.

Il tipo di contenuto SHALL restare quello dell'artefatto ORIGINALE: un artefatto
compresso resta ciò che era, solo codificato. La memoria del browser SHALL
restare quella di prima.

La codifica dichiarata SHALL essere riconosciuta come PAROLA e non come pezzo di
parola, e ogni risposta di artefatto SHALL dichiarare che varia con la codifica
accettata: una memoria condivisa non SHALL consegnare la copia intera a chi
aveva chiesto quella compressa, né il contrario.

Senza fratello compresso, o senza dichiarazione del richiedente, SHALL essere
servito l'artefatto originale.

#### Scenario: chi accetta la codifica migliore
- **GIVEN** un artefatto di testo con entrambi i fratelli compressi
- **THEN** SHALL ricevere il fratello più efficace, dichiarato nella risposta

#### Scenario: chi non dichiara nulla
- **GIVEN** un artefatto di testo chiesto senza dichiarare codifiche
- **THEN** SHALL ricevere l'artefatto originale

### Requirement: RAILGAP-01 — Una barra riservata DUE volte lascia una fascia vuota

«C'era però una riga extra a caso». Non era una riga: era l'altezza della barra
di chrome riservata DUE volte.

Fra i comandi del progetto e il contenuto NON SHALL restare una fascia vuota.

Da APERTA, fra il comando che apre e la prima voce SHALL passare UN passo solo.

Da APERTA il contenuto NON SHALL risalire SOTTO la barra di vetro: sparire sotto
una superficie traslucida è peggio che stare troppo in basso.

#### Scenario: la fascia sotto i comandi
- **GIVEN** i comandi di progetto e il contenuto
- **THEN** fra i due NON SHALL restare spazio vuoto

#### Scenario: la sezione aperta
- **GIVEN** una sezione espansa
- **THEN** il contenuto NON SHALL passare sotto la barra

### Requirement: AUTOH-01 — Le sezioni aperte si adattano al contenuto, fino a un tetto

Le sezioni aperte SHALL adattare la propria altezza al CONTENUTO, con un TETTO
proporzionale al numero di sezioni.

Con poco contenuto una sezione NON SHALL tenersi più spazio di quanto le serve.

Il tetto SHALL reggere: nessuna sezione SHALL schiacciarne un'altra fino a
farla sparire.

#### Scenario: una sezione con due righe
- **GIVEN** poco contenuto
- **THEN** NON SHALL occupare più dello spazio che le serve

#### Scenario: una sezione con molto contenuto
- **GIVEN** contenuto oltre il tetto
- **THEN** SHALL fermarsi al tetto, senza schiacciare le altre

### Requirement: PRAIL-01 — Chiusa, la colonna di progetto NON è una seconda superficie

CHIUSA era una guida verticale stretta con un bordo che scendeva per tutta la
finestra a contenere tre icone: una SECONDA superficie accanto alla riga di
chrome, con una tinta sua e un filo suo.

Chiusa, la barra SHALL essere una FILA DI CARD DENTRO la riga delle tab, non una
colonna a sé.

La riga chiusa SHALL avere il proprio bordo, e la sezione che si apre SHALL
aprirsi su QUALCOSA — non su un vuoto.

In quella riga il numero di un comando (file cambiati, processi) SHALL stare
accanto alla sua icona, mai sopra: l'icona è di 13 px e un bollino ne copriva
metà (1/1). Il nome del progetto NON SHALL accorciarsi per far posto ai numeri
finché la card sta in 320 px.

La barra SHALL ridimensionarsi dal bordo, e un doppio gesto SHALL riportarla al
valore predefinito.

In modalità FLUTTUANTE la maniglia SHALL restare trasparente, e i divisori veri
NO: una maniglia che si vede dove non c'è niente da dividere è rumore.

#### Scenario: la barra chiusa
- **GIVEN** la colonna collassata
- **THEN** SHALL essere una fila di card dentro la riga delle tab

#### Scenario: i numeri accanto alle icone
- **GIVEN** le tab in alto, 12 file cambiati e un processo acceso
- **THEN** ogni icona si vede intera, e il suo numero le sta a destra, dentro la card

#### Scenario: il doppio gesto sul bordo
- **GIVEN** una larghezza modificata
- **THEN** SHALL tornare al valore predefinito

### Requirement: PRESIZE-01 — Tirando un divisore cresce ciò che gli sta SOTTO, e la coppia è CONSERVATA

«Se provo a ridimensionare i processi verso l'alto non si ridimensiona, anzi si
sposta git.» Il difetto era esattamente quello: il gesto muoveva il vicino
sbagliato.

Tirando in ALTO un divisore SHALL crescere ciò che gli sta SOTTO; tirando in
BASSO SHALL succedere l'opposto.

**La coppia SHALL essere CONSERVATA**: la sezione che non partecipa al gesto NON
SHALL muoversi.

Al MINIMO ci si SHALL FERMARE: nessuno SHALL spingere fuori il vicino.

Contro la sezione di coda il fermo SHALL essere la sezione stessa: NON SHALL
essere possibile cancellarla tirando.

#### Scenario: tirare in alto il divisore
- **GIVEN** un divisore fra due sezioni
- **THEN** SHALL crescere quella sotto, e la terza NON SHALL muoversi

#### Scenario: tirare fino al minimo
- **GIVEN** una sezione già al minimo
- **THEN** il gesto SHALL fermarsi

### Requirement: SEAMLINE-01 — Fra colonna e contenuto c'è un FILO, non una sfumatura

Su schermo largo la colonna sta SOPRA il contenuto e proiettava un'ombra larga —
venticinque pixel di sfumatura stesi sul contenuto. Finché le due superfici
avevano tinte diverse quella sfumatura si leggeva come profondità; con tinte
vicine si legge come sporco.

Senza pane fluttuanti la colonna SHALL portare un FILO, non un'ombra.

#### Scenario: nessuna pane fluttuante
- **GIVEN** il riquadro normale
- **THEN** la giunzione SHALL essere un filo

### Requirement: HDRGAP-01 — Lo stacco sotto l'intestazione si misura fra due cose DIPINTE

«Sotto la barra della colonna sembra esserci una doppia spaziatura, forse perché
prima c'era il bordo sotto.» La diagnosi era esatta.

Lo stacco sotto l'intestazione della colonna SHALL essere misurato fra due
elementi DIPINTI, non fra due scatole: una scatola che non dipinge niente non è
il bordo che si vede, e misurarla dà un numero che non corrisponde all'occhio.

Lo stacco SHALL essere quello dichiarato a OGNI larghezza. Sul telefono la colonna comincia con le sue due porte, 44 px
di bersaglio: SHALL stare 6 px sotto la cima (l'orologio, o il bordo dove non c'è la tacca), e la prima riga a filo sotto di loro.

#### Scenario: più larghezze di finestra
- **GIVEN** una serie di larghezze
- **THEN** lo stacco misurato fra elementi dipinti SHALL essere sempre quello dichiarato

### Requirement: PINTILE-01 — Le tessere fissate stanno affiancate, e il click apre SOTTO la loro riga

Le tessere SHALL stare AFFIANCATE e non impilate, e NESSUNA intestazione SHALL
annunciarle: sono già riconoscibili.

Il gesto su una tessera SHALL aprire una fascia SOTTO la riga GIUSTA, non in
fondo alla sezione.

La disposizione a più righe SHALL sopravvivere a un ricaricamento, e uno stato
salvato SENZA disposizione NON SHALL rompere niente.

Togliere il fissaggio SHALL togliere la tessera lasciando le altre DOVE SONO.

La tessera SHALL portare la chiave che apre la propria pane, e quella di un
progetto SHALL portare il proprio riferimento.

Gli accordion SHALL stare su UNA sola colonna, senza spazio prima, e il comando
che apre NON SHALL spostare ciò che gli sta accanto — il centraggio NON SHALL
dipendere dal carattere.

#### Scenario: il gesto su una tessera della prima riga
- **GIVEN** più righe di tessere
- **THEN** la fascia SHALL aprirsi sotto quella riga

#### Scenario: uno stato salvato senza disposizione
- **GIVEN** uno stato di una versione precedente
- **THEN** NON SHALL rompersi niente

### Requirement: PINTILE-02 — Fissare, sfissare e riordinare: il gesto MOSTRA dove finisce

Trascinare un progetto sui fissati SHALL MOSTRARE dove finirà, e SHALL finirci.
Lasciare una tessera CHIUSA su un gruppo SHALL portarla DENTRO quel gruppo, e
lasciare una tab sui fissati SHALL fissarla.

Riordinare dentro una riga SHALL mostrare dove la tessera andrà, in entrambi i
versi, e le celle SHALL attraversare lo spazio invece di saltare. Chi ha chiesto
MENO movimento NON SHALL riceverlo.

Spostare una tessera su un'altra riga SHALL mostrarlo sulla riga di PARTENZA —
che quella tessera se ne sta andando — e lasciarla nello SPAZIO fra due righe
SHALL aprirne una nuova.

Trascinare una tessera sulla lista SHALL SFISSARLA, mostrando dove finirà; dentro
il blocco dei fissati il rilascio SHALL restare un RIORDINO e non uno sfissaggio.

Sfissare trascinando NON SHALL ARCHIVIARE: la riga SHALL restare nella lista, e
il giro completo SHALL potersi rifare.

#### Scenario: rilascio dentro il blocco dei fissati
- **GIVEN** una tessera trascinata su un'altra tessera
- **THEN** SHALL essere un riordino, non uno sfissaggio

#### Scenario: sfissare trascinando
- **GIVEN** una tessera portata sulla lista
- **THEN** la riga SHALL restare nella lista, non archiviata

### Requirement: PINTILE-03 — Una tessera dice cosa fa, ci sta dentro, e la bacheca è una di loro

Il segno di apertura SHALL stare accanto al titolo, e a zero tab NON SHALL
esserci. Il comando che crea una tab SHALL stare dal bordo quanto ogni altro
comando, e respirare quanto la sua riga.

Icona e titolo SHALL stare DENTRO la tessera in ogni sua forma; quando la tessera
diventa un QUADRATO il titolo SHALL andarsene e NIENTE SHALL dipingersi fuori;
da quadrata SHALL centrare ciò che le resta; e al ricaricamento il titolo NON
SHALL lampeggiare prima dell'assestamento.

Senza colore la cornice SHALL esserci comunque, e chiusa SHALL comportarsi come
dichiarato.

La riga della BACHECA e il filo divisore SHALL stare sulla STESSA colonna delle
altre. La bacheca SHALL potersi fissare, diventare tessera e mostrare i task PER
STATO; la sua riga SHALL dire QUANTI task e in QUALE colonna, senza aprire
niente.

Bacheca, righe di tessere e separatore SHALL stare a UNA sola distanza fra loro.

#### Scenario: una tessera ridotta a quadrato
- **GIVEN** la tessera alla misura minima
- **THEN** il titolo SHALL sparire e niente SHALL dipingersi fuori

#### Scenario: la riga della bacheca
- **GIVEN** la bacheca fra i fissati
- **THEN** SHALL dire quanti task e in quale colonna

### Requirement: PINTILE-04 — A packed tile shows its name whole or not at all, and its accordion stays at the row inset

A pinned tile that shares its row with others SHALL draw its name only when
the WHOLE name fits next to the icon in the width the tile has: when it does
not fit, the name SHALL go and the icon alone SHALL be centred in the tile. A
truncated name ("to...", "ar...", "ed...") SHALL NOT stand in for a name. The
decision SHALL be measured on the name's real width, not on a width
threshold, and nothing SHALL paint outside the tile while it is measured.

The accordion of a tile SHALL sit at the row inset on the left edge of the
tile, out of the flow, where it sits in every other row, instead of
travelling to the centre with the icon.

> **Why.** Reported on 2026-09-03 with a screenshot (card 058ea722): three
> projects pinned on one row, at 400px of sidebar, read "to...", "ar...",
> "ed..." with the accordion in the middle. A name cut to two letters says
> nothing; the icon says the same thing in less space.

#### Scenario: three long names on one row
- **GIVEN** three pinned projects with a favicon on one row, at 400px and at 260px of sidebar
- **THEN** every tile draws its name whole or draws no name
- **AND** a tile without a name centres its icon

#### Scenario: the accordion of a tile
- **GIVEN** a pinned tile that can open
- **THEN** its accordion is positioned out of the flow, at the row inset

### Requirement: ROWALIGN-01 — Le righe della colonna partono dalla STESSA x

Segnalato: le rotte dovevano essere allineate, e i progetti dovevano avere
un'icona come le chat.

Il nome di un progetto SENZA icona partiva dalla STESSA coordinata orizzontale
di uno che ce l'ha, grazie a un segnaposto neutro che occupava lo spazio
dell'icona mancante.

**RIBALTATO IL 03/09/2026** (card 058ea722): quel segnaposto era «un sacco di
spazio inutile» fra l'accordion e il nome. Un progetto senza favicon adesso NON
disegna la scatola del glifo e parte dalla stessa x di una chat, cioè PRIMA di
un progetto che la favicon ce l'ha: la regola in vigore è ROWGLYPH-01. Di
questa resta la parte ancora vera: una riga che si apre lo fa con il riquadro
dell'accordion, e nessuna riga ne riserva uno vuoto (LAYOUT-26).

#### Scenario: un progetto senza icona (dal 03/09/2026)
- **GIVEN** due progetti, uno con icona e uno senza
- **THEN** quello senza NON disegna la scatola del glifo, e il suo nome parte PRIMA (ROWGLYPH-01)

#### Scenario: la colonna dell'accordion
- **GIVEN** le righe in cima all'albero
- **THEN** solo quelle che si aprono SHALL aprirsi col riquadro dell'accordion; nessuna riga riserva un riquadro vuoto (LAYOUT-26, card 7a60e80e)

### Requirement: PINALIGN-01 — Il blocco dei fissati ha UN allineamento per forma, e nessuno spinto a destra

Segnalato il 27/08/2026: le tessere fissate sembrano spostate a destra quando
alla sidebar avanza larghezza, e impilate in colonna non si leggono centrate.

La forma e l'allineamento SHALL essere la STESSA decisione: una tessera sola
sulla sua riga è una RIGA e SHALL partire dalla stessa x delle righe normali
della colonna; due o più sulla stessa riga sono una GRIGLIA e SHALL centrare ciò
che le identifica. Nessuna soglia di larghezza SHALL decidere un terzo
allineamento.

Il blocco SHALL avere margine sinistro e destro UGUALI dentro la sidebar, a ogni
larghezza e in ogni forma, e dentro una tessera l'aria a sinistra NON SHALL
superare quella a destra.

#### Scenario: una tessera sola, a tre larghezze di sidebar
- **GIVEN** una tessera fissata e le righe normali della colonna
- **THEN** l'inchiostro della tessera SHALL partire dalla x delle righe

#### Scenario: tessere impilate in colonna
- **GIVEN** più tessere, una per riga
- **THEN** i margini sinistro e destro del blocco SHALL coincidere entro 1px

### Requirement: HEADPAR-01 — Il metodo di sola intestazione risponde come quello di lettura

Misurato l'11/08 sul server vivo: una richiesta di sola intestazione su un
artefatto non rispondeva come la lettura corrispondente.

Il guscio e un artefatto con nome versionato SHALL avere PARITÀ fra i due
metodi. Una navigazione di client SHALL rispondere alla sola intestazione come
alla lettura.

**La sola intestazione NON SHALL inventare un successo**: un artefatto
inesistente SHALL restare «non trovato», come sulla lettura.

#### Scenario: un artefatto inesistente
- **GIVEN** una richiesta di sola intestazione
- **THEN** SHALL restare «non trovato»

#### Scenario: il guscio
- **GIVEN** le due richieste
- **THEN** SHALL rispondere con le stesse intestazioni, senza corpo

### Requirement: PENDSYNC-01 — La colonna e la barra vedono la STESSA azione in sospeso

Una conferma avviata dalla colonna SHALL essere vista dalla barra, e una avviata
dalla barra SHALL essere vista dalla colonna: se divergessero, lo stesso gesto
sembrerebbe in corso da una parte e mai iniziato dall'altra.

Per un ARGOMENTO SHALL contare sia la chiave dell'archiviazione sia quella della
chiusura della tab; quando entrambe sono in coda SHALL vincere
l'ARCHIVIAZIONE, che è l'intento più forte. Un argomento GIÀ archiviato NON SHALL
proporre l'archiviazione, perché il gesto inverso è immediato.

Per un TERMINALE e per un BROWSER SHALL contare le rispettive due chiavi, e SHALL
vincere quella della colonna.

Le chiavi di UN soggetto NON SHALL essere raccolte da un altro.

La risoluzione per TIPO di pane SHALL essere dichiarata: la chat porta chiusura e
archiviazione, il terminale chiusura e chiusura sessione, il browser chiusura e
chiusura contesto, e i tipi senza gesto proprio solo la chiusura. Fra le due
SHALL vincere quella della barra.

#### Scenario: entrambe le chiavi in coda su un argomento
- **GIVEN** archiviazione e chiusura tab
- **THEN** SHALL vincere l'archiviazione

#### Scenario: un argomento già archiviato
- **GIVEN** lo stato archiviato
- **THEN** NON SHALL essere proposta l'archiviazione

### Requirement: LAYOUT-28 — Chiudere e riaprire la sidebar non SCOPRE una banda che nessuno dipinge

Lo scorrimento della sidebar SHALL essere animato con una trasformata, non
animando il padding: il padding e' una proprieta' di LAYOUT, e cambiarla a ogni
frame ristringe la larghezza del contenuto, che a cascata rifa' il layout di
ogni terminale visibile. Il rimedio storico — far scattare il padding di colpo
quando ci sono molti terminali — spegneva l'animazione proprio sotto carico,
cioe' curava il sintomo togliendo la cosa.

Il layer spostato dalla trasformata SHALL essere ALLARGATO dello stesso
spostamento mentre scorre. Il layer e' un figlio flex: committare il padding lo
stringe, quindi la trasformata scopre una striscia larga quanto lo spostamento —
la «banda grigia» segnalata riaprendo la sidebar. Una trasformata non puo'
dipingere cio' che non e' dentro la scatola.

On the HIDE the layer SHALL be NARROWED by the same shift instead (`100% -
delta` in the first frame, growing to `100%` with the slide): shifted at its
final, wider box, whatever is centred inside it (the chat column) jumps right by
half the shift in the first frame and only then slides left. Measured at
1440x900: +128px, then -256px, on every hide.

La larghezza aggiunta SHALL essere azzerata PRIMA della misura successiva: un
ciclo rapido chiudi-riapri misurerebbe altrimenti un layer che indossa ancora
l'extra del giro precedente, e l'errore si accumulerebbe a ogni giro.

Un RIDIMENSIONAMENTO della sidebar — larghezza diversa, stato aperto invariato —
SHALL assestarsi subito e NON SHALL essere animato: arriva come un solo commit a
fine trascinamento, e animarlo farebbe scivolare la pagina duecento millisecondi
dopo che la maniglia e' stata rilasciata.

Una nuova commutazione SHALL annullare quella in volo: senza, il frame della
precedente atterra dopo che la nuova ha gia' ri-misurato, e il layer resta
spostato di una quantita' che non corrisponde a nessuno stato.

#### Scenario: si riapre la sidebar
- **GIVEN** la sidebar chiusa e un layer allineato al padding del contenuto
- **WHEN** la sidebar si riapre
- **THEN** il layer SHALL essere spostato della differenza misurata
- **AND** SHALL essere allargato della stessa quantita'

#### Scenario: due cicli di fila
- **GIVEN** una riapertura che ha allargato il layer
- **WHEN** si richiude
- **THEN** la larghezza aggiunta SHALL essere tornata a zero

#### Scenario: si trascina la maniglia
- **GIVEN** la sidebar aperta
- **WHEN** cambia solo la sua larghezza
- **THEN** non SHALL esserci nessuna trasformata da animare

### Requirement: WINCTL-01 — I comandi finestra escono dallo STESSO posto sui due sistemi

Su Windows la barra del titolo di sistema e' spenta e la app disegna la propria,
quindi senza comandi propri una finestra non si potrebbe piu' minimizzare,
massimizzare o chiudere se non dalla barra delle applicazioni. Quei tre comandi
SHALL uscire dal bottone «Topics», che e' dove il Mac fa uscire le sue tre
pastiglie (`trafficLightPosition` { x: 12, y: 12 }, con la parola «Topics» che
diventa invisibile quando il menu si apre). Stavano in fondo alla stessa riga,
dopo «Cerca» e «+»: la stessa app chiudeva la finestra a sinistra su un sistema
e a destra sull'altro, e chi passa dall'uno all'altro doveva reimpararlo.

L'ORDINE SHALL essere quello del Mac — chiudi, minimizza, massimizza — e non
quello di Windows 11. Ancora e ordine sono una decisione sola: tenere l'ordine
di Windows sotto l'ancora del Mac metterebbe la chiusura esattamente dove sul
Mac si minimizza, cioe' sotto il puntatore di chi conosce l'altro sistema.

I tre comandi SHALL essere FUORI DAL FLUSSO della riga. La riga del chrome e'
`h-10` e deriva la propria altezza dai propri bottoni: in flusso, i tre comandi
possono alzarla, spostare il titolo, oppure — misurato — riservare la propria
larghezza da SPENTI e spingere la campanella sotto al gruppo `z-50`, rendendola
non cliccabile. Fuori dal flusso non riservano niente, accesi o spenti.

Su macOS e sul web il componente NON SHALL montare niente: li' la cornice esiste
gia' (sul Mac sono le tre pastiglie che Tauri dipinge sopra la nostra riga con
`TitleBarStyle::Overlay`), e un secondo gruppo sarebbe lo stesso errore
speculare.

#### Scenario: si apre il menu Topics su Windows
- **GIVEN** il guscio Tauri su Windows
- **WHEN** il menu «Topics» si apre
- **THEN** i tre comandi SHALL comparire sopra il bottone
- **AND** SHALL essere nell'ordine chiudi, minimizza, massimizza

#### Scenario: la riga non cambia altezza
- **GIVEN** la riga del chrome alta `h-10`
- **WHEN** i comandi passano da spenti ad accesi
- **THEN** l'altezza della riga NON SHALL cambiare
- **AND** nessun altro elemento della riga SHALL spostarsi

FRA I DUE GRUPPI CI SHALL essere respiro, e la misura SHALL essere dichiarata,
non ereditata da un font. I tre comandi sono assoluti, quindi non riservano
niente: lo spazio fra loro e il chevron del bottone «Topics» era quello che
avanzava dalla parola sotto, e la parola e' nel font di SISTEMA. Su Windows 11
(Segoe UI) avanzavano due o tre pixel e i due gruppi si leggevano come uno solo.
L'etichetta SHALL quindi portare una larghezza minima calcolata dall'ancora e
dalla dimensione delle celle, tale da lasciare almeno 12px — due volte
`ROW_INSET` — fra il bordo destro del gruppo e il bordo sinistro del chevron.

Quella larghezza SHALL valere nei DUE stati del menu, aperto e chiuso: riservarla
solo a comandi accesi sposterebbe il chevron nell'istante in cui il menu si apre,
cioe' sotto il puntatore che l'ha appena cliccato.

#### Scenario: i due gruppi non si toccano
- **GIVEN** il guscio Tauri su Windows, col menu «Topics» aperto
- **WHEN** si misura fra il gruppo dei comandi e il chevron del bottone
- **THEN** la distanza SHALL essere di almeno 12px

ANCHE LE TRE CELLE SHALL avere aria fra loro, e per un motivo che a riposo non
si vede. L'inchiostro e' un glifo da 10px dentro una cella da 18, quindi due
glifi stanno a 8px: la stessa aria che il Mac tiene fra due pastiglie. Ma la
cella non e' solo inchiostro, e' un bersaglio che si RIEMPIE di colore al
passaggio del puntatore, e tre rettangoli attaccati smettono di essere tre
bottoni appena uno si accende. Segnalato da una build Windows (card 6df97deb):
i comandi non sono distanziati.

L'aria SHALL essere dichiarata insieme al resto della geometria
(`windowControlsGeometry.ts`) e il rientro dell'etichetta SHALL derivare da
essa: la classe che disegna lo stacco e il numero che riserva lo spazio non
possono essere due decisioni.

#### Scenario: le tre celle non si toccano
- **GIVEN** il guscio Windows, coi tre comandi a schermo
- **WHEN** si misurano le tre celle
- **THEN** fra due celle adiacenti SHALL esserci almeno 4px
- **AND** la parola «Topics» SHALL cominciare dopo il gruppo, con il respiro della riga

### Requirement: WINCTL-02 — Le tre pastiglie del Mac hanno una geometria dichiarata, e il contenuto la rispetta a ogni fotogramma

Su macOS le tre pastiglie sono native: le dipinge AppKit sopra la webview e il
guscio Tauri ne fissa le cornici (`apply_traffic_lights`, `lib.rs`). Lo standard
del sistema e' tre cerchi da 12px con 8px fra loro, cioe' un passo di 20px fra
le origini e un gruppo largo 52px, ancorato a x=12 nella finestra: il gruppo
occupa 12..64. Quei numeri SHALL vivere in UN posto solo lato client
(`windowControlsGeometry.ts`), derivati e non ripetuti, e il Rust SHALL fissare
lo stesso passo e la stessa ancora.

La geometria SHALL essere misurabile: la sidebar SHALL montare, solo quando il
chrome e' quello del Mac, un rettangolo `data-testid="traffic-lights-box"`
largo 52px nel punto esatto in cui il guscio dipinge le pastiglie. Non
dipinge, non intercetta e non si legge ad alta voce: esiste perche' un test
possa chiedere dove sono le luci. Quale chrome sia in uso SHALL essere un
valore solo (`windowChrome`: mac, windows, none), calcolato da guscio e
piattaforma, con un unico override `?windowChrome=` che esiste soltanto per
misurare la geometria da un browser normale.

Il passo della riga SHALL essere uno: fra le pastiglie e la parola «Topics»,
fra la parola e la campanella, fra Cerca e «+» ci SHALL essere lo stesso
`ROW_INSET` (6px). Su Windows le celle restano 18px perche' sono bersagli.

QUANDO LA SIDEBAR SI CHIUDE la barra in cima al contenuto diventa il bordo
della finestra e le pastiglie restano dove sono, sopra i suoi primi 64px. La
riga che possiede il comando di riapertura SHALL riservare 12 + 52 + 6 = 70px
a sinistra, solo su Mac, solo a sidebar chiusa, solo su desktop; e SHALL
riservarli con la STESSA durata e la STESSA curva della scorrevolezza della
sidebar (200ms ease), perche' e' quell'uguaglianza a garantire che il primo
elemento della barra non attraversi mai le pastiglie durante il movimento:
left(t) = 256(1-e) + 70e e' monotona e non scende sotto 70. Il bottone
galleggiante mostrato senza pane SHALL spostarsi della stessa quantita'.

#### Scenario: il riquadro delle pastiglie e' largo quanto le pastiglie
- **GIVEN** la app caricata con il chrome del Mac
- **WHEN** si misura `traffic-lights-box`
- **THEN** SHALL essere largo 52px, a meno di un pixel

#### Scenario: un passo solo lungo la testata
- **GIVEN** la testata della sidebar su desktop
- **WHEN** si misurano i vuoti pastiglie/parola, parola/campanella, Cerca/«+»
- **THEN** SHALL essere uguali fra loro entro un pixel

#### Scenario: la barra del contenuto non attraversa le pastiglie
- **GIVEN** una pane aperta e la sidebar aperta
- **WHEN** la sidebar si chiude, campionando ogni fotogramma
- **THEN** il primo elemento della barra SHALL stare a destra delle pastiglie piu' il passo, a ogni fotogramma
- **AND** l'ultimo fotogramma animato SHALL distare al massimo un pixel da quello di riposo
- **AND** riaprendo SHALL valere il vincolo simmetrico

### Requirement: WINCTL-03 — Nella testata della sidebar gli hint da tastiera cedono PRIMA del wordmark

La testata della sidebar ha un budget fisso: i 64px delle pastiglie, la parola
«Topics», la campanella, indietro, avanti e «+». Il «+» porta dentro di se' un
hint da tastiera (⌘T), ed e' l'unica parte della riga che RIPETE qualcosa: il
bottone dice gia' la stessa scorciatoia nel suo `title`, per esteso. Il nome della app non ripete niente.

Flexbox pero' scaricava l'ammanco sulla parola: gli hint stanno dentro bottoni
`flex-shrink-0` in coda alla riga, quindi tutto il deficit finiva sull'unica
catena `min-w-0` della testata, e alla larghezza di DEFAULT della sidebar
(256px) il wordmark rendeva 18,7px contro i 62 che vuole.

UNA REGOLA SOLA, e misurata: nessun hint da tastiera SHALL essere visibile
mentre il wordmark sta sotto la sua larghezza naturale. Sotto la soglia gli
hint SHALL sparire e i bottoni SHALL restare cliccabili, col `title` che
continua a nominare la scorciatoia per esteso. La soglia SHALL essere la
larghezza minima di riga che tiene tutto insieme, hint compresi, e SHALL essere
MISURATA e non sommata: percorrendo la riga da 400px a 180 con i due hint
forzati visibili, il wordmark resta ai suoi 61,8px naturali fino a 286px di
riga e da 285 in giu' perde un pixel per pixel. La soglia SHALL quindi essere
286px di riga — che, essendo la colonna 13px piu' larga della riga (1px di
bordo piu' due `ROW_INSET`), scatta a una sidebar di 299px.

Il meccanismo SHALL essere una container query sulla riga stessa, non una
soglia letta in JS: il trascinamento della sidebar aggira React di proposito
(scrive `style.width` sul nodo e passa allo stato solo al rilascio), quindi una
soglia in JS scatterebbe un fotogramma dopo il bottone del mouse invece che
sotto di esso.

Sotto i ~245px di riga non resta piu' niente da cedere e la parola torna a
troncarsi come ha sempre fatto: i 64px delle pastiglie non sono spendibili
(WINCTL-02).

#### Scenario: alla larghezza di default il nome e' intero e gli hint non ci sono
- **GIVEN** la sidebar alla sua larghezza di default (256px), chrome del Mac
- **WHEN** si misurano il wordmark e l'hint
- **THEN** il wordmark NON SHALL essere troncato (`scrollWidth` entro un pixel da `clientWidth`)
- **AND** l'hint NON SHALL essere visibile

#### Scenario: a sidebar larga gli hint tornano
- **GIVEN** la sidebar alla soglia (299px) o piu' larga
- **WHEN** si misurano il wordmark e i due hint
- **THEN** entrambi gli hint SHALL essere visibili
- **AND** il wordmark NON SHALL essere troncato

#### Scenario: la regola vale a ogni larghezza, non solo ai due estremi
- **GIVEN** la sidebar percorsa da 180px a 400px
- **WHEN** a ogni passo si legge se un hint e' visibile e quanto e' largo il wordmark
- **THEN** NON SHALL esistere un passo con un hint visibile e il wordmark sotto la sua larghezza naturale

### Requirement: WINMENU-01 — Su Windows la finestra NON SHALL avere una barra dei menu

Il menu nativo (Topics / Edit / View / Window / Help) su macOS e' la striscia in
cima allo SCHERMO e li' SHALL restare: senza, un guscio WKWebView non ha ne'
Cmd+C/V/X/A/Z ne' Reload. Su Windows lo stesso menu e' una riga dentro la
FINESTRA, subito sopra il chrome che la app disegna da se' (la cornice di sistema
e' spenta, `set_decorations(false)`): e' una seconda barra in una finestra che ne
ha gia' una propria. Non compra nemmeno le scorciatoie, perche' nel message loop
non chiama nessuno `TranslateAcceleratorW` — a farle funzionare e' il gancio
`menu_chords_win` — e ogni voce che elenca e' raggiungibile dalla app.

Il menu su Windows NON SHALL essere costruito affatto: non nascosto. Un
`hide_menu()` lascia il menu attaccato alla finestra, quindi un `set_menu` o uno
`show_menu` successivo, o una finestra creata dopo che eredita il menu di app,
riportano la riga. Un menu che non esiste non puo' tornare da solo.

Nella finestra NON SHALL comparire nessuna riga di menu: nemmeno una riga vuota
alta zero.

#### Scenario: si apre la finestra su Windows
- **GIVEN** il guscio Tauri su Windows
- **WHEN** la finestra principale si mostra
- **THEN** NON SHALL esistere nessuna barra dei menu nella finestra

#### Scenario: le scorciatoie del menu continuano a funzionare
- **GIVEN** la finestra su Windows senza menu
- **WHEN** si preme Ctrl+R, Ctrl+0, Ctrl+= o Ctrl+-
- **THEN** l'azione SHALL partire lo stesso, dal gancio delle scorciatoie

#### Scenario: sul Mac non montano
- **GIVEN** il guscio Tauri su macOS
- **WHEN** il menu «Topics» si apre
- **THEN** il componente NON SHALL rendere nessun bottone

### Requirement: LAYOUT-29 — Lo schema dello split sta su OGNI voce della sidebar che rappresenta una pane aperta

Lo schema proporzionale che dice in quale cella della griglia sta una pane
(`SplitMiniMap`) era scritto tre volte in tre righe diverse: chat, terminale e
progetto. Le altre voci della colonna non lo avevano. Misurato: un browser
aperto in una cella, una pane di utilità e la riga della bacheca non dicevano
niente sulla propria posizione mentre la riga accanto lo diceva, e la copia del
progetto aveva un margine in coda (`mr-1.5`) che le sorelle non avevano.

Ogni voce della sidebar che rappresenta una pane aperta SHALL mostrare lo schema
quando la griglia è divisa: riga di chat, terminale, browser, utilità, bacheca,
progetto e tessera fissata in forma di RIGA.

In forma di GRIGLIA la tessera fissata NON SHALL mostrarlo: lì la tessera porta
solo l'identità su 40-100px di larghezza, ed è la stessa regola che già toglie
la subline, il tempo e il nome del progetto.

Con UNA sola cella nessuna voce SHALL mostrarlo: non c'è niente rispetto a cui
orientarsi.

La decisione — sorgente, tono e posto nella riga — SHALL stare in UN solo
componente: una seconda copia è ciò che ha prodotto il margine divergente della
riga di progetto.

#### Scenario: due celle, una chat fissata e una in lista
- **GIVEN** due pane aperte in due celle affiancate
- **THEN** la riga in lista SHALL mostrare lo schema
- **AND** la tessera fissata in forma di riga SHALL mostrarlo

#### Scenario: una cella sola
- **GIVEN** una griglia non divisa
- **THEN** nessuna voce della sidebar SHALL mostrare lo schema

### Requirement: CHROME-10 — Un'attesa che non finirà da sola SHALL dire perché, e nominare la via d'uscita

Il guscio nativo può decidere deliberatamente di NON avviare un server locale:
quando il marcatore dice che questa macchina possiede un server vero e nessuno
risponde, aspettare è giusto — biforcare un universo vuoto sopra un server lento
ma vivo è il guasto peggiore, ed è già costato task e schede una volta.

Quella scelta SHALL restare. Ciò che NON è ammesso è che sia MUTA.

Misurato il 28/08/2026 su Windows: l'unica cosa a schermo era il pallino rosso
della fascia di stato. La spiegazione del guscio viveva sulla pagina che il proxy
serve al posto di una navigazione di DOCUMENTO, ma la finestra carica il proprio
bundle dallo schema dell'app e a quella pagina non ci arriva nessuno. L'attesa
era totale, muta, e la via d'uscita era un file che nessuno nomina.

Quando il guscio è in quello stato, la fascia di stato SHALL mostrare la causa e
il PERCORSO COMPLETO del file che la rimuove. Il percorso SHALL andare a capo ed
essere selezionabile: un percorso che non si può leggere né copiare non è una via
d'uscita.

Il verdetto SHALL venire dal guscio, non dal server: il server è precisamente ciò
che manca. E SHALL comparire SOLO su quel verdetto esplicito — una disconnessione
ordinaria resta il pallino e basta, o l'avviso diventa rumore che si impara a
ignorare.

#### Scenario: la macchina possiede un server che oggi non c'è
- **GIVEN** il marcatore presente, nessun server che risponde e nessun pid di
  demone vivo
- **THEN** la fascia di stato SHALL portare la causa e il percorso del marcatore

#### Scenario: il marcatore c'è, ma il demone che l'ha scritto è vivo
- **GIVEN** il marcatore presente e il pid del lucchetto del demone vivo, con il
  server che non risponde ancora
- **THEN** la fascia SHALL mostrare solo lo stato: si sta aspettando un server
  noto, e offrire di eliminare il marcatore sarebbe falso (il comando
  risponderebbe che non c'è niente da togliere)

#### Scenario: una disconnessione qualunque
- **GIVEN** nessun marcatore, e il server semplicemente non risponde adesso
- **THEN** la fascia SHALL mostrare solo lo stato, senza alcun avviso aggiuntivo

Nominare la via d'uscita era la prima metà. La seconda: l'avviso SHALL offrire un
comando che la PERCORRE — il guscio elimina il marcatore e si rilancia — perché
«chiudi l'app, apri il gestore file, entra in AppData, cancella questo file,
riapri» è una via d'uscita solo sulla carta, e viene chiesta proprio sulla
macchina dove la cosa che non funziona è l'app. Il percorso SHALL restare stampato
sopra il comando: un guscio troppo vecchio per quel comando ha ancora solo quello.

Il comando SHALL essere subordinato al VERDETTO DI AVVIO del guscio, non a un
argomento che sceglie chi chiama: su un avvio sano non tocca niente. È reversibile
per costruzione — il marcatore viene riscritto appena un server vero risponde di
nuovo — quindi il caso peggiore di un click sbagliato è un rilancio che avvia un
server locale.

La spiegazione SHALL comparire mentre l'attesa e' in corso, non alla sua fine.
Misurato due volte il 28/08/2026 su Windows, col cronometro avviato dentro la
sessione utente: il giro di sonde impiega 141 e 142 secondi a concludere, non i
«~42s» che il messaggio calcola assumendo rifiuti istantanei, e per tutto quel
tempo a schermo c'era solo il pallino rosso. La frase SHALL quindi essere
pubblicata all'inizio dell'attesa, ma SOLO dove il marcatore è la ragione
dell'attesa, cioè quando nessun pid di demone è vivo: con il pid del lucchetto
vivo il guscio sta aspettando un server noto che riparte, il marcatore sta
facendo il suo lavoro, e il comando che lo elimina risponderebbe di non poter
fare niente (misurato il 15/09/2026: la fascia offriva «cancella il marcatore»
per tutta la sessione e il pulsante falliva).

Di conseguenza il fatto SHALL essere RITRATTABILE: se il server risponde a un
giro qualunque, il guscio lo ritira, cosi' una disconnessione ordinaria piu'
tardi non mostra una frase che offre di eliminare un marcatore che sta facendo il
suo lavoro.

#### Scenario: la macchina possiede un server lento
- **GIVEN** il marcatore presente e la spiegazione gia' pubblicata durante l'attesa
- **WHEN** il server risponde prima della fine del giro di sonde
- **THEN** il guscio SHALL ritirare la spiegazione, e una disconnessione
  successiva SHALL mostrare solo lo stato

#### Scenario: il guscio ritira il verdetto mentre l'app è ancora scollegata
- **GIVEN** la fascia mostra l'avviso e l'app è scollegata
- **WHEN** il guscio ritira il verdetto prima che l'app si ricolleghi
- **THEN** la fascia SHALL togliere frase e pulsante al giro successivo in cui
  chiede, senza aspettare una riconnessione: il client continua a chiedere il
  verdetto finché è scollegato, e crede all'ultima risposta

#### Scenario: la via d'uscita si percorre da lì
- **GIVEN** la fascia mostra l'avviso perché questo avvio è quello degradato
- **WHEN** si usa il comando offerto dall'avviso
- **THEN** il marcatore SHALL essere eliminato e il guscio SHALL rilanciarsi

#### Scenario: lo stesso comando su un avvio sano
- **GIVEN** un avvio in cui il guscio NON ha concluso lo stato degradato
- **THEN** il comando SHALL non eliminare niente e non rilanciare

### Requirement: CHROME-11 — Al ricarico si torna sulla tab su cui si era, e l'indirizzo del drawer segue il fuoco della board

Il fuoco di una tab e' dell'apparecchio (`pane-store-focused-id`), e un ricarico
SHALL riaprire l'applicazione sulla tab che aveva il fuoco, con o senza la
fotografia locale delle pane (una pane aperta da un altro apparecchio vale
quanto una aperta qui).

L'indirizzo `/task/<id>` e' il riflesso del drawer della bacheca, e SHALL
esistere SOLO mentre la bacheca e' la tab a schermo: quando il fuoco passa a
un'altra tab l'indirizzo SHALL tornare a `/`, quando torna sulla bacheca col
drawer ancora aperto SHALL riscriversi. Entrambe le scritture SHALL sostituire
la voce di storia, non aggiungerne una: cambiare tab non e' una navigazione che
Indietro debba ripercorrere.

Segnalato il 03/09/2026: drawer aperto sulla bacheca, passaggio alla tab di un
progetto, ricarico — e l'applicazione tornava sulla kanban, perche' il
`/task/<id>` rimasto nell'indirizzo veniva letto come deep-link di avvio.

#### Scenario: ricarico con la fotografia locale
- **GIVEN** la tab di un progetto a fuoco e la tab Board aperta per ultima
- **WHEN** la pagina si ricarica
- **THEN** la tab del progetto SHALL avere il fuoco, non la Board

#### Scenario: ricarico senza la fotografia locale
- **GIVEN** lo stesso, con `pane-store-v2` assente dal localStorage
- **WHEN** la pagina si ricarica
- **THEN** la tab del progetto SHALL avere il fuoco

### Requirement: CHROME-11b — L'indirizzo del drawer segue il fuoco della bacheca

E' la meta' di CHROME-11 che riguarda l'indirizzo: `/task/<id>` SHALL esistere
solo mentre la bacheca e' la tab a schermo, e SHALL sostituire la voce di storia
quando va e quando torna (vedi CHROME-11 per il perche').

#### Scenario: il drawer resta aperto su un'altra tab
- **GIVEN** la bacheca col drawer di un task aperto (`/task/<id>`)
- **WHEN** il fuoco passa alla tab di un progetto
- **THEN** l'indirizzo SHALL essere `/`, e un ricarico SHALL riaprire sulla tab del progetto

### Requirement: DNDSPLIT-01 — La tabella dei casi: sorgente x destinazione x albero atteso

Il trascinamento di una scheda vive oggi in piu' posti — la barra delle schede di
una pane, la griglia dei pannelli, i divisori, la sidebar — e ogni posto aveva
imparato le sue regole per conto suo. Questo requisito e' la MAPPA: l'elenco
numerato dei casi, cosi' che «tutti i comportamenti» sia una lista che si conta e
non un aggettivo.

Ci sono DUE superfici affiancate, e la regola generale e' che si comportino allo
stesso modo dove la domanda e' la stessa:

- **STD** — la griglia della finestra autonoma (`PanelGrid`), con i divisori di
  inserimento fra celle (`InsertDividers`);
- **PRJ** — la griglia dentro un progetto (`GroupLayout`), che disegna gruppi.

Entrambe rendono attraverso `SplitTree`. L'esito di ogni caso SHALL essere
verificato sull'ALBERO del risultato — quante foglie, con quale contenuto, sotto
quale asse di split — e non sull'aspetto: l'albero SHALL essere leggibile dal DOM
tramite `[data-split-surface]`, `[data-split-node]` (l'asse: `row` o `col`) e
`[data-split-leaf]` (l'identita' della foglia).

**La tabella.** Sorgente: una scheda trascinata dalla sua barra, salvo dove detto.

| # | Sorgente | Destinazione | Esito atteso sull'albero |
|---|---|---|---|
| 1 | scheda | altra posizione della PROPRIA barra | stesse foglie, stesso albero; cambia solo l'ordine dentro la foglia |
| 2 | scheda | barra di un'ALTRA pane, stessa superficie | la scheda lascia la foglia d'origine ed entra in quella di arrivo all'indice puntato; nessuna foglia nuova |
| 3 | scheda | fascia di bordo sinistro/destro del corpo di una pane | nasce una foglia accanto: split `row` di arieta' +1 |
| 4 | scheda | fascia di bordo alto/basso del corpo di una pane | nasce una foglia sopra/sotto la SOLA colonna puntata: split `col` di arieta' +1 |
| 5 | scheda | centro del corpo di una pane | nessuna foglia nuova: la scheda si unisce al gruppo di quella foglia |
| 6 | scheda | divisore fra due celle | la scheda entra come foglia FRA le due, sull'asse di quel divisore |
| 7 | scheda | striscia a tutta larghezza (estremo alto/basso) | nasce una riga che copre TUTTE le colonne: arieta' +1 sullo split radice `col` |
| 8 | scheda | area vuota della griglia | la scheda si apre nella griglia; nessuna foglia perduta |
| 9 | scheda | fuori dalla finestra | la pane si stacca; la superficie d'origine resta coerente (nessuna foglia vuota) |
| 10 | scheda di un progetto | qualunque bersaglio di UN'ALTRA superficie | rifiutata: nessun disegno di anteprima, nessun cambio d'albero da nessuna delle due parti |
| 11 | riga della sidebar | corpo di una pane | l'argomento si apre e si unisce a quella foglia |
| 12 | tessera fissata | griglia | come 11 |

Il numero del caso vale su ENTRAMBE le superfici: `STD-3` e `PRJ-3` sono la
stessa domanda posta due volte, e SHALL avere lo stesso esito.

**La regola che tiene insieme la tabella**: un gesto OFFERTO SHALL riuscire, e un
gesto che sara' rifiutato SHALL non essere offerto. In termini di eventi: se il
`dragover` di un bersaglio disegna l'anteprima, il `drop` sullo stesso bersaglio
SHALL produrre il cambio d'albero promesso. La condizione «si puo' splittare?»
SHALL essere UNA sola funzione (`splitRules.ts`), interrogata sia dai menu sia
dai percorsi di trascinamento.

#### Scenario: l'albero e' leggibile dal DOM
- **GIVEN** una superficie di tiling qualunque disegnata
- **THEN** ogni nodo di split SHALL portare `data-split-node` con il suo asse e
  `data-split-arity` con il numero di figli, e ogni foglia `data-split-leaf` con
  la sua identita'

#### Scenario: anteprima e esito non divergono
- **GIVEN** un bersaglio che durante il `dragover` accende la sua anteprima
- **WHEN** la scheda viene rilasciata su quel bersaglio
- **THEN** l'albero SHALL cambiare come l'anteprima prometteva

### Requirement: DNDSPLIT-02 — Dentro un progetto lo split parte anche da UNA sola pane

Il guasto segnalato. Un progetto si apre con un gruppo solo, che contiene una
pane sola: e' la prima cosa che chiunque vede. Trascinando quella scheda sulla
fascia di bordo del proprio corpo, l'anteprima si accendeva e il rilascio non
faceva niente — perche' il gestore del drop rifiutava di sua iniziativa ogni
rilascio in cui il gruppo di partenza aveva una pane sola, mentre il MENU offriva
lo stesso split e `handleSplitGroup` lo sapeva gia' eseguire (crea una bozza
compagna nel gruppo d'origine, come fa la superficie autonoma).

Il rifiuto SHALL essere tolto: la domanda «questo rilascio deve splittare?» SHALL
essere posta a `splitRules.canDropSplit`, che per un rilascio sul PROPRIO gruppo
risponde esattamente quello che `canSplitPane` risponde al menu. Un rilascio su
un ALTRO gruppo SHALL sempre splittare, qualunque cosa contenesse il gruppo di
partenza.

Resta rifiutato UN solo caso, ed e' rifiutato perche' non cambierebbe niente: il
rilascio a tutta larghezza dell'unica pane dell'unico gruppo, che finirebbe in
una riga nuova mentre il suo gruppo svuotato viene tolto — lo stesso albero,
ridisegnato. Quel bersaglio SHALL quindi non accendersi affatto.

#### Scenario: progetto con una pane sola, split sul bordo
- **GIVEN** un progetto con un gruppo che contiene una pane
- **WHEN** la sua scheda viene rilasciata sulla fascia di bordo destro del corpo
- **THEN** l'albero SHALL avere due foglie sotto uno split `row`, e il gruppo
  d'origine SHALL conservare una pane visibile (la chat compagna di DNDSPLIT-03)

#### Scenario: il gesto a tutta larghezza che non cambierebbe niente
- **GIVEN** lo stesso progetto con un gruppo e una pane
- **WHEN** la scheda passa sopra la striscia a tutta larghezza
- **THEN** la striscia SHALL non accendersi, e il rilascio SHALL non cambiare l'albero

### Requirement: DNDSPLIT-03 — La compagna di uno split dentro un progetto e' una chat vera, e lo split ricompare al ritorno

Splittare l'unica pane di un gruppo lascerebbe vuoto il gruppo d'origine, che la
potatura degli orfani cancella: serve una compagna che tenga la cella. La
superficie autonoma ci mette una BOZZA, e per lei va bene — il pool e' una cella
permanente e le bozze le sa disegnare.

Dentro un progetto no, e questo e' il guasto: una bozza non ha topic, quindi la
cella scriveva «Topic not found»; e non la persiste nessuno (le chat di un
progetto viaggiano come `openChatTopicIds`, cioe' per topic), quindi al
ricaricamento la cella spariva, il gruppo restava vuoto, veniva potato e lo split
collassava a una cella sola. Lo stesso gesto, fuori dai progetti, sopravviveva:
la divisione c'era fuori e non dentro.

Dentro un progetto una chat nuova e' un TOPIC vero — quello che crea «+ nuova
chat». La compagna SHALL essere quella stessa chat. Poiche' nasce sul server e
arriva qualche fotogramma dopo, lo split SHALL essere RIMANDATO invece di essere
eseguito su un buco: l'intento resta in attesa e viene rigiocato quando la
compagna e' entrata nel gruppo, cosi' nessuna cella e' mai vuota nel frattempo.

Ne segue la proprieta' che si vede: uno split fatto dentro un progetto SHALL
essere ancora li' dopo un ricaricamento, con le stesse foglie — come quello
fatto fuori dai progetti.

#### Scenario: la cella compagna e' una chat, non un cartello di errore
- **GIVEN** un progetto con un gruppo che contiene una pane sola
- **WHEN** si sceglie «Dividi a destra» dal menu della sua scheda
- **THEN** l'albero SHALL avere due foglie sotto uno split `row`, e nessuna delle
  due SHALL mostrare «Topic not found»

#### Scenario: al ritorno lo split e' ancora li'
- **GIVEN** lo split appena fatto dentro il progetto
- **WHEN** si ricarica l'applicazione
- **THEN** la superficie del progetto SHALL avere di nuovo due foglie

### Requirement: SPLITPERF-01 — Reorganising the splits rebuilds no pane, and a divider drag does not render per move

Attilio, 29/09: "alla riorganizzazione degli split sia tutto perfettamente
istantaneo performante e fluido". Measured on WebKit before this requirement,
every gesture that changed WHERE a pane sits rebuilt it: the pane dragged into
another group, into a new column, under a column or into a new row was mounted
again from nothing (a terminal re-attaching, a chat re-reading its history, a
browser pane reloading), and swapping two rows rebuilt every pane of both rows,
because a row was keyed by its position. Every commit of the layout also
re-rendered the body of every visible pane, for props that had not changed.

The rule, on both tiling surfaces (the standalone grid and a project's grid):

- A reorganisation (split by edge drop, split down, full-width row, move to
  another split or group, swap of two rows or cells, close of a split, resize)
  SHALL NOT mount again any pane that was open before it. Pane bodies are
  mounted once per surface (`PaneStage`) and shown in the slot the layout draws
  for them; a pane that changes place moves, it is not rebuilt.
- The anonymous splits of the tree SHALL be keyed by the leaves they carry
  (`splitKeys.ts`), never by their index, so inserting, removing or swapping a
  row does not change the identity of the rows around it.
- A cell SHALL keep the same structure with and without a vertical stack, so
  splitting it down does not rebuild the group already in it.
- The new tree SHALL be on screen by the second animation frame after the drop.
- During a divider drag the layout SHALL commit a bounded number of times
  (press and release), not once per pointer move, and no pane body SHALL render
  because the divider moves: the drag writes the two flanking sizes to the DOM
  and commits once on release, and a body that observes its own size hands
  React a new HEIGHT only, never a width it does not use (the chat's composer,
  pane and greeting observers).
- A body SHALL render only when what it is rendered from changes (its pane, its
  focus, its visibility, the host's renderer), not because the layout around it
  did.

The gate counts, it does not time: remounts (as React reports them and as the
DOM shows them), commits and body renders. For the divider drag the count is
made independent of the load on purpose: every pointer move is laid out on a
frame of its own (a loaded machine used to lay out 45 frames where an idle one
coalesced the same 40 moves into 14), and the drag starts only once no pane
body has rendered for a second, so a render still in flight from the previous
gesture (the chat's composer renders once more about half a second after it) is
not counted as the drag's. Timings (pointer to next frame, frame
gaps) are reported next to the load average.

#### Scenario: Moving a pane keeps it and every other pane mounted
- **GIVEN** a project grid with a chat holding a long transcript, a terminal, a browser pane, a files pane and a git pane, each visited once
- **WHEN** the user splits right, splits down, moves a pane to another split, merges a pane into another group, adds a full-width row, swaps the two rows and closes a split
- **THEN** after every gesture no pane that was open before it has been mounted again
- **AND** the new tree is on screen by the second frame after the drop

#### Scenario: The same on the standalone grid
- **GIVEN** the standalone grid with two chats in the pool, a terminal and a browser pane in cells of their own
- **WHEN** a chat tab is split right, moved into another cell, split down and merged back into the pool
- **THEN** no pane that was open before a gesture has been mounted again after it

#### Scenario: A divider drag does not render per move
- **GIVEN** two columns side by side, one of them a chat, and no pane body rendering
- **WHEN** the divider between them is dragged across 40 pointer moves, each laid out on its own frame, and released
- **THEN** the layout commits at most 4 times in total, and no pane body renders while the divider moves

### Requirement: LAYOUT-30 — L'aria a sinistra del nome di una riga si paga UNA VOLTA, non una per colonna riservata

La sidebar riserva due colonne che molte righe lasciano vuote: quella
dell'accordion (LAYOUT-26) e quella del glifo di testa (LAYOUT-27). Una chat non
disegna ne' l'uno ne' l'altro, ed e' la famiglia di righe piu' numerosa.

`ROW_GAP` e' l'aria fra due PEZZI che devono respirare. Pagarla intera attorno a
una scatola che non contiene niente la trasforma in rientro: sommata al rientro,
al padding della riga e alle due scatole, portava la prima lettera a 60px dal
bordo, misurati nel DOM vivo con un rect di `Range` sul nodo di testo.

Una riga della sidebar SHALL quindi far cominciare l'inchiostro del nome entro
`SIDEBAR_LABEL_GUTTER_MAX` dal bordo della sidebar, alla profondita' zero. Le
colonne riservate SHALL chiudersi verso destra di META' gap e non di tutto: dove
le due scatole disegnano davvero qualcosa — un progetto mostra chevron e poi
favicon — a gap zero i due inchiostri arriverebbero a 2px e si leggerebbero come
uno solo.

Il rientro per profondita' NON e' compreso in questo tetto: e' una differenza
VOLUTA. Il primo livello di un progetto aperto si legge dalla sua card, non da un
rientro (card 76c69af7): le sue chat SHALL cominciare sulla colonna del nome del
progetto. Dal secondo livello `SIDEBAR_INDENT_STEP` SHALL restare vivo e maggiore
di zero.

#### Scenario: la prima lettera alla profondita' zero
- **GIVEN** la sidebar aperta con almeno una riga di chat alla profondita' zero
- **WHEN** si misura la distanza fra il bordo sinistro della sidebar e il primo
  inchiostro del nome, con un rect di `Range` sul nodo di testo
- **THEN** quella distanza SHALL essere entro `SIDEBAR_LABEL_GUTTER_MAX`

#### Scenario: la gerarchia si legge ancora
- **GIVEN** una chat dentro la card di un progetto aperto e una chat di primo livello
- **WHEN** si confrontano le due righe
- **THEN** i nomi partono alla stessa x, la prima sta dentro la card del progetto
  (col riquadro 4 px piu' in dentro da 768 px in su), e
  `SIDEBAR_INDENT_STEP` per i livelli piu' fondi SHALL restare maggiore di zero

### Requirement: LAYOUT-31 — Chiudere una vista di progetto la chiude anche dopo un ricaricamento

Le viste SINGLETON di una finestra di progetto (bacheca, git, file, processi,
cruscotto, attivita') SHALL lasciare una LAPIDE quando vengono chiuse, come gia'
fanno terminali e browser.

Non e' una precauzione: l'istantanea `nonChatPanes` sopravvive a una chiusura
che si consuma allo scaricamento della pagina — dove l'effetto di persistenza di
React non gira piu' per toglierla — e l'idratazione del progetto e' una UNIONE.
Senza lapide la tab tornava al ricaricamento successivo. Il buco restava
nascosto perche' l'unione salta gia' una vista remota il cui genere il client
tiene ancora: si vedeva solo chiudendo l'ULTIMA del suo genere, cioe' esattamente
il gesto di una persona.

La lapide SHALL essere per PROGETTO e per GENERE: una vista singleton nasce con
un uuid casuale, quindi l'id non puo' essere la chiave, e sbagliarla
chiuderebbe la bacheca di tutti i progetti insieme.

Riaprire la vista SHALL togliere la lapide, da OGNI porta di apertura: una
lapide che sopravvive al clic successivo trasforma «chiusa» in «sparita».

#### Scenario: la bacheca chiusa e la pagina ricaricata
- **GIVEN** la bacheca di un progetto chiusa
- **WHEN** la pagina viene ricaricata
- **THEN** la bacheca NON SHALL ricomparire

#### Scenario: un altro progetto
- **GIVEN** la bacheca chiusa in un progetto
- **THEN** la bacheca di un ALTRO progetto SHALL restare aperta

#### Scenario: riaprirla
- **GIVEN** una vista chiusa e poi riaperta dal menu
- **THEN** SHALL restare aperta anche dopo un ricaricamento

### Requirement: LAYOUT-32 — Accendere i pannelli fluttuanti SHALL cambiare i vuoti, non il terreno sotto il contenuto

I pannelli fluttuanti staccano gli split in schede arrotondate con un vuoto fra
loro, perché fra le schede si veda il materiale nativo. Cio' che NON devono
cambiare e' il terreno sotto il CONTENUTO: il centro di una chat, di un
terminale, della board.

Sotto `native-frost` non dipinge nient'altro nell'albero — `html`, `body`,
`#root`, `#main-content`, `.content-flip-layer`, la sidebar e ogni
`.chrome-glass` sono esplicitamente trasparenti — quindi l'unico strato colorato
di tutta la finestra e' il velo `--bg` del guscio. Toglierlo non apre i vuoti: li
toglie ovunque. Il velo SHALL quindi spostarsi sulle superfici fluttuanti, non
sparire; e il guscio SHALL restare nudo sotto di esse, perche' e' li' che il
vuoto diventa un vuoto.

Una preferenza di disposizione non sposta il terreno.

#### Scenario: il terreno sotto una scheda resta quello di prima
- **GIVEN** il guscio con una qualunque classe di piattaforma (`windows-acrylic`, `tauri-mac`, `electron-mac`)
- **WHEN** si accende `floating-splits`
- **THEN** lo strato dipinto piu' in alto sopra l'area di una scheda ha lo stesso colore di prima
- **AND** non importa quale elemento lo dipinga: il velo puo' cambiare di padrone, non di valore

#### Scenario: il guscio resta nudo, cosi' i vuoti esistono
- **GIVEN** il guscio in modalita' fluttuante
- **WHEN** si guarda lo spazio FRA due schede
- **THEN** li' non c'e' velo, e si vede il materiale nativo
- **AND** su macOS la vibrancy per-regione copre le schede, quindi il materiale nudo e' esattamente il vuoto

SU WINDOWS IL VUOTO SHALL essere un vuoto, e il prezzo SHALL essere dichiarato.
DWM da' UN fondale per tutta la finestra e non esiste niente di per-regione,
quindi quel fondale riempiva anche i vuoti: il fluttuante si leggeva come
l'affiancato con gli angoli tondi, sfocatura ovunque e nessun buco. Segnalato da
una build Windows (card 6df97deb).

Il guscio SHALL quindi TOGLIERE il fondale mentre il fluttuante e' acceso
(`window_set_floating` -> `windows_acrylic.rs`), e le superfici fluttuanti SHALL
passare al gemello OPACO del velo (`--bg-solid`, lo stesso colore che l'app
dipinge quando non ha nessun materiale sotto). Un velo al 72% senza niente
dietro non e' una superficie, e' una macchia sul desktop.

Cio' che Windows perde e' la smerigliatura SULLE schede mentre il fluttuante e'
acceso; cio' che guadagna e' la funzione, che li' non esisteva. Il colore del
contenuto smette anche di dipendere dallo sfondo del desktop: prima era il velo
composto sul fondale, cioe' variabile col parato.

#### Scenario: i vuoti su Windows
- **GIVEN** il guscio con la classe `windows-acrylic`
- **WHEN** si accende il fluttuante
- **THEN** ogni superficie fluttuante SHALL dipingere un colore OPACO
- **AND** il guscio SHALL restare nudo, cosi' fra due schede non c'e' niente da sfocare

### Requirement: LAYOUT-33 — Il riepilogo di una cartella si vede solo mentre la cartella è CHIUSA

Una riga di progetto in colonna, e una tab di progetto nella barra, SHALL
mostrare il glifo di caricamento aggregato e il tempo vivo del turno più vecchio
SOLO mentre i figli non sono a schermo: accordion chiuso per la riga, tab non
selezionata per la barra.

Non è una preferenza estetica: aperta la cartella, ogni figlio che lavora disegna
il PROPRIO anello e il proprio orologio una riga più sotto, e il riepilogo del
padre ripete la stessa cosa un rientro più su. I due segni sono
indistinguibili a colpo d'occhio, e chi guarda non sa più se sono due lavori o
uno solo. Chiusa, invece, il riepilogo è l'unica cosa che possa parlare per loro.

Il glifo SHALL essere lo stesso delle righe al lavoro, con `[data-loader-state="working"]`:
una barra che si riempie prometterebbe una fine che un turno non sa dare. Accanto SHALL
esserci da quanto dura il turno, senza «fa»: quella parola è del tempo dell'ultima
attività, che la riga dice solo quando è ferma (LAYOUT-47).

#### Scenario: cartella chiusa, un figlio che lavora
- **GIVEN** un progetto con una chat in streaming e l'accordion CHIUSO
- **THEN** la riga del progetto SHALL portare `[data-loader-state="working"]`
- **AND** SHALL portare il tempo vivo del turno più vecchio
- **AND** nessuna riga figlia SHALL essere a schermo a ripeterli

#### Scenario: si apre l'accordion
- **GIVEN** lo stesso progetto con l'accordion APERTO
- **THEN** la riga del progetto NON SHALL portare né glifo né tempo
- **AND** la riga del figlio SHALL portare il suo

#### Scenario: si richiude
- **GIVEN** l'accordion richiuso mentre il turno è ancora vivo
- **THEN** glifo e tempo SHALL tornare sulla riga del progetto

#### Scenario: la tab del progetto
- **GIVEN** una tab di progetto SELEZIONATA con un figlio che lavora
- **THEN** la tab NON SHALL portare il glifo aggregato
- **WHEN** si seleziona un'altra tab
- **THEN** la tab del progetto SHALL portarlo

### Requirement: LAYOUT-PRED-01 — «Quante colonne» ha UN predicato solo, e vale 768px

Ogni superficie che sceglie il proprio ramo in base a QUANTE COLONNE stanno
sullo schermo SHALL leggere lo stesso predicato: `innerWidth < 768`. Non è una
preferenza di stile, è l'unico modo perché due metà della stessa decisione
possano essere coerenti.

Ne esisteva un secondo — «schermo piccolo» come `<768 || (touch && <1024)` — e
nella fascia 768-1023 col dito i due si contraddicevano. La contraddizione NON
era estetica: la fila di comandi in fondo si accendeva col predicato touch
mentre l'interruttore che essa contiene (board ⇄ lista) si calcolava con quello
di layout, che lì è falso. Il tasto prendeva SEMPRE il ramo «apri la board e
chiudi la colonna»: non tornava mai indietro, e ogni pressione chiudeva il
cassetto. Un interruttore di sola andata è un interruttore rotto, e nasce dal
fatto che i suoi due capi guardavano due schermi diversi.

Quindi: la fila in fondo NON SHALL esistere dove la shell disegna il layout
desktop, e dove esiste il suo interruttore SHALL fare andata E ritorno.

E i comandi che governano gli split — «Dividi a destra», «Dividi in basso»,
«Reimposta pannelli» — SHALL essere offerti ESATTAMENTE dove gli split si
disegnano. La regola «un comando compare dove ha effetto» taglia in entrambi i
versi: nasconderlo dove non fa niente è igiene, nasconderlo dove FUNZIONA è
togliere la funzione. Su un tablet in verticale (834x1194) la griglia montava
l'albero degli split coi suoi divisori mentre le tre voci sparivano dal menu
della tab, dal menu «Topics» e dalla palette: gli split c'erano e non li si
poteva più governare da nessuna parte.

#### Scenario: un telefono in orizzontale, che è largo come un desktop stretto
- **GIVEN** un contesto touch a 844x390, dove la shell disegna il layout desktop
- **THEN** la fila di comandi in fondo NON SHALL essere a schermo
- **AND** in alternativa, se c'è, due pressioni sull'interruttore SHALL riportare
  a schermo la lista dei topic

#### Scenario: un tablet in verticale, dove gli split esistono davvero
- **GIVEN** un contesto touch a 834x1194 con più di una cella affiancata
- **THEN** il menu della tab SHALL offrire «Dividi a destra»

### Requirement: TABSLOT-01 — Il nome di una tab non sparisce e non si sposta

Una tab della barra SHALL avere tre zone, in quest'ordine: l'icona, il nome, lo
slot. L'icona e lo slot SHALL avere una larghezza fissa. Il nome SHALL prendere
lo spazio che resta, e SHALL mai scendere sotto i 56 px. A riposo nessun altro
elemento SHALL stare fra il nome e lo slot.

Lo slot SHALL crescere solo per i numeri di una Board e per la pastiglia delle
domande (OPENQ-11), che stanno dentro lo slot, prima del segnale: il bordo
sinistro del nome resta dov'era, e il nome cede solo la coda.

Un cambio di stato SHALL NON spostare il nome: un segnale che compare, che
cambia testo o che sparisce, e il passaggio del mouse, lasciano il bordo
sinistro e la larghezza del nome dove erano. I comandi che al passaggio
compaiono in più dello slot (il menu ⋯ del browser) SHALL coprire la coda del
nome, senza stringerlo.

#### Scenario: tutti i segnali insieme
- **GIVEN** una tab di progetto con icona, attenzione, lavoro in corso, spillo e condivisione con un'organizzazione
- **THEN** il nome SHALL essere largo almeno 56 px

#### Scenario: lo stato cambia, il nome resta
- **GIVEN** una tab di chat
- **WHEN** passa da riposo a lavoro, poi ad attenzione, poi al passaggio del mouse, poi a fermata
- **THEN** il bordo sinistro e la larghezza del nome SHALL restare identici in tutti gli stati

### Requirement: TABSLOT-02 — Lo stato sta sempre a destra, in un solo slot

Lo slot SHALL essere l'ultima zona della tab, largo 20 px, allo stesso x in ogni
stato, e SHALL essere riservato anche quando è vuoto. Ogni segnale SHALL stare
dentro i suoi 20 px, anche «99+» e in qualunque font dell'interfaccia (DejaVu
Sans della CI Linux compreso); il numero esatto SHALL stare nel nome
accessibile della tab. A riposo SHALL mostrare
UN solo segnale, secondo questa precedenza:

1. pausa (un comando che Topics ha fermato): il fiocco;
2. lavoro: l'anello di caricamento; se c'è anche attenzione, l'anello SHALL
   girare attorno al numero;
3. attenzione: il numero, o il pallino quando il numero non ha senso;
4. niente.

Sulla tab di un progetto aperto (selezionata) i segnali aggregati dei figli
restano spenti, come prima: li mostra la sua barra.

#### Scenario: lo slot non si muove
- **GIVEN** una tab di chat
- **WHEN** passa da vuota a lavoro, ad attenzione, al passaggio del mouse
- **THEN** lo slot SHALL avere lo stesso x e la stessa larghezza in ogni stato

#### Scenario: un numero a tre cifre
- **GIVEN** una tab di chat con 150 messaggi da leggere
- **THEN** lo slot SHALL mostrare «99+» dentro i suoi 20 px anche nel font più largo (Verdana, DejaVu Sans), e il nome accessibile della tab SHALL dire 150

#### Scenario: lavoro e attenzione insieme
- **GIVEN** una tab di progetto chiusa con 13 cose in attesa e un figlio al lavoro
- **THEN** lo slot SHALL mostrare il 13 con l'anello attorno, e nient'altro

### Requirement: TABSLOT-03 — I segnali di contorno non costano il nome

Sulla tab SHALL NON comparire lo spillo del fissaggio, il tempo di lavoro, il
segno «ha aperto un browser» né quello del cloud: la riga di sidebar li mostra,
e il nome accessibile della tab li dice.

L'avviso di condivisione con un'organizzazione, gli errori della console di un browser e il tipo di un
browser (agente al volante, connessione assente o lenta, pagina pesante,
Chromium vero, condiviso) SHALL stare in un segno d'angolo sull'icona, largo
zero: quando un segno compare o sparisce il nome SHALL NON spostarsi. Se ne
vale più d'uno, vince l'avviso di organizzazione, poi gli errori. Su un browser gli errori SHALL vincere su qualunque
tipo, agente e pagina pesante compresi, salvo un collegamento che non è vivo
(connessione assente, in corso o lenta): senza collegamento il conto degli
errori non si muove più, e il fatto nuovo è il collegamento. Il tipo che perde
l'angolo SHALL restare detto nel nome accessibile e nel tooltip della tab.
I download di un browser SHALL stare nel suo menu ⋯.

Gli errori del segno d'angolo SHALL essere quelli della pagina mostrata: quando
la scheda arriva su un altro documento, quelli del documento di prima SHALL
uscire dal conto. Ogni conto che accende il segno SHALL avere le sue righe
nella Console del foglio della tab, col comando che le svuota; svuotate,
il segno SHALL sparire.

Un segno d'angolo SHALL NON essere un comando: sta sopra Ricarica, che occupa
l'icona. «Riprendi il controllo», finché un agente guida, SHALL essere un
comando accanto al menu ⋯, largo almeno 16 px, e la sua area SHALL NON
sovrapporsi a quella di Ricarica, del menu ⋯ né di Chiudi.

#### Scenario: la tab fissata
- **GIVEN** una tab fissata
- **THEN** SHALL NON portare lo spillo, e la sua riga fra i Fissati SHALL restare

#### Scenario: il tipo del browser va e viene
- **GIVEN** una tab browser senza tipo
- **WHEN** l'agente prende il volante, e poi lo restituisce
- **THEN** il tipo SHALL comparire sull'angolo della favicon, e il bordo sinistro e la larghezza del nome SHALL restare identici

#### Scenario: la pagina dà errori mentre l'agente guida
- **GIVEN** una tab browser con l'agente al volante
- **WHEN** la pagina scrive un errore nella console
- **THEN** l'angolo della favicon SHALL mostrare il pallino rosso degli errori, e il nome accessibile e il tooltip della tab SHALL dire che l'agente sta guidando

#### Scenario: riprendere il controllo
- **GIVEN** una tab browser con l'agente al volante, sotto il puntatore
- **THEN** «Riprendi il controllo» SHALL essere largo almeno 16 px e la sua area SHALL NON sovrapporsi a Ricarica, al menu ⋯ né a Chiudi

#### Scenario: la scheda cambia pagina dopo un errore
- **GIVEN** una tab browser condivisa col pallino rosso per un errore della pagina
- **WHEN** la scheda arriva su un'altra pagina
- **THEN** il pallino e il segno rosso del menu ⋯ SHALL sparire

#### Scenario: le righe dietro al pallino
- **GIVEN** una tab browser condivisa col pallino rosso per un errore della pagina
- **WHEN** l'utente apre il foglio dal menu ⋯
- **THEN** la Console SHALL elencare quell'errore, e svuotarla SHALL spegnere il pallino

#### Scenario: la connessione cade su una pagina con errori
- **GIVEN** una tab browser condivisa col pallino rosso per un errore della pagina
- **WHEN** la connessione col server cade
- **THEN** l'angolo della favicon SHALL mostrare la connessione persa al posto del pallino

### Requirement: DNDSPLIT-04 — La tabella dei casi vale anche al SECONDO livello, e li' l'anteprima disegna cio' che nascera'

I dodici casi di DNDSPLIT-01 puntano tutti una pane di primo livello. Il momento
in cui il sistema si rompe e' quello DOPO il primo split: la colonna e' gia'
divisa in verticale, e si prova a dividerla ancora. Ogni riga della tabella
SHALL valere anche quando il bersaglio e' una pane ANNIDATA (un membro della
pila verticale di una colonna) o il primario di una colonna che una pila ce
l'ha gia'.

Il modello persistito ha due livelli: una riga ha colonne, una colonna puo'
avere una pila, e uno slot della pila contiene UNA pane. Uno split orizzontale
dentro uno slot non e' rappresentabile, e non lo si finge. La fascia
sinistra/destra su un bersaglio annidato SHALL quindi produrre la colonna
accanto alla colonna OSPITE, e l'anteprima SHALL disegnare il contorno di
QUELLA colonna, non la meta' dello slot puntato. Il gesto resta offerto in ogni
direzione e su ogni pane; cio' che cambia e' che la promessa e' vera prima del
rilascio, invece di essere smentita dopo.

La fascia alta/bassa su un bersaglio annidato SHALL invece inserire lo slot
ADIACENTE al membro puntato, dentro la sua pila, e SHALL dividere l'altezza del
SOLO slot puntato: gli altri slot della pila SHALL conservare l'altezza che
qualcuno ha dato loro trascinando un divisore.

#### Scenario: la fascia laterale di una pane impilata promette la colonna
- **GIVEN** una colonna divisa in verticale in due pane
- **WHEN** una scheda passa sulla fascia destra della pane di sotto
- **THEN** l'anteprima SHALL coprire l'altezza dell'intera colonna ospite
- **AND** il rilascio SHALL produrre esattamente quella colonna, sull'asse `row`

#### Scenario: impilare non ridimensiona i fratelli
- **GIVEN** una colonna di due pane, la seconda ridotta a un quinto dell'altezza
- **WHEN** una terza pane viene impilata sotto la prima
- **THEN** le altezze SHALL nascere dalla divisione del SOLO slot puntato, e lo
  slot non toccato SHALL conservare il suo quinto

### Requirement: DNDSPLIT-05 — Lo stesso gesto, lo stesso layout, da qualunque parte venga la scheda

Il bordo alto/basso del corpo di una cella SHALL impilare sulla SOLA colonna
puntata, quale che sia la provenienza della scheda. Nella superficie autonoma
una scheda che viveva gia' in una cella propria veniva dirottata sul percorso
«cella intera», dove lo stesso bordo costruiva una riga a TUTTA LARGHEZZA:
stesso puntatore, stessa anteprima, due alberi diversi a seconda di una storia
che chi trascina non vede. La riga a tutta larghezza SHALL restare l'intento
delle sole strisce di contenitore e della banda fra due righe.

#### Scenario: due provenienze, un solo albero
- **GIVEN** due schede identiche, una nel gruppo principale e una gia' in una
  cella propria
- **WHEN** ciascuna viene rilasciata sul bordo inferiore della stessa cella
- **THEN** l'albero risultante SHALL essere lo stesso: una pila di colonna, non
  una riga nuova

### Requirement: DNDSPLIT-06 — Un bersaglio che non cambierebbe niente non si accende

Ogni superficie di rilascio SHALL consultare, nel `dragover`, la stessa
condizione che il `drop` applichera'. Tre bersagli la violavano: il centro del
PROPRIO gruppo (fusione gia' avvenuta), la banda fra due righe quando il
rilascio ridisegnerebbe lo stesso albero, e il bordo della cella di una scheda
sola rilasciata su se stessa. In tutti e tre l'anteprima si accendeva e il
rilascio non faceva niente.

La banda fra due righe NON SHALL sovrapporsi alla barra delle schede della riga
sottostante: e' la stessa protezione che le strisce agli estremi hanno gia'.

Lo stato «quale pane e' in volo», che le anteprime interrogano per rispondere a
queste domande, SHALL essere dimenticato sia su `dragend` sia su `drop`: il
`dragend` non arriva quando il gestore del rilascio smonta la sorgente, e da li'
in poi il gesto successivo leggerebbe una pane che non vola piu'.

I tetti di sicurezza contro la fuga (32 colonne per riga, 32 righe, 32 slot per
colonna) SHALL essere letti dal `dragover` e non dal solo rilascio. Al tetto il
rilascio esce senza cambiare niente: fino a ieri la fascia si accendeva lo
stesso, su tutte e quattro le direzioni, e il gesto moriva in silenzio. La
domanda «ci sta?» SHALL essere UNA funzione per superficie, interrogata dalle
due parti, e le sue tre diramazioni SHALL rispecchiare quelle del rilascio:
sinistra/destra contano le colonne della riga OSPITE (un bersaglio annidato
conta la sua, non zero), alto/basso contano gli slot della colonna puntata, e
una riga a tutta larghezza conta le righe.

#### Scenario: al tetto non si accende niente
- **GIVEN** una riga che ha gia' il massimo di colonne
- **WHEN** una scheda passa sulla fascia destra di una di quelle colonne
- **THEN** nessuna anteprima SHALL accendersi, e il rilascio SHALL non cambiare
  l'albero
- **AND** la fascia alta/bassa della stessa cella, che spende un tetto diverso,
  SHALL restare viva

#### Scenario: il centro del proprio gruppo resta spento
- **GIVEN** una scheda trascinata dal corpo della pane in cui gia' vive
- **WHEN** il puntatore sta nel riquadro centrale di quella pane
- **THEN** nessuna campitura di fusione SHALL accendersi

#### Scenario: la banda di gap lascia stare la barra sotto
- **GIVEN** due righe, e il puntatore sulla barra delle schede della seconda
- **WHEN** una scheda viene rilasciata li'
- **THEN** SHALL entrare in quella barra, e nessuna riga nuova SHALL nascere

### Requirement: DNDSPLIT-07 — Il corpo di una pane non si prende il gesto di una scheda

Il trascinamento di una scheda appartiene alle zone di rilascio del layout che
la ospita. Cio' che la pane disegna al suo interno (la lista dei messaggi di una
chat, l'albero dei file, un editor, una pagina) NON SHALL dichiararsi bersaglio
di un trascinamento che l'app stessa ha iniziato, NON SHALL accendere una sua
campitura, e NON SHALL fermarne la propagazione: le fasce di split della pane
SHALL restare vive su tutto il corpo, qualunque figlio stia sotto il puntatore.
Le zone interne di una pane SHALL restare riservate a cio' che arriva da fuori
(file dal Finder, testo) e ai trascinamenti propri di quella pane.

Il riquadro da cui si calcolano sinistra/destra/alto/basso SHALL essere quello
del corpo della pane, non quello del figlio attraversato. Passare da un figlio
all'altro dentro lo stesso corpo NON SHALL spegnere l'anteprima: WebKit emette
`dragleave` senza `relatedTarget`, e li' SHALL decidere la posizione del
puntatore, non l'assenza di un nome.

#### Scenario: una scheda di progetto sopra una chat
- **GIVEN** un progetto con due gruppi, uno dei quali mostra una chat
- **WHEN** una scheda dell'altro gruppo passa sulla lista dei messaggi
- **THEN** la cornice «rilascia qui i file» NON SHALL accendersi
- **AND** la fascia della direzione puntata SHALL accendersi, e il rilascio
  SHALL produrre lo split che promette

#### Scenario: una scheda di progetto sopra l'albero dei file
- **GIVEN** la pane dei file aperta in un gruppo del progetto
- **WHEN** una scheda passa sopra una cartella e viene rilasciata
- **THEN** la cartella NON SHALL evidenziarsi come destinazione, e il rilascio
  SHALL arrivare al layout

#### Scenario: attraversare i figli non spegne l'anteprima
- **GIVEN** una fascia di split accesa sul corpo di una pane
- **WHEN** il puntatore passa su un figlio di quel corpo e il `dragleave` arriva
  senza `relatedTarget`
- **THEN** l'anteprima SHALL restare accesa finche' il puntatore e' dentro il
  riquadro del corpo

#### Scenario: la lista del telefono passa sotto la riga in alto e sotto i tasti
- **GIVEN** un telefono con piu' tab di quante ne stiano sullo schermo
- **WHEN** si guarda la colonna a riposo e poi scorsa fino in fondo
- **THEN** lo scroller SHALL arrivare al bordo basso dello schermo, la prima riga
  SHALL partire sotto la riga in alto e l'ultima SHALL finire sopra i tasti
- **AND** scorrendo, le righe SHALL passare sotto la riga in alto e sotto i tasti
  invece di restare tagliate sul bordo della fila (`mobile-list-under-chrome.spec.ts`)

#### Scenario: board, profilo e dashboard del telefono passano sotto la fila dei tasti
- **GIVEN** un telefono con la board (o il profilo, o la dashboard) a schermo intero
- **WHEN** si guarda la lista a riposo e poi scorsa fino in fondo
- **THEN** la radice dell'app NON SHALL riservare la banda dei tasti (`--mobile-band-own-h`
  la rende alla pane), lo scroller SHALL arrivare al bordo basso dello schermo e l'ultimo
  elemento SHALL finire sopra i tasti, con una scatola in coda allo scroller e non un padding
- **AND** il composer della board e quello di un task aperto SHALL stare tutti sopra i tasti
- **AND** la chat (un topic a schermo intero, non una finestra progetto) SHALL fare lo stesso: il
  trascritto arriva al bordo basso, la banda entra in coda al blocco del composer come scatola
  (non padding), quindi il composer resta intero sopra i tasti e l'ultimo messaggio sopra il
  composer; con la tastiera aperta la banda vale 0 e il composer sta sul bordo della tastiera
  (`mobile-screens-under-chrome.spec.ts`, MOBILE-SCREEN-01/01b)

#### Scenario: la banda «Utilizzo Claude» e' vetro, e le liste le passano sotto
- **GIVEN** un telefono con l'avviso «Utilizzo Claude» (o limite raggiunto) in vista sopra la fila
- **WHEN** si scorre la lista delle tab, o la board, il profilo, la dashboard
- **THEN** la banda SHALL avere un fondo traslucido (tinta del chrome al 72%) con sfocatura, e
  NON un fondo pieno; lo scroller SHALL arrivare al bordo basso dello schermo e a fine corsa l'ultima
  riga SHALL stare intera sopra la banda (`--mobile-transport-h` entra nello spaziatore dello scroller
  insieme a `--mobile-chrome-h`) (`mobile-bottom-bar-geometry.spec.ts`, MOBILE-GEOM-04)

#### Scenario: la fila in basso ha cinque tasti uguali con l'icona al centro
- **GIVEN** un iPhone con home indicator (fascia 34) e angoli tondi (raggio 55)
- **WHEN** si misurano i cinque tasti della fila
- **THEN** tutti SHALL avere la stessa altezza e il bordo basso sul vetro (nessuno alzato dall'arco);
  il centro del glifo SHALL coincidere col centro del tasto su entrambi gli assi (±1px), primo e
  ultimo compresi; l'angolo basso esterno del primo e dell'ultimo SHALL avere il raggio dello
  schermo, quelli in mezzo il raggio standard; la parola SHALL pendere sotto il glifo senza spostarlo
  (`mobile-bottom-bar-geometry.spec.ts`, MOBILE-GEOM-01/02/03)

#### Scenario: i glifi della fila sono un set solo, centrati sull'inchiostro
- **GIVEN** la fila in basso su un iPhone 402x874
- **WHEN** si misura l'INCHIOSTRO di ogni glifo (geometria dell'SVG piu' il tratto, o il disco della faccia)
- **THEN** il centro dell'inchiostro SHALL coincidere col centro del tasto su entrambi gli assi (±0,5px);
  le cinque parole SHALL avere la stessa baseline (±0,5px); i glifi a tratto SHALL avere tutti lo stesso
  spessore e ogni inchiostro SHALL riempire lo stesso quadrato (18-20,5 di lato), per questo la board, la
  matita e il profilo usano la forma in riquadro o in cerchio (`BAR_GLYPH`)
- **AND** tutti e cinque i tasti SHALL portare la parola: la fila ha una porta che cambia faccia
  (Task/Tab) e un glifo solo non lo dice, come nelle tab bar di iOS che etichettano sempre
- **AND** il tasto davanti SHALL tingere glifo e parola dello stesso accento, gli altri restano nel
  colore del testo (baseline `tests/visual/screens.spec.ts`)

#### Scenario: la PWA va sotto l'home indicator, la barra di stato resta opaca
- **GIVEN** la app aperta da iPhone in modalita' standalone
- **THEN** la pagina SHALL dichiarare `viewport-fit=cover` e `apple-mobile-web-app-status-bar-style:
  black` (NON `black-translucent`: in standalone accorcia il viewport in basso della fascia in alto,
  visto su iPhone l'08/06); le liste, la banda in basso e la fila dei tasti SHALL estendersi sotto la
  safe area in basso con `env(safe-area-inset-bottom)` e il fondo SHALL essere la tinta del chrome
  senza fasce vuote (MOBILE-GEOM-05)
- **AND** passare anche sotto la barra di stato richiede `black-translucent`, e SHALL essere deciso
  solo dopo aver misurato `innerHeight` contro `screen.height` in standalone su un iPhone vero

### Requirement: LIST-PAGE-01 — Una lista che cresce in basso carica la pagina dopo da sola

Le liste che mostrano una pagina alla volta — la colonna della board, lo storico
delle notifiche, lo storico dei commit, le sessioni da riprendere — SHALL caricare
la pagina successiva da sole quando la loro riga «mostra altri» entra in vista (con
240 px di anticipo dentro il contenitore che scorre), senza click. Una richiesta
alla volta; una riga ancora in vista dopo una pagina arrivata SHALL chiedere di
nuovo solo se quella pagina ha aggiunto righe: una pagina fallita o vuota aspetta
che chi legge esca e rientri, invece di interrogare il server in un ciclo
(`client/src/lib/loadOnReach.ts`). Ogni cambio del numero di righe, anche una riga
arrivata mentre una pagina è in viaggio, SHALL far guardare di nuovo la riga prima di
chiedere; e il contenitore guardato SHALL essere quello che la scorre in quel momento,
anche dopo un cambio di disposizione, verificato a ogni risposta e a ogni cambio: il cambio
sposta lo scorrimento e non la riga, il contenitore di prima può non dire più niente o
tenerla vicina per sempre, e tornando alla griglia nessun osservatore risponde. In vista
vuol dire anche a schermo: una colonna
fuori dalla board che scorre di lato NON SHALL caricare, nemmeno quando la sua riga
sta dentro la colonna stessa (una finestra alta). Mentre una card della board viene trascinata la
colonna NON SHALL crescere sotto il puntatore. La riga SHALL restare un bottone,
per la tastiera e per un browser senza IntersectionObserver.

#### Scenario: la riga entra in vista e la pagina arriva
- **GIVEN** una lista con più righe di una pagina
- **WHEN** chi legge scorre fino alla riga «mostra altri»
- **THEN** la pagina successiva è chiesta una volta, senza click

#### Scenario: una pagina che non aggiunge niente non fa un ciclo
- **GIVEN** la riga in vista e una richiesta che torna senza righe nuove
- **WHEN** la riga resta in vista
- **THEN** nessuna nuova richiesta parte finché la riga non esce e rientra in vista

#### Scenario: durante un trascinamento la colonna non cresce
- **GIVEN** una card della board in trascinamento
- **WHEN** la riga «mostra altri» di una colonna entra in vista
- **THEN** la colonna non carica niente finché il trascinamento non finisce

#### Scenario: cambiare disposizione non carica pagine da sole
- **GIVEN** la board a griglia, con la colonna Done a una pagina e il suo archivio di centinaia di card
- **WHEN** la persona passa alla disposizione a lista e non scorre
- **THEN** la colonna Done resta a una pagina
- **WHEN** la persona scorre fino alla riga «mostra altri» di Done
- **THEN** arriva una pagina sola

#### Scenario: a una finestra alta la colonna fuori schermo aspetta
- **GIVEN** la board in una finestra alta 1800 px, con la riga «mostra altri» di Done dentro la sua colonna e Done oltre il bordo destro
- **WHEN** nessuno scorre
- **THEN** la colonna Done resta a una pagina
- **WHEN** la persona porta Done a schermo
- **THEN** arriva una pagina sola

#### Scenario: a una finestra alta, da griglia a lista, conta la riga e non la cima della colonna
- **GIVEN** la board a griglia in una finestra alta 1800 px, con la riga «mostra altri» di Done vicina alla fine della sua colonna e Done oltre il bordo destro
- **WHEN** la persona passa alla lista e scorre finché solo la cima di Done è a schermo
- **THEN** la colonna Done resta a una pagina
- **WHEN** la persona scorre fino alla riga
- **THEN** arriva una pagina sola

#### Scenario: tornata da lista a griglia, la colonna carica ancora in anticipo
- **GIVEN** la board passata da griglia a lista e tornata a griglia, con Done a una pagina
- **WHEN** la persona scorre Done finché la riga «mostra altri» è 120 px sotto ciò che la colonna mostra
- **THEN** arriva una pagina sola, prima che la riga entri in vista

### Requirement: LAYOUT-42 — La barra delle tab si stringe prima di scorrere

La larghezza di una tab SHALL dipendere dallo spazio della sua barra, ed essere
ricalcolata solo quando cambiano lo spazio o il numero di tab, mai al passaggio
del puntatore. Piena: ogni tab larga quanto il suo nome (`LAYOUT-TABS-01`; sul
telefono 150 / 200 / 300 px). Compatta: i nomi si accorciano, fino a 144 px su
desktop (96 in una fila sotto i 600), e da lì la fila scorre. Sul telefono, dove i nomi non ci stanno
comunque, la fila NON SHALL scorrere finché le tab ci possono stare strette:
fino a 76 px, la attiva mai sotto 120, poi a quadratino (le non attive alte
quanto larghe, con l'icona o l'iniziale della chat sul suo colore e il segnale di
attenzione sull'angolo, o il numero delle domande accanto all'icona di un
progetto, `LAYOUT-TABS-02`; la attiva almeno 96 px col nome). Una tab sola NON
SHALL mai scorrere. Chiusa una tab col puntatore nella barra, le altre SHALL
restare ferme finché il puntatore non esce. Il nome intero SHALL stare nel
tooltip e nell'`aria-label` di ogni tab.

#### Scenario: un gruppo stretto tiene i nomi delle sue tab

- **GIVEN** un gruppo con sei tab largo 340 px, su desktop
- **WHEN** la barra si ridisegna
- **THEN** ogni tab ha l'inizio del suo nome scritto, se ne vedono almeno tre, la attiva è in vista e la fila scorre

#### Scenario: un nome lungo con mezza barra vuota

- **GIVEN** una barra larga con una sola tab, dal nome più lungo di 150 px
- **WHEN** la barra si disegna
- **THEN** il nome si legge intero dal primo fotogramma, fino al tetto di 480 px

### Requirement: TAB-ANTEPRIMA-01 — Aprire una chat in un progetto riusa la tab provvisoria, e le chat degli agenti non aprono tab

Una chat aperta in anteprima dentro una finestra di progetto (clic dalla barra
laterale, «apri la sessione» di una card) SHALL prendere il posto della chat
provvisoria del gruppo invece di aggiungere una tab; la tab provvisoria SHALL
avere il nome in corsivo e diventare fissa con un clic o un tasto dentro la
chat, un messaggio o il doppio clic sulla tab. ⌘-clic SHALL aprirla fissa. Una
chat nata da un agente (sottoagente, figlia di una radice di Jarvis, card
dispatchata) NON SHALL aprire tab: resta nella barra laterale, negli Agenti e
sulla board.

#### Scenario: due aperture, una tab

- **GIVEN** una finestra di progetto senza chat provvisorie
- **WHEN** si apre in anteprima la chat A e poi la chat B
- **THEN** la barra ha una sola tab in più, B, in corsivo, e A non c'è più
- **AND** dopo un clic dentro B, aprire C aggiunge una tab e B resta
- **AND** una chat creata da un agente nel progetto non compare nella barra

### Requirement: LAYOUT-34 — «Ingrandisci» ha tre inneschi, e nessuno dei tre ruba un gesto gia' assegnato

Una conversazione SHALL poter riempire la superficie di tiling con un gesto, e
tornare indietro con lo stesso gesto. Gli inneschi SHALL essere tre: la voce
«Ingrandisci» / «Riduci» nel menu contestuale della tab (nella sezione degli
split, dietro lo stesso cancello di «Dividi a destra»), ⌘E, e il bottone nella
testata di una cella divisa con le tab di lato (`SPLIT-03`). La barra delle tab
in alto NON SHALL avere un bottone: un'icona permanente su ogni barra e' chrome
che si paga per sempre per un gesto che si impara una volta. I tre inneschi GEMELLI che ingrandiscono la sola cella,
col modificatore, stanno in LAYOUT-40: sono lo stesso comando con un ambito piu'
piccolo, non un secondo comando.

Il doppio clic sulla linguetta NON SHALL ingrandire: fissa un'anteprima e apre
il nome (`LAYOUT-TITLE-03`, 23/12). Una pane bozza NON SHALL essere ingrandibile.

Su una tab NON attiva il gesto fa DUE cose, e vanno dichiarate entrambe perche'
una prova che ne veda una sola e' verde per la ragione sbagliata: il primo dei
due clic attiva la pane e azzera il badge delle notifiche, e solo dopo la cella
si ingrandisce.

Il predicato di disponibilita' SHALL essere strutturale e valutato su CELLE, non
su pane, cosi' una chat che condivide la cella con la propria browser resta
ingrandibile. Ma il metro NON SHALL essere il set derivato: SHALL essere la CELLA
DELL'ANCORA, cioe' «esiste almeno una cella viva fuori dalla cella che ospita la
tab». Col metro sul set derivato il comando sparirebbe proprio dove serve di piu':
una chat con due browser e il terminale di un sotto-agente in una griglia a quattro
celle copre gia' tutto, e la funzione si spegnerebbe da sola nel suo caso migliore.

Quando il set derivato copre gia' tutte le celle vive il comando NON SHALL
sparire: DEGRADA. ⌘E e la voce «Ingrandisci» fanno allora
quello che farebbe il modificatore di LAYOUT-40, cioe' ingrandiscono la sola cella
dell'ancora. L'innesco non e' mai un no-op silenzioso: o restringe la superficie a
qualcosa di piu' piccolo di quello che si vede adesso, o non c'e' proprio niente da
restringere, e allora il comando non compare.

Le due voci di menu di LAYOUT-40 SHALL restare ENTRAMBE offerte ogni volta che il
comando esiste, caso degradato compreso, dove fanno la stessa identica cosa.
Farne sparire una proprio li' rimetterebbe il contenuto del menu a dipendere dal
set derivato, cioe' dall'unico insieme che nessuna banda mostra: e' il difetto che
la degradazione toglie, rimesso dentro in piccolo.

Resta un caso solo in cui non si offre, ed e' quello in cui non esiste nessuna
cella da togliere: una superficie a cella sola. Li' il comando NON SHALL essere
offerto in nessuno dei suoi inneschi, col modificatore o senza. «Non offerto» NON
tocca il doppio clic, che non e' dello zoom e fa la stessa cosa ovunque.

Sotto i 768px il comando NON SHALL esistere: li' una cella sola e' gia' la vista
di default, e il ramo desktop non viene nemmeno reso. Il predicato e' lo stesso
di LAYOUT-PRED-01.

#### Scenario: il doppio clic fissa e rinomina, non ingrandisce
- **GIVEN** una tab in ANTEPRIMA
- **WHEN** si fa doppio clic sulla sua linguetta
- **THEN** la tab SHALL essere fissata e il suo nome SHALL aprirsi per scriverci
- **AND** NON SHALL ingrandirsi, ne' lei ne' una tab gia' fissata

#### Scenario: ⌘E su una tab
- **GIVEN** una tab non-bozza davanti in un layout a piu' celle
- **WHEN** si preme ⌘E
- **THEN** la cella che la ospita SHALL riempire la superficie meno la cornice
- **AND** ripetendo il gesto SHALL tornare la griglia di prima

#### Scenario: una BOZZA non e' un'anteprima
- **GIVEN** una tab bozza, aperta permanente, con `preview` falso
- **WHEN** si fa doppio clic sulla sua linguetta
- **THEN** NON SHALL ingrandirsi, e il testo nel campo SHALL restare

#### Scenario: una tab di un'ALTRA cella
- **GIVEN** il fuoco su una cella diversa e un badge non letto sulla tab bersaglio
- **WHEN** si clicca quella linguetta e si preme ⌘E
- **THEN** la pane SHALL diventare attiva
- **AND** il badge SHALL sparire
- **AND** solo dopo la sua cella SHALL ingrandirsi

#### Scenario: il gesto non si offre solo quando non c'e' niente da togliere
- **GIVEN** una superficie a cella sola
- **THEN** ne' «Ingrandisci» ne' «Ingrandisci solo questa» SHALL comparire nel menu della tab
- **AND** ⌘E e ⌥⌘E NON SHALL ingrandire niente: la superficie SHALL restare senza cornice

#### Scenario: il set copre gia' tutte le celle vive, e il gesto DEGRADA
- **GIVEN** una griglia a quattro celle vive dove una chat, le sue due browser e il terminale di un suo sotto-agente le occupano tutte
- **THEN** la voce «Ingrandisci» SHALL comparire nel menu della tab della chat
- **AND** accanto a lei SHALL comparire anche «Ingrandisci solo questa», che qui fa la stessa cosa
- **WHEN** si preme ⌘E su quella tab
- **THEN** SHALL restare visibile la SOLA cella che ospita la chat
- **AND** SHALL sparire le altre tre
- **AND** ripetendo il gesto SHALL tornare la griglia di prima

#### Scenario: sotto i 768px
- **GIVEN** una finestra sotto la soglia delle colonne
- **THEN** il comando NON SHALL esistere in nessuno dei suoi inneschi, col modificatore o senza

### Requirement: LAYOUT-35 — Ingrandire cambia i PESI, non la forma dell'albero

L'ingrandimento SHALL essere ottenuto portando a peso zero e a `display:none` le
celle che non ospitano il set, lasciando che la cella superstite riempia la
superficie. NON SHALL usare un portale, `position: fixed`, `role="dialog"`, ne'
spostare nodi nell'albero React. L'albero delle righe, dei gruppi, delle pile e
dei pesi persistiti NON SHALL essere toccato: nessuna riconciliazione, nessuna
scrittura di persistenza, nessun tombstone.

Ne consegue l'invariante che va provato per primo: **entrare e uscire dallo zoom
NON SHALL rimontare nulla**. Un terminale non perde il suo PTY, una pagina non si
ricarica, una bozza non si svuota.

Le celle fuori zoom SHALL ricevere tre segnali e non uno: peso zero (cosi' il
divisore adiacente sparisce da solo), `display:none` sul wrapper di cella (cosi'
al ritorno scatta il ripristino dell'ancora di lettura della chat, che e' legato
al passaggio di `clientHeight` da 0 a un'altezza, e cosi' quelle celle escono da
tab-order e dall'albero di accessibilita'), e l'assenza di box propagata alle
pane che contengono (cosi' un xterm a viewport zero smette di misurare).

Nella griglia fuori dai progetti l'ingrandimento ha una cornice; dentro un
progetto no (LAYOUT-52). La cornice SHALL avere una misura dichiarata, non «un po' di margine»:
`--pane-zoom-inset`, mai sotto i 20px, ed e' il numero che una prova legge invece
di scegliere un punto a occhio. La banda SHALL avere un fondo dipinto, uguale con
i pannelli fluttuanti accesi e spenti; e la card ingrandita SHALL avere spigoli
quadri, perche' la maschera nativa non arrotonda nessun angolo che non sia a filo
finestra e una card tonda mostrerebbe una pagina squadrata dentro l'angolo.

Il velo SHALL essere l'unico elemento che copre la banda, SHALL essere fuori dal
percorso di tabulazione e nascosto all'albero di accessibilita', e SHALL portare
i propri attributi di NON-trascinamento: la prima banda in alto occupa il posto
che a riposo e' barra del titolo, e senza quegli attributi il «clic fuori»
diventerebbe un trascinamento della finestra.

Nessuna geometria SHALL essere animata. La sola opacita' del velo puo' esserlo, e
NON SHALL esserlo per chi ha chiesto meno movimento.

Mentre lo zoom e' attivo i divisori NON SHALL essere maniglie: ridimensionare
committerebbe pesi calcolati contro una banda che nel modello include anche le
celle a peso zero. E qualunque comando che RIORGANIZZI la griglia (dividere,
reimpostare, disporre, annullare un cambio di layout, iniziare a trascinare una
tab) SHALL uscire dallo zoom prima di applicarsi, cosi' la griglia che si vede e'
sempre quella su cui il comando agisce.

La cella ingrandita NON SHALL riservare lo spazio delle pastiglie native ne'
cambiare l'altezza della propria barra: non e' a filo finestra, le luci di sistema
stanno sopra la cornice, che in alto SHALL essere alta quanto la riga del titolo su cui
le luci sono centrate, mai quanto la loro larghezza. Il comando per riaprire la colonna SHALL vivere dentro
la cornice, cosi' resta raggiungibile anche ingrandendo una cella che non e'
quella in alto a sinistra.

#### Scenario: le celle fuori zoom non si rimontano
- **GIVEN** un terminale con un marcatore scritto, e una chat con una bozza nel campo, in una cella diversa
- **WHEN** si entra e si esce dallo zoom
- **THEN** l'elenco delle foglie e dei gusci di pane SHALL essere identico a prima
- **AND** il marcatore SHALL essere ancora leggibile e la bozza ancora nel campo
- **AND** i divisori SHALL essere tanti quanti prima

#### Scenario: uscita dalla cornice
- **GIVEN** lo zoom attivo e la misura dichiarata della cornice
- **WHEN** si clicca a meta' della banda
- **THEN** lo zoom SHALL chiudersi
- **AND** quel clic NON SHALL raggiungere la griglia sotto

#### Scenario: la cornice non trascina la finestra
- **GIVEN** lo zoom attivo su desktop
- **WHEN** si preme e si trascina sulla banda superiore
- **THEN** la finestra NON SHALL muoversi
- **AND** nessun elemento della cornice SHALL restare senza il proprio attributo di zona di trascinamento

#### Scenario: le celle collassate escono dalla tastiera
- **GIVEN** lo zoom attivo
- **WHEN** si tabula dall'inizio della superficie
- **THEN** nessun elemento delle celle fuori zoom SHALL ricevere il fuoco

#### Scenario: chi ha chiesto meno movimento
- **GIVEN** la preferenza di movimento ridotto
- **WHEN** si entra nello zoom
- **THEN** nulla SHALL essere animato

#### Scenario: geometria e trascinamento durante lo zoom
- **GIVEN** lo zoom attivo
- **WHEN** si prova a trascinare un divisore
- **THEN** la geometria NON SHALL cambiare, e uscendo lo zoom la griglia SHALL essere quella di prima
- **WHEN** invece si inizia a trascinare una tab, o si sceglie «Dividi», «Reimposta pannelli» o «Disponi»
- **THEN** lo zoom SHALL chiudersi PRIMA che il comando si applichi

#### Scenario: il comando per riaprire la colonna resta raggiungibile
- **GIVEN** la colonna chiusa e una cella che non e' quella in alto a sinistra
- **WHEN** la si ingrandisce
- **THEN** il comando di riapertura SHALL essere visibile dentro la cornice
- **AND** la cella ingrandita NON SHALL riservare lo spazio delle pastiglie native

#### Scenario: pannelli fluttuanti accesi
- **GIVEN** la modalita' fluttuante
- **WHEN** si ingrandisce
- **THEN** la cornice SHALL avere la larghezza dichiarata e un fondo dipinto, non un buco sul materiale nativo
- **AND** gli angoli della card SHALL essere quadri, come con il fluttuante spento

### Requirement: LAYOUT-36 — Si ingrandisce una CONVERSAZIONE, non una cella

L'ambito dell'ingrandimento SHALL essere la conversazione ancorata piu' le tab
che quella conversazione ha aperto: le pane browser che portano il suo contesto,
e i terminali dei suoi sotto-agenti. Ingrandire la sola cella lascerebbe fuori
proprio la meta' che l'agente ha appena prodotto, visto che l'auto-split manda la
browser in un gruppo accanto alla chat.

L'insieme SHALL essere derivato da identita' che gia' esistono e sono durevoli:
l'uguaglianza fra l'id della pane browser e il contesto della topic, il contesto
registrato sulla topic, e la sessione padre dei terminali. NON SHALL essere
introdotto nessun campo nuovo sulla pane: uscirebbe dallo snapshot e rientrerebbe
cancellato dalla whitelist di sanificazione, che e' un'asimmetria gia' pagata due
volte in questo repo.

Se la tab ancorata non e' una chat, l'ancora SHALL essere quella pane sola: il
maximize classico e' il caso degenere, non una funzione a parte.

L'insieme SHALL essere VIVO, ricalcolato a ogni render: una tab che l'agente apre
mentre si guarda entra da sola, che e' precisamente il momento in cui uno
snapshot congelato mentirebbe.

Il registro delle aperture che vive solo nella sessione della finestra SHALL
entrare in UNIONE e mai in sottrazione: dopo un riavvio dell'app l'insieme puo'
essere piu' piccolo, e il caso piu' piccolo e' comunque lo zoom della sola cella,
che e' una risposta sensata. Il prezzo va dichiarato qui perche' l'utente non ha
modo di vederlo: non esiste nessuna banda che elenchi le pane del set.

Una pane NUOVA non SHALL mai nascere invisibile. E' la regola, ed e' una sola:
copre tutte le vie di apertura, il «+», ⌘T, ⌘N, ⇧⌘T e il `browser:force-open` del
server, comprese quelle che non toccano il fuoco, perche' si misura sulle pane
COMPARSE e non su chi ha il fuoco. L'uscita ne discende, e ne discende con un «se
e solo se»: lo zoom SHALL chiudersi quando, e soltanto quando, accogliere la pane
nuova la lascerebbe dentro una cella collassata.

La prima stesura diceva «aprire una pane NUOVA che non appartiene al set SHALL
far uscire dallo zoom», ed era piu' larga dello scopo che protegge. Non
appartenere al set e cadere in una cella collassata non sono la stessa
condizione, e la regola vive sulla seconda: una bozza aperta con ⌘T non
appartiene a nessun set e nasce nella cella a fuoco, che a zoom attivo E' quella
ingrandita, quindi e' gia' visibile. Farla uscire sarebbe un'uscita gratuita, che
getta via il layout rivelato senza che nessuno ci guadagni. Si guarda quindi la
CELLA in cui la pane nuova atterra, mai la sua appartenenza al set. Le due
letture coincidono ovunque la pane nuova cada fuori dalla cella ingrandita
(⇧⌘T la rimette nella cella da cui era uscita, un `browser:force-open` la porta
nella propria) e si separano nel solo caso in cui nasce dentro di essa.

Lo zoom RIVELA, non riorganizza. Se due pane del set stanno nella stessa cella si
vede una cella con due tab, e i vicini di pila di una cella ingrandita vengono
con lei anche se non sono del set: spostare una pane fra celle sarebbe un cambio
di genitore React, cioe' un remount, cioe' PTY resettata e pagina ricaricata.

#### Scenario: la conversazione porta con se' cio' che ha aperto
- **GIVEN** una chat che ha fatto aprire all'agente una pane browser in una cella accanto
- **WHEN** si ingrandisce la chat
- **THEN** SHALL restare visibili la cella della chat e quella della browser
- **AND** SHALL sparire tutte le altre

#### Scenario: una tab che nasce mentre si guarda
- **GIVEN** lo zoom attivo su una conversazione
- **WHEN** l'agente apre una nuova browser per quella conversazione
- **THEN** la sua cella SHALL comparire dentro lo zoom
- **AND** lo zoom NON SHALL chiudersi

#### Scenario: una pane nuova che atterrerebbe in una cella collassata
- **GIVEN** lo zoom attivo
- **WHEN** si apre una pane nuova che, per la via da cui arriva, atterra in una cella fuori dal set
- **THEN** lo zoom SHALL chiudersi
- **AND** in nessun caso la pane nuova SHALL restare dentro una cella collassata

#### Scenario: una pane nuova che nasce DENTRO la cella ingrandita
- **GIVEN** lo zoom attivo su una conversazione
- **WHEN** si apre una bozza con ⌘T, che nasce nella cella a fuoco, cioe' quella ingrandita
- **THEN** lo zoom NON SHALL chiudersi
- **AND** la bozza SHALL essere visibile, come una tab in piu' della cella ingrandita

#### Scenario: riaprire una tab chiusa
- **GIVEN** lo zoom attivo e, chiusa poco prima senza avere il fuoco, una tab che non appartiene al set
- **WHEN** la si riapre con la scorciatoia
- **THEN** lo zoom SHALL chiudersi
- **AND** la pane riaperta SHALL essere visibile nella griglia tornata intera

### Requirement: LAYOUT-37 — Si esce da quattro vie, e lo stato di riposo e' «non ingrandito»

L'uscita SHALL essere possibile dal clic sulla cornice (dove c'e'; dentro un
progetto dal comando sulla barra, LAYOUT-52), dal gesto ripetuto, da
Escape, e automaticamente quando l'ingrandimento non ha piu' senso. Uscire SHALL
essere sempre senza perdita: e' azzerare un id, non ricostruire un layout.

**Escape resta dell'agente.** Il contenitore dello zoom NON SHALL essere una
superficie modale, quindi Escape SHALL prima interrompere un turno in streaming e
solo dopo chiudere lo zoom. Chi ingrandisce una chat lo fa per guardare l'agente
lavorare: togliergli il tasto che lo ferma e' il contrario dello scopo. Con un
turno vivo restano le altre tre vie, tutte a un clic. Un dialogo o una tavolozza
aperta SHALL avere la precedenza su entrambi.

Lo stato SHALL essere effimero, in memoria, per finestra, e uno per superficie:
uno zoom dentro un progetto annidato non cancella quello della griglia esterna.
NON SHALL essere persistito ne' sincronizzato. Lo stato dei pannelli e' condiviso
per chiave e trasmesso a tutti i dispositivi: uno zoom sincronizzato sarebbe una
modale che si apre da sola sul telefono perche' hai fatto doppio clic sul Mac. E
ogni scrittura armerebbe un invio dell'intero snapshot per un toggle.

L'uscita al cambio di Spazio e' VOLUTA e va scritta come tale, non scoperta: la
superficie si rimonta con la chiave dello Spazio, e sollevare lo stato piu' in
alto per «aggiustarla» farebbe attraversare lo zoom fra gruppi diversi.

Il set di celle SHALL essere potato a ogni render contro le celle vive: se
sparisce una pane del corredo il set si restringe, se sparisce l'ANCORA si esce.

#### Scenario: Escape resta dell'agente
- **GIVEN** una conversazione ingrandita con un turno in streaming
- **WHEN** si preme Escape
- **THEN** il turno SHALL essere interrotto
- **AND** lo zoom SHALL restare aperto

#### Scenario: Escape senza turno vivo
- **GIVEN** lo zoom attivo, nessun turno in streaming e nessun dialogo aperto
- **WHEN** si preme Escape
- **THEN** lo zoom SHALL chiudersi

#### Scenario: un modale sopra lo zoom
- **GIVEN** lo zoom attivo e la tavolozza dei comandi aperta
- **WHEN** si preme Escape
- **THEN** SHALL chiudersi la tavolozza
- **AND** lo zoom SHALL restare aperto

#### Scenario: l'ancora sparisce
- **GIVEN** lo zoom attivo
- **WHEN** la conversazione ancorata viene chiusa da qui, da un altro dispositivo, o spostata in un altro Spazio o in un'altra finestra
- **THEN** lo zoom SHALL chiudersi

#### Scenario: il fuoco va altrove
- **GIVEN** lo zoom attivo
- **WHEN** il fuoco si sposta su una pane che sta in una CELLA fuori dal set
- **THEN** lo zoom SHALL chiudersi
- **WHEN** invece si cambia tab DENTRO una cella del set
- **THEN** lo zoom NON SHALL chiudersi

#### Scenario: cambio di Spazio
- **GIVEN** lo zoom attivo
- **WHEN** si passa a un altro Spazio e si torna
- **THEN** nessuno dei due SHALL risultare ingrandito

#### Scenario: ricaricamento
- **GIVEN** lo zoom attivo
- **WHEN** si ricarica
- **THEN** lo stato di riposo SHALL essere «non ingrandito»
- **AND** nessuna cornice SHALL comparire sulla griglia non ancora idratata

#### Scenario: lo zoom non viaggia
- **GIVEN** due dispositivi sullo stesso account con la stessa griglia
- **WHEN** si ingrandisce su uno
- **THEN** sull'altro NON SHALL cambiare niente
- **AND** NON SHALL partire nessuna scrittura dello stato dei pannelli

### Requirement: LAYOUT-38 — Lo zoom non e' una superficie modale, e le viste di sistema lo sanno

Il contenitore dello zoom e il suo velo NON SHALL soddisfare il selettore delle
superfici modali ne' quello delle coperture native, attributi di ruolo compresi.
Non e' una preferenza di stile: qualunque contenitore che intersechi una pane
browser nativa la congela in una fotografia, e una modale vera mostrerebbe un
fermo-immagine della pagina che dice di ingrandire. Un test SHALL fallire il
giorno in cui qualcuno aggiunge un marcatore modale a uno dei due, e SHALL essere
scritto in una forma che veda anche gli ATTRIBUTI, non i soli nomi di classe.

Dentro lo zoom la vista nativa SHALL restare viva e interattiva, e SHALL seguire
il nuovo rettangolo. Il congelamento resta GEOMETRICO e va dichiarato per quello
che e': la pane ingrandita occupa quasi tutta la superficie, quindi ogni menu,
dropdown o suggerimento aperto la interseca e la congela, e la scongela
chiudendosi. Il menu contestuale della tab e' uno dei tre inneschi: il ciclo
congela, clic su «Ingrandisci», scongela e' il percorso NORMALE.

Fuori dallo zoom quello che la superficie di tiling DICE e' una cosa sola, ed e'
l'unica di sua competenza: una cella collassata non ha box. Il segnale SHALL
essere emesso come tale, cioe' nessun rettangolo positivo per quella cella e
l'assenza di box propagata alle pane che ospita, e sopra la cornice NON SHALL
comparire nessuna vista nativa di una cella collassata.

Che cosa la vista nativa FA con quel «niente box» sta in `NATIVEPARK-01` e
`NATIVEPARK-02`, nel delta di `remote-browser`, e non si riscrive qui: il
parcheggio come chiavistello, le cinque vie di ritorno che restano no-op, la
decisione di congelamento presa senza rettangolo invece che su una geometria
stantia, lo spegnimento dietro un guscio antenato nascosto, l'eccezione della pane
che un agente sta guidando, e il ritorno senza rimontaggio. Vive li' perche' vale
anche dove lo zoom non arriva (una tab di sfondo, una riga nascosta sotto i
768px, il tiling dentro il cassetto di un task), e perche' la stessa regola
raccontata in due spec approvate diverge al primo emendamento.

Il cassetto di un task monta lo stesso tiling e NON SHALL offrire lo zoom: e' gia'
una superficie sovrapposta, e due «fuori» annidati non sono un'interfaccia. Il suo
tiling SHALL pero' propagare l'assenza di box come ogni altra superficie, gusci
ANTENATI compresi e non solo la tab attiva del proprio gruppo: e' il segnale che
oggi non arriva, ed e' la sola meta' di quel cambio che il layout decide.

#### Scenario: lo zoom NON e' una superficie modale
- **GIVEN** il contenitore dello zoom e il suo velo
- **THEN** nessuno dei due SHALL soddisfare il selettore delle superfici modali ne' quello delle coperture native
- **AND** il controllo SHALL leggere anche gli attributi di ruolo, non i soli nomi di classe

#### Scenario: una vista di sistema DENTRO lo zoom
- **GIVEN** una pane browser nativa nella cella ingrandita
- **WHEN** lo zoom si apre
- **THEN** la vista SHALL seguire il nuovo rettangolo e restare interattiva
- **WHEN** un menu o un suggerimento la copre
- **THEN** il congelamento SHALL avvenire, e SHALL rientrare alla chiusura

#### Scenario: una cella collassata dichiara di non avere box
- **GIVEN** lo zoom attivo e una pane browser nativa in una cella collassata
- **THEN** il wrapper di quella cella SHALL essere fuori dal layout e la sua pane SHALL ricevere l'assenza di box
- **AND** per quella cella la superficie NON SHALL emettere nessun rettangolo positivo
- **AND** nessuna vista nativa SHALL comparire sopra la cornice

#### Scenario: dentro il cassetto di un task il comando non esiste, ma l'assenza di box si propaga
- **GIVEN** il cassetto di un task aperto con il suo tiling, e una sua browser dietro un guscio antenato nascosto
- **THEN** il comando «Ingrandisci» NON SHALL esistere li' dentro, in nessuno dei suoi inneschi
- **AND** il guscio nascosto SHALL propagare l'assenza di box fino a quella pane, invece di fermarsi alla tab attiva del proprio gruppo

### Requirement: LAYOUT-39 — Chi resta montato mentre una cella e' collassata, e chi no

Collassare una cella NON SHALL azzerare l'elenco delle pane visibili della
superficie: quell'elenco e' il pavimento del tetto di residenza, e senza pavimento
dopo pochi secondi le celle nascoste verrebbero davvero smontate, cosi' che
uscire dallo zoom troverebbe celle da ricostruire. L'assenza di box SHALL essere
un asse SEPARATO dalla residenza, propagato al solo strato che tiene vive le pane.

La garanzia va scritta nella forma vera, perche' quella comoda promette piu' di
quanto il codice dia: **la tab ATTIVA di ogni cella collassata resta montata**.
Le tab di sfondo oltre il tetto della loro classe restano sfrattabili, esattamente
come oggi quando la loro cella e' visibile, e uscendo dallo zoom si rimontano. E'
il tetto che funziona come sempre, non una regressione dello zoom.

Una pane di progetto in cella collassata riceve l'assenza di box come oggi la
riceve una pane di progetto su una tab di sfondo, e le sue pane interne perdono il
pavimento: e' identico in tipo a un comportamento in produzione da mesi.

Il segnale «questa pane ha un box» NON SHALL essere confuso con «nessun guscio
antenato e' nascosto»: e' un'implicazione a senso unico. Il contratto SHALL essere
scritto come «se non e' viva allora non ha box», mai come uguaglianza. E dove una
superficie nasconde righe e celle con il solo `display:none` senza propagare
niente, il segnale SHALL essere propagato anche li': altrimenti sotto i 768px
una pane con box zero resta pavimento del tetto di residenza, sul dispositivo
con meno memoria. Che poi la sua vista nativa vada SPENTA e non soltanto
parcheggiata lo dichiara `NATIVEPARK-02`, e qui non si riscrive: di quel cambio
questo requisito risponde della sola propagazione del segnale.

Una prova che conti i gusci in aggregato NON SHALL essere considerata copertura:
con una sola cella non esiste nessuna cella collassata e il conteggio e' identico
con e senza zoom. La prova SHALL avere almeno tre celle, piu' tab per cella e piu'
pane di sfondo di quante il tetto ne ammetta, e SHALL asserire per id.

#### Scenario: le celle collassate non ci ricascano
- **GIVEN** lo zoom tenuto per dieci secondi, con almeno tre celle e piu' tab di sfondo di quante il tetto ne ammetta
- **THEN** la tab ATTIVA di ogni cella collassata SHALL essere ancora montata
- **AND** l'asserzione SHALL essere per id, non un conteggio aggregato

#### Scenario: le tab di sfondo oltre il tetto
- **GIVEN** lo stesso scenario
- **WHEN** si esce dallo zoom
- **THEN** le tab di sfondo sfrattate SHALL rimontarsi, e questo NON SHALL essere trattato come un difetto dello zoom

#### Scenario: una cella nascosta sotto i 768px
- **GIVEN** una finestra sotto la soglia delle colonne, con una pane browser nativa in una cella che non e' quella visibile
- **THEN** quella cella SHALL propagare l'assenza di box fino alla pane
- **AND** quella pane NON SHALL essere pavimento del tetto di residenza

### Requirement: LAYOUT-40 — Ingrandimento della sola cella: un modificatore, e un solo stato di zoom

Un modificatore sul gesto SHALL ingrandire la SOLA cella che ospita la tab,
ignorando il set derivato di LAYOUT-36. Gli inneschi SHALL essere due, gemelli di
quelli di LAYOUT-34: ⌥⌘E da tastiera, e una voce di menu contestuale DISTINTA, «Ingrandisci solo questa»,
accanto a «Ingrandisci».

La ragione sta nella richiesta, che dice «soltanto per quella chat, EVENTUALMENTE
delle tab che ha aperto»: «eventualmente» non e' «sempre e senza scampo». Il set
derivato e' un'ottima risposta di default e una pessima unica risposta: senza il
modificatore si potrebbe scegliere QUALE conversazione isolare, mai QUANTO, e chi
vuole leggere la sola chat con la browser dell'agente fuori dai piedi non avrebbe
nessun modo di chiederlo.

NON SHALL esistere due modalita' di zoom. Esiste UNO stato di zoom, quello di
LAYOUT-37, con un insieme di celle diverso: lo stato SHALL portare, accanto
all'ancora, l'AMBITO scelto dal gesto. Tutto il resto vale identico e non si
sdoppia: stessa cornice e stesso velo (LAYOUT-35), stesse quattro vie di uscita e
stessa potatura (LAYOUT-37), stesse regole per le viste native (LAYOUT-38), stessa
residenza (LAYOUT-39). Non c'e' un secondo velo, un secondo Escape, un secondo
predicato.

L'ambito SHALL essere fissato all'INGRESSO e NON SHALL cambiare da solo mentre lo
zoom e' aperto. Il set di celle resta derivato e potato a ogni render, ma la
SCELTA fra i due ambiti no: e' quella che rende leggibile un insieme che nessuna
banda di chip mostra. Ne segue una differenza osservabile che va scritta, o il
primo che la incontra la chiama difetto: una browser che l'agente apre mentre si
guarda entra da sola nello zoom di conversazione (LAYOUT-36) e NON entra in quello
di sola cella; li' e' una pane nuova fuori dal set, quindi vale la regola
universale e lo zoom si chiude. E' il prezzo dichiarato di aver chiesto «solo
questa».

Mentre lo zoom e' attivo tutti gli inneschi RIDUCONO, col modificatore o senza, e
il menu SHALL offrire la sola voce «Riduci». Due voci che fanno la stessa cosa sono
rumore, e un innesco che RI-AMBITA senza uscire sarebbe un terzo stato che nessuno
legge dallo schermo: si tornerebbe indietro con un gesto diverso da quello con cui
si e' entrati. Chi vuole cambiare ambito esce e rientra col gesto che vuole: due
gesti, nessuno stato nascosto.

Il modificatore NON SHALL scavalcare nessuno dei cancelli di LAYOUT-34. Una
bozza NON SHALL essere ingrandibile nemmeno col modificatore. Sotto i 768px il
comando non esiste. Su una superficie a cella sola non si offre.

Il modificatore SHALL restare distinguibile su OGNI percorso che consegna la
chord, compreso il monitor nativo che la inoltra oltre una pane browser a fuoco,
cioe' esattamente la situazione «chat piu' browser aperta dall'agente» per cui
questa funzione esiste. In nessun caso una chord col modificatore SHALL arrivare
come quella SENZA: chiedere la sola cella e ottenere l'ambito intero, in silenzio,
e' peggio di un tasto morto, ed e' l'unica forma VIETATA.

Un percorso che non sappia portare il modificatore NON SHALL per questo far
sparire l'innesco da tastiera. La chord col modificatore SHALL restare dichiarata
nel registro delle scorciatoie e nella finestra che le elenca su tutte le
piattaforme: e' li' che si impara, e sulla sponda macOS arriva. Resta un'asimmetria,
e SHALL essere ammessa per iscritto invece di essere corretta a spese d'altro:
sulla sponda Windows la decisione di inoltro scarta OGNI chord con Alt prima
ancora di guardare la propria tabella, perche' Alt e' del sistema e del menu, e
allargare quel varco per una scorciatoia di comodo costerebbe piu' di quanto renda.
Li', con una pane browser NATIVA a fuoco, ⌥⌘E non raggiunge il renderer e non
ingrandisce niente: la chord passa alla pagina, com'e' sempre stato. L'ambito di
sola cella si chiede allora con la voce di menu, che vale su ogni piattaforma e
non passa da nessuna tabella nativa: e' la ragione per cui gli inneschi sono due.

#### Scenario: il modificatore ingrandisce la sola cella
- **GIVEN** una chat che ha fatto aprire all'agente una pane browser in una cella accanto, in una griglia a piu' celle
- **WHEN** si preme ⌥⌘E con la chat davanti
- **THEN** SHALL restare visibile la sola cella che ospita la chat
- **AND** SHALL sparire anche la cella della browser
- **AND** ripetendo il gesto, col modificatore o senza, SHALL tornare la griglia di prima

#### Scenario: ⌘E e ⌥⌘E non sono la stessa cosa
- **GIVEN** la stessa griglia, con il fuoco sulla chat
- **WHEN** arriva ⌘E
- **THEN** SHALL restare visibili la cella della chat e quella della sua browser
- **WHEN** invece, dalla stessa griglia, arriva ⌥⌘E
- **THEN** SHALL restare visibile la sola cella della chat

#### Scenario: due voci distinte per entrare, una sola per uscire
- **GIVEN** una tab fissata e non-bozza in una griglia a piu' celle
- **THEN** il menu contestuale SHALL offrire «Ingrandisci» e «Ingrandisci solo questa» come due voci DISTINTE
- **WHEN** si sceglie una qualunque delle due
- **THEN** il menu SHALL offrire la sola voce «Riduci»

#### Scenario: il modificatore non tocca le bozze
- **GIVEN** una tab bozza in una griglia a piu' celle
- **THEN** il suo menu NON SHALL offrire ne' «Ingrandisci» ne' «Ingrandisci solo questa»

#### Scenario: una tab che nasce mentre si guarda la sola cella
- **GIVEN** lo zoom di sola cella attivo su una chat
- **WHEN** l'agente apre per quella conversazione una nuova browser, che atterra in un'altra cella
- **THEN** lo zoom SHALL chiudersi
- **AND** la pane nuova NON SHALL nascere dentro una cella collassata

#### Scenario: l'ambito non cambia sotto le mani
- **GIVEN** lo zoom di conversazione attivo, con la cella della chat e quella della sua browser
- **WHEN** la browser viene chiusa e la sua cella sparisce
- **THEN** lo zoom SHALL restare aperto sull'ambito di CONVERSAZIONE, potato alla sola cella superstite
- **AND** una browser riaperta per quella stessa conversazione SHALL rientrare nel set

#### Scenario: la chord col modificatore non arriva degradata
- **GIVEN** la decisione di inoltro delle chord verso la webview della UI, interrogata con il modificatore di Opzione premuto
- **THEN** NON SHALL produrre l'evento della chord SENZA modificatore
- **AND** la decisione SHALL essere una funzione pura interrogabile da un test sulle DUE sponde native, non solo su quella che ha gia' la tabella

#### Scenario: sulla sponda Windows la chord col modificatore non arriva, e si dice
- **GIVEN** la decisione di inoltro della sponda Windows, interrogata sulla chord dello zoom con Alt premuto
- **THEN** SHALL lasciare la chord alla pagina, senza inoltrarla e senza ingoiarla
- **AND** la chord col modificatore SHALL comunque risultare dichiarata nel registro delle scorciatoie
- **AND** la voce «Ingrandisci solo questa» SHALL restare disponibile

### Requirement: LAYOUT-41 — La chord dello zoom SHALL attraversare una pane browser nativa, e l'elenco che lo decide e' UNO

Il comando che ingrandisce una conversazione esiste soprattutto per il layout
«chat piu' browser aperta dall'agente», che e' anche l'unico in cui il fuoco puo'
stare DENTRO una pane browser nativa, dove la tastiera e' della pagina e non del
renderer. La chord SENZA modificatore SHALL quindi essere dichiarata inoltrabile,
cosi' che il percorso nativo la consegni alla webview della UI invece di lasciarla
alla pagina. Non e' un dettaglio del registro: una scorciatoia che si spegne
dentro il proprio caso d'uso e' una scorciatoia che non c'e', e il resto di
LAYOUT-34 resterebbe vero con due inneschi su tre. La gemella col modificatore, e
il limite che la sponda Windows le impone, stanno in LAYOUT-40.

La dichiarazione SHALL essere UNA SOLA, letta da tutte e due le sponde native: non
esiste un elenco per il Mac e uno per Windows. Ne segue su Windows un effetto che
e' VOLUTO e va scritto invece che scoperto: da quel momento la stessa chord,
digitata con una pagina a fuoco, viene inoltrata alla UI e INGOIATA invece di
raggiungere la pagina, cioe' li' ingrandisce esattamente come sul Mac. E' il
genere di cambio che le prove della tabella dei chord devono AFFERMARE invece di
mancare per omissione: quella che elenca i char che il registro fa inoltrare e
ingoiare SHALL nominare la chord dello zoom, o resterebbe verde solo perche' non
la cita.

Il cancello che confronta registro e allowlist generata prova la COERENZA fra i
due, mai la COPERTURA: una riga priva della dichiarazione di inoltro non emette
niente, il file committato combacia e il cancello resta verde. La prova di questo
requisito SHALL quindi stare sulle due sponde e in una passata a mano col fuoco
dentro una pane browser nativa, e SHALL essere dichiarata per quello che e'.

#### Scenario: la chord senza modificatore attraversa una pagina a fuoco
- **GIVEN** la decisione di inoltro nativa, interrogata sulla chord dello zoom senza modificatore
- **THEN** SHALL inoltrarla alla webview della UI e ingoiare l'originale
- **AND** la chord SHALL risultare nell'elenco delle inoltrate generato dal registro

#### Scenario: le prove della tabella dei chord nominano quella dello zoom
- **GIVEN** le prove della tabella dei chord: quella che elenca i char che il registro fa inoltrare e ingoiare, e quella che afferma che con Alt nessuna chord e' della app
- **THEN** la chord dello zoom SHALL comparire fra le INOLTRATE, non fra quelle che restano
- **AND** quella che le elenca SHALL diventare rossa il giorno in cui quella chord torna a raggiungere la pagina

### Requirement: TABSHEET-01 — Una tab ha UNA superficie di comandi, ed è la tab che si espande

Ogni tab della barra delle pane (`PaneTabBar`), ogni scheda della finestrella
del browser della topic e il titolo sul telefono (`TABSHEET-04`) SHALL avere una
sola superficie di comandi: il **foglio della tab**. Il tasto destro, la
pressione lunga col dito, Shift+F10 e il tasto menu su una di queste tab SHALL
aprire il foglio di quella tab. Nessuna di queste tab SHALL aprire un menu a
tendina o un menu al cursore. Le tab dell'editor di file, dentro la pane dei
file, restano fuori: il loro menu è il menu al cursore condiviso di `CTXMENU-01`.

**La forma.** Mentre il foglio è aperto la tab e il foglio SHALL essere una sola
superficie: la tab SHALL essere dipinta con lo stesso fondo del foglio e portare
`data-sheet-open`, il foglio SHALL partire dal bordo inferiore della tab, allineato
al suo bordo sinistro (al destro quando a destra non c'è posto), e fra i due NON
SHALL esserci un bordo. Se la tab si sposta o cambia larghezza col foglio aperto,
il foglio SHALL riposarsi su di lei.

**Due porte, una per cosa.** La tab che scende SHALL avere due contenuti, mai
insieme: il **campo** e i **comandi**. Il clic sulla tab browser attiva, Invio su
di lei e ⌘L SHALL aprire il campo, con i suggerimenti sotto. I tre puntini, il
tasto destro, la pressione lunga, Shift+F10 e il tasto menu SHALL aprire il foglio
dei comandi, con il fuoco sulla prima voce, senza nessun campo dell'indirizzo e
senza suggerimenti. Dal campo i tre puntini SHALL restare visibili e portare ai
comandi.

**Il campo È la tab.** L'indirizzo si modifica dov'è scritto, e intorno alle parole NON SHALL esserci nessun riquadro:
è l'unico campo della sua superficie. Sul telefono la riga SHALL tenere il colore della testata. Sullo schermo SHALL
esserci un campo solo. Il testo nel campo SHALL avere la stessa x, la stessa y e lo
stesso corpo dell'indirizzo che la tab mostrava; dove la tab non lo mostra, SHALL
partire da dove partiva il nome. Il nome, quando c'è posto, SHALL restare accanto
nel colore secondario. Il campo NON SHALL stare dentro `role="tab"`: è un
`combobox` di nome «Indirizzo», disegnato sopra la tab, col suo `listbox`.

**Sul telefono** i suggerimenti SHALL prendere tutta la larghezza dello schermo,
mentre il testo resta dov'era il titolo e i tasti della riga restano in vista e in
uso. In fondo al campo SHALL esserci la X che lo chiude al posto dei tre puntini: i
comandi lì si aprono tenendo premuto il titolo.

**Cosa viene prima.** Mentre si scrive una parola, una pagina già vista o già
aperta SHALL venire prima della ricerca sul web quando una parola del suo nome o
del suo indirizzo comincia così: è quella che Invio apre. Una somiglianza più
larga SHALL restare sotto la ricerca.

**La larghezza.** Mentre si modifica, la tab SHALL allargarsi verso destra SOPRA le
vicine, che NON SHALL muoversi né cambiare larghezza, fino a circa 640 px o al posto
che c'è. Nessuna vicina SHALL restare tagliata a metà: il campo si ferma prima di lei, se
tiene almeno 420, oppure la copre intera. Quando a destra ce n'è meno di 420, SHALL crescere verso sinistra: è l'unico
caso in cui il testo si sposta, insieme alla sua tab. NON SHALL mai coprire la
colonna né uscire dalla finestra.

**Il percorso si modifica allo stesso modo.** Il clic sulla tab attiva di un file
di un progetto, dei File del Mac o di un progetto SHALL aprire lo stesso campo con
il percorso: relativo al progetto per un file, relativo alla cartella home per i
File del Mac, il nome per un progetto. Sotto SHALL esserci i file accanto (o
quelli il cui percorso contiene ciò che si scrive); per una cartella quelle accanto,
con quella aperta per prima (scritto un percorso, quelle dentro); per un progetto
tutti, con quello aperto per primo. Invio SHALL aprire la riga scelta, o la cartella
scritta. Sotto l'indirizzo, le pagine da cui viene la scheda e i siti visitati
SHALL stare ciascuno sotto il suo titoletto. La tab dei
File del Mac SHALL dire la cartella in cui si è, e il percorso NON SHALL essere
ripetuto in una riga sotto la tab né nel menu dei comandi del file. Sul telefono
il tocco sul titolo apre il campo.

**Scrivere.** Il testo SHALL aprirsi tutto selezionato. I suggerimenti SHALL essere
le righe di ⌘K, filtrate da ciò che si scrive, e la prima SHALL essere ciò che si è
scritto. Frecce scelgono, Invio va, Esc SHALL restituire indirizzo e larghezza e
riportare il fuoco sulla tab. Sotto le righe, dove ci sono tasti, SHALL essere
scritto cosa fanno Invio ed Esc. L'indirizzo è scritto corto: copiarlo tutto SHALL
copiare quello intero, copiarne una parte SHALL copiare quella parte. Il campo
SHALL nascere al rilascio del clic: oltre 4 px è un trascinamento e NON SHALL
aprirlo. Sulla tab browser attiva il doppio clic SHALL restare nel campo e NON
SHALL rinominare.

Un tasto destro sulla tab il cui foglio è aperto SHALL chiuderlo; un tasto destro
su un'altra tab SHALL chiudere questo foglio e aprire quello. Esc e un clic fuori
SHALL chiuderlo, e il clic fuori SHALL arrivare comunque a ciò che ha colpito.
Alla chiusura il fuoco SHALL tornare sulla tab.

#### Scenario: tasto destro su una tab browser
- **GIVEN** una pane browser su `https://example.com/a`, la sua tab nella barra
- **WHEN** l'utente fa clic col tasto destro sulla tab
- **THEN** il foglio `tab-sheet` della tab è aperto e nessun menu `role="menu"` al cursore è nel DOM
- **AND** il fuoco è sulla prima voce del primo livello
- **AND** non c'è nessun campo dell'indirizzo e nessun suggerimento

#### Scenario: clic sulla tab browser attiva
- **GIVEN** la stessa pane, la sua tab attiva
- **WHEN** l'utente fa clic sull'etichetta della tab
- **THEN** l'indirizzo è un campo a fuoco con tutto il testo selezionato, è l'unico sullo schermo e nessun foglio dei comandi è aperto
- **AND** il testo ha la stessa x, la stessa y e lo stesso corpo di prima
- **AND** sotto la tab ci sono i suggerimenti

#### Scenario: la tab si allarga e le vicine stanno ferme
- **GIVEN** dodici tab in una barra larga, la prima attiva
- **WHEN** l'utente fa clic su di lei
- **THEN** la tab è larga almeno 420 px dallo stesso bordo sinistro e finisce sul bordo di una tab
- **AND** ogni altra tab ha la stessa x e la stessa larghezza di prima
- **WHEN** l'utente preme Esc
- **THEN** la tab è larga come prima, il suo testo è quello di prima e il fuoco è sulla tab

#### Scenario: l'ultima tab
- **GIVEN** l'ultima di dodici tab, attiva, con meno di 420 px alla sua destra
- **WHEN** l'utente fa clic su di lei
- **THEN** il campo è largo almeno 420 px, sta dentro la finestra e non copre la colonna

#### Scenario: copiare l'indirizzo
- **GIVEN** il campo aperto su `https://www.example.com/a`, scritto `example.com/a`
- **WHEN** l'utente copia tutto il testo
- **THEN** negli appunti c'è `https://www.example.com/a`

#### Scenario: un trascinamento non è un clic
- **GIVEN** la tab browser attiva
- **WHEN** l'utente la preme e la sposta di più di 4 px prima di lasciarla
- **THEN** nessun campo si apre

#### Scenario: la tab e il foglio sono una superficie
- **GIVEN** il foglio dei comandi aperto su una tab
- **THEN** la tab porta `data-sheet-open`
- **AND** il bordo superiore del foglio sta a 1 px dal bordo inferiore della tab, e il suo bordo sinistro coincide con quello della tab
- **AND** il colore di fondo della tab e quello del foglio sono lo stesso

#### Scenario: la porta si richiude
- **GIVEN** il foglio aperto dal tasto destro su una tab
- **WHEN** l'utente fa di nuovo tasto destro sulla stessa tab
- **THEN** il foglio è chiuso e non si riapre
- **WHEN** l'utente fa tasto destro su un'altra tab
- **THEN** è aperto solo il foglio di quella tab

#### Scenario: col dito
- **GIVEN** un dispositivo touch, una tab nella barra
- **WHEN** l'utente tiene premuta la tab
- **THEN** si apre lo stesso foglio del tasto destro

### Requirement: TABSHEET-02 — Ogni tipo di tab ha un menu della stessa forma

Il foglio dei comandi di ogni tab SHALL avere, in quest'ordine:

1. una **riga di icone** coi gesti frequenti del suo tipo, a sinistra ciò che si
   fa, a destra ciò che si porta via (copia, condividi, mostra); una tab browser
   ha sotto una seconda riga con lo zoom e il dispositivo della pagina;
2. le voci contestuali che esistono in quel momento, Cerca, le righe del tipo;
3. il livello **«Questa tab»**;
4. **Chiudi**.

Il foglio NON SHALL ripetere in testa il nome o l'indirizzo, che sono sulla tab.
Sul telefono, dove il titolo è tagliato, SHALL dirlo intero.

Un comando SHALL avere UN posto: ciò che è un'icona non è anche una riga. Un
comando che per quella tab non esiste NON SHALL essere disegnato, né in grigio; fanno
eccezione le frecce della cronologia e Salva, che hanno uno stato. Il primo
livello NON SHALL superare 11 righe.

Una riga di icone SHALL essere una sola sosta per le frecce su e giù; sinistra e
destra SHALL muoversi fra le sue icone. Ogni icona SHALL avere nome e
suggerimento. Col dito icone e righe SHALL misurare almeno 44 px.

Una riga di livello SHALL portare la freccia e, quando il livello ha uno stato,
SHALL dirlo in coda senza aprirlo. Un livello con una sola voce NON SHALL
esistere (la voce sta al primo livello), tranne quando la voce distrugge qualcosa
o il livello è un pannello intero («Sposta»). I livelli SHALL essere il
sottomenu condiviso (`SubmenuItem`): frecce, Home ed End muovono il fuoco;
freccia destra, Invio e Spazio aprono un livello; freccia sinistra lo chiude; Esc
chiude un livello per pressione, e il foglio quando non ne resta nessuno. Dove di
lato non c'è posto, e sotto i 768 px, un livello SHALL aprirsi dentro il foglio
(`MENU-02`).

Un clic su zoom, dispositivo o su un'icona che copia NON SHALL chiudere il
foglio. Un clic su una voce d'azione SHALL chiudere il foglio ed eseguirla.

#### Scenario: il primo livello di una tab browser
- **GIVEN** una tab browser di primo livello, in un gruppo con tre tab, con split disponibili
- **WHEN** l'utente apre il foglio col tasto destro
- **THEN** in cima ci sono le icone Indietro, Avanti, Ricarica e Copia indirizzo, sotto lo zoom e il dispositivo
- **AND** in fondo ci sono «Questa tab» e «Chiudi», e il primo livello ha al più 11 righe

#### Scenario: tutto da tastiera
- **GIVEN** una tab col fuoco
- **WHEN** l'utente preme Shift+F10, scende con le frecce fino a «Questa tab» e preme freccia destra
- **THEN** il livello è aperto di lato e il fuoco è sulla sua prima voce
- **WHEN** preme Esc
- **THEN** il livello è chiuso, il foglio è aperto e il fuoco è sulla riga «Questa tab»
- **WHEN** preme di nuovo Esc
- **THEN** il foglio è chiuso e il fuoco è sulla tab

#### Scenario: zoom due volte di seguito
- **GIVEN** il foglio aperto, zoom al 100%
- **WHEN** l'utente preme due volte «+»
- **THEN** lo zoom è al gradino dopo il successivo e il foglio è ancora aperto

### Requirement: TABSHEET-03 — Ogni tipo di tab offre i suoi gesti, ciascuno in un posto solo

| Tipo | Icone | Righe |
|------|-------|-------|
| browser | Indietro, Avanti, Ricarica · Copia indirizzo, Condividi (dove il sistema lo offre), Apri nel browser di sistema; zoom e dispositivo | contestuali, Cerca nella pagina, Console, Download, «Su altri dispositivi» (condivisione, disposizione dello specchio), «Strumenti» (motore, resa, DevTools, Dimentica questo sito…) |
| chat | Interrompi (mentre lavora), Rinomina, Fissa · Copia link | Cerca nella chat, Impostazioni della chat, «Sposta» |
| terminale | Ricarica, Rinomina, Fissa · Copia l'output | Cerca, Apri la sua cartella (solo nell'app sul Mac) |
| file | Salva, Confronta (se il file è modificato in git), A capo · Copia percorso, Mostra nel Finder | Cerca nel file, Chiedi di questo file, Duplica, Sposta nel Cestino (non con testo da salvare) |
| File del Mac | Nuovo file, Nuova cartella, Terminale qui · Copia percorso, Mostra nel Finder | Cerca qui, Apri come progetto, Mostra o nascondi i file di sistema |
| progetto | Nuova chat, Nuovo terminale, Nuova pagina web, File del progetto · Copia percorso, Apri la cartella | Cerca qui, Board, Git (ramo e file cambiati), Processi (quanti accesi), «Avvia» |
| Board e utilità | Copia link; Fissa solo dove la pane si può fissare (oggi nessuna) | Cerca (se la pane ha un cercatore) |

«Questa tab» SHALL contenere, dove hanno effetto e non sono già un'icona:
Rinomina, Fissa (dentro un progetto, «Fissa il progetto» e «Fissa questa tab»),
Copia link, «Tieni separata questa tab» (solo nell'app desktop, su una pagina
disegnata dall'app: `BROWSER-PROFILE-04`), «Dividi» coi quattro lati in una riga
di icone, Pareggia, Reimposta pannelli, Ingrandisci o Riduci, Ingrandisci solo
questa, Sposta nel gruppo, Sposta in una cella separata o Riporta nel pannello,
Sposta in una nuova finestra, Chiudi le altre, Elimina la chat.

Tre comandi delle tavole approvate non esistono ancora nell'app e quindi NON
SHALL essere disegnati: «Permessi e accessi» di un sito (browser), «Cronologia»
di un file, «Impostazioni del progetto».

«Chiudi» SHALL chiudere subito, e SHALL comparire solo sulle tab chiudibili, con
lo stesso cancello della X.

Ogni parola del foglio SHALL venire dai cataloghi delle due lingue.

#### Scenario: niente si perde su una tab browser
- **GIVEN** una tab browser di primo livello con split disponibili e più tab nel gruppo
- **WHEN** l'utente apre il foglio e un livello alla volta
- **THEN** Indietro, Avanti, Ricarica, Copia indirizzo, zoom, dispositivo, Cerca, Console, Rinomina, Fissa, Copia link alla tab, i quattro lati, Ingrandisci, Sposta nel gruppo, Chiudi le altre, Chiudi e Dimentica questo sito… sono ciascuno raggiungibile
- **AND** nessun comando compare due volte

#### Scenario: una chat che lavora
- **GIVEN** una tab di chat il cui turno è in corso
- **WHEN** l'utente apre il foglio
- **THEN** l'icona «Interrompi il turno» è in cima
- **WHEN** il turno finisce e l'utente riapre il foglio
- **THEN** l'icona non c'è

#### Scenario: chiudere dal foglio
- **GIVEN** il foglio aperto su una tab chiudibile
- **WHEN** l'utente sceglie «Chiudi»
- **THEN** la tab sparisce dalla barra senza conto alla rovescia e il foglio è chiuso

#### Scenario: una tab che non si chiude
- **GIVEN** una pane strutturale fra le non chiudibili della sua barra, la cui tab non ha la X
- **WHEN** l'utente apre il foglio di quella tab col tasto destro
- **THEN** il foglio non offre «Chiudi»

#### Scenario: un file
- **GIVEN** un file di un progetto in primo piano, scritto e non salvato
- **WHEN** l'utente apre il foglio
- **THEN** l'icona Salva è accesa, e «Sposta nel Cestino» non c'è
- **WHEN** preme Salva
- **THEN** il file su disco contiene il testo nuovo

### Requirement: TABSHEET-04 — La finestrella della topic e il titolo sul telefono aprono lo stesso foglio

Le schede della barra della finestra browser della topic (`TOPIC-BROWSER-01`)
SHALL comportarsi come una tab browser (`TABSHEET-01`): un clic sulla scheda attiva
SHALL aprire il campo su di lei, che si allarga sopra le altre schede e mai sopra i
bottoni della finestrella; il tasto destro e la pressione lunga SHALL aprire il
foglio dei comandi. In
quel foglio «Apri come tab» SHALL stare al primo livello al posto di «Riporta
nella chat», e il livello «Questa tab» NON SHALL esserci. «Chiudi» SHALL
chiudere la scheda.

Sotto i 768 px un tocco sul titolo di una pagina SHALL aprire il campo in quella
riga, fino alla sua fine, con i suggerimenti sotto: il testo SHALL avere la stessa
x, la stessa y e lo stesso corpo del titolo, e il campo SHALL dichiarare almeno
16 px, così iOS non ingrandisce la pagina. La pressione lunga e il tasto destro sul
titolo della superficie in primo piano SHALL aprire il foglio di quella superficie
come foglio dal basso, con le voci del suo tipo tranne quelle di disposizione, e
bersagli di almeno 44 px.

#### Scenario: il titolo di una pagina sul telefono
- **GIVEN** un viewport largo 390 px con una pagina in primo piano
- **WHEN** l'utente tocca il titolo
- **THEN** l'indirizzo è un campo a fuoco in quella riga, e il testo non si è spostato né ha cambiato corpo

#### Scenario: una scheda della finestrella
- **GIVEN** una topic con la finestra browser minimizzata su due schede
- **WHEN** l'utente fa tasto destro sulla seconda scheda
- **THEN** il foglio della tab di quella scheda è aperto, con «Apri come tab» al primo livello e senza «Questa tab»
- **WHEN** sceglie «Apri come tab»
- **THEN** compare una pane `[data-browser-pane]` nel layout con lo stesso `contextId` e la finestra elenca solo la prima scheda

#### Scenario: il titolo sul telefono
- **GIVEN** un viewport largo 390 px con una chat in primo piano
- **WHEN** l'utente tiene premuto il titolo
- **THEN** il foglio della chat si apre dal basso a tutta larghezza, con Chiudi, Impostazioni della chat e le icone della chat
- **AND** nessun bersaglio è più basso di 44 px e non ci sono voci di disposizione

### Requirement: TABPOS-01 — Le tab stanno in un posto solo, sopra o di lato

Le tab di primo livello SHALL comparire in UN posto solo: nella colonna (default)
o nella barra in alto, a scelta dal menu Vista. Con le tab di lato la barra in
alto NON SHALL esserci, nemmeno a colonna chiusa (25/11: «è o una o l'altra»), e
ciò che serviva della barra SHALL restare raggiungibile dalla riga del titolo: il
foglio della tab con Disposizione, la chiusura. Il «+» no: è in cima alla colonna (PLUS-01).
A colonna chiusa la riga del titolo SHALL tenere la superficie davanti e il
bottone che riapre la colonna.

#### Scenario: il default
- **GIVEN** un client che non ha mai toccato il menu Vista e due chat aperte
- **THEN** nessun `panel-tab-bar` è visibile e le due chat sono righe della colonna con lo sfondo delle tab aperte
- **WHEN** la colonna si chiude
- **THEN** nessun `panel-tab-bar` compare e la riga del titolo tiene la tab davanti

### Requirement: TABPOS-02 — Ogni tab ha tre stati: aperta, chiusa, archiviata

Chiudere una tab di primo livello che tiene qualcosa (chat, progetto, terminale, pagina
web, file) SHALL lasciarne la riga nella colonna senza sfondo, con UN gesto solo.
Una pagina dell'app di cui ce n'è una sola (Account e quote, Impostazioni, Processi) e una
nuova tab in cui non si è aperto niente SHALL chiudersi senza lasciare la riga: non hanno
niente da tenere, e la riga rimasta si legge come una tab che non si chiude.
Una nuova tab con una bozza scritta, un'immagine incollata o un nome dato a mano SHALL tenere la riga.
Un clic sulla riga chiusa SHALL riaprire la tab al suo posto. La riga chiusa
NON SHALL mostrare il cerchio (il cerchio dice «chiudi», e lei è chiusa): SHALL
archiviarsi dal suo menu col tasto destro, o dal glifo d'archivio che compare
sotto il puntatore solo mentre Shift è premuto, e la riga SHALL uscire dalla
colonna. Senza Shift la riga chiusa NON SHALL avere comandi in coda, e i suoi
segnali quieti (l'ora) NON SHALL sbiadire sotto il puntatore. Con
«Chiudere una tab la archivia» acceso dal menu Vista, chiudere SHALL archiviare
come prima. Una chat chiusa DENTRO una finestra di progetto SHALL restare sotto
il suo progetto come riga chiusa, non archiviata. Una chat chiusa il cui record
esce dalla pila delle chiuse (50) SHALL essere archiviata, così sta
nell'archivio e non sparisce fra i due.
Le tab di una finestra di progetto, nell'albero e nella fascia di una fissata,
SHALL avere gli stessi due aspetti: aperta con lo sfondo, chiusa senza; la
fascia SHALL NOT dipingere un riquadro sotto le sue righe, e le sue righe SHALL
avere lo stesso passo di quelle dell'albero.
Una riga chiusa SHALL restare senza sfondo anche sotto il puntatore: lo
sfondo dice «aperta», e nessuno stato della riga chiusa lo prende in prestito.

#### Scenario: una chat di progetto chiusa resta sotto il progetto
- **GIVEN** una chat aperta dentro la finestra del suo progetto, con le opzioni di default
- **WHEN** l'utente preme il cerchio della sua riga
- **THEN** la riga resta sotto il progetto, chiusa, con Shift mostra il glifo d'archivio, e la chat non è archiviata

#### Scenario: dentro una fissata, solo le tab aperte hanno lo sfondo
- **GIVEN** un progetto fissato con due chat aperte, la sua fascia aperta
- **THEN** la fascia non ha sfondo, le due righe sono `open` con lo sfondo e distano 6px
- **WHEN** l'utente preme il cerchio della seconda
- **THEN** la riga diventa `closed` senza sfondo, la prima resta con lo sfondo e la chat non è archiviata

#### Scenario: chiudi, riapri, archivia
- **GIVEN** due chat aperte, con le opzioni di default
- **WHEN** l'utente preme il cerchio della seconda riga
- **THEN** la riga resta con `data-tab-state="closed"`, la tab non è più aperta e la chat non è archiviata
- **WHEN** clicca la riga
- **THEN** la riga torna `open`
- **WHEN** la chiude di nuovo e passa sulla riga chiusa
- **THEN** la riga non ha comandi
- **WHEN** tiene premuto Shift e preme il glifo d'archivio
- **THEN** la riga esce dalla colonna e la chat è archiviata

#### Scenario: archiviare dal tasto destro
- **GIVEN** una chat chiusa, ancora in colonna, e una pagina web chiusa
- **WHEN** l'utente apre il menu col tasto destro di ciascuna e sceglie «Archivia»
- **THEN** la riga esce dalla colonna

#### Scenario: una pagina dell'app e una nuova tab vuota
- **GIVEN** Account e quote, Impostazioni e una nuova tab vuota aperte accanto a una chat, con le opzioni di default
- **WHEN** l'utente preme il cerchio di ciascuna, chat compresa
- **THEN** le tre righe escono dalla colonna, anche dopo un ricarico, e resta solo quella della chat, chiusa

#### Scenario: la riga chiusa sotto il puntatore
- **GIVEN** due chat aperte, la seconda chiusa dal cerchio
- **WHEN** il puntatore sta sulla riga chiusa
- **THEN** la riga non ha sfondo, mentre quella aperta sotto il puntatore lo ha

### Requirement: TABPOS-03 — Le fissate si aprono da sole e non si chiudono

Una tab fissata SHALL essere aperta al caricamento, e NON SHALL chiudersi: il suo
foglio NON SHALL offrire Chiudi (resta «Togli pin»), e ⌘W nella app
SHALL lasciarla aperta con un avviso che dice di rimuoverla dai Fissati. Con
«Le fissate si possono chiudere» acceso dal menu Vista, si chiudono come le
altre e non si riaprono da sole.

#### Scenario: chiudere una fissata
- **GIVEN** una chat fissata e nessuna tab aperta
- **WHEN** l'app si carica
- **THEN** la chat fissata è aperta
- **WHEN** l'utente la mette in primo piano e apre il foglio del titolo
- **THEN** il foglio non ha Chiudi in nessun livello, ha «Togli pin», e la tab resta aperta

### Requirement: TABPOS-04 — Le righe stanno nell'ordine dato a mano

Le righe della colonna SHALL stare nell'ordine in cui l'utente le trascina, e
l'ordine SHALL sopravvivere a un ricaricamento e viaggiare fra i dispositivi con
lo stato della sidebar. Una riga che l'ordine non conosce ancora (una tab appena
aperta) SHALL andare in cima. Una riga che chiede attenzione NON SHALL saltare
in cima: si accende dove sta.

#### Scenario: trascina e ricarica
- **GIVEN** tre chat aperte, in colonna nell'ordine A, B, C
- **WHEN** l'utente trascina C sul bordo alto di A
- **THEN** la colonna mostra C, A, B
- **WHEN** ricarica la pagina
- **THEN** la colonna mostra ancora C, A, B

### Requirement: TABPOS-05 — Automazioni, Agenti, Board e Sistema sono tab come le altre

Le righe-porta di Automazioni, Agenti, Board e Sistema restano nella colonna
anche a tab chiusa. SHALL avere la card selezionata solo quando la loro tab è
quella in primo piano, lo sfondo d'aperta quando è aperta altrove, il cerchio
che chiude la tab, e un menu col tasto destro (o tenendo premuto col dito) con
«Apri» o «Chiudi», più «Fissa» per la Board. Un clic su una voce del menu NON
SHALL arrivare alla riga. Le pagine di utilità (Profilo, Account e quote…)
SHALL avere lo stesso menu, con «Archivia» quando sono chiuse.

#### Scenario: la riga Automazioni
- **GIVEN** una chat aperta e Automazioni chiusa
- **WHEN** l'utente sceglie «Apri» dal tasto destro della riga Automazioni
- **THEN** la riga è aperta e selezionata
- **WHEN** clicca la chat
- **THEN** la riga Automazioni è aperta ma non selezionata
- **WHEN** preme il cerchio della riga
- **THEN** la tab si chiude, la riga resta, e il suo menu offre «Apri»

### Requirement: SPLIT-01 — Un trascinamento divide da qualunque sorgente

The grid and the project window SHALL read one intent from the drop zone, whatever the source (column row, tab, pinned tile, cell header): a cell edge splits on that side, the cell centre shows the pane there, the surface edge inserts a full row or column. A drag that starts in the column SHALL split on an edge exactly like a tab does, opening the pane first when it is closed. No drop SHALL close a pane.

#### Scenario: dalla colonna al bordo destro
- **GIVEN** three open chats, tabs on the side, one cell
- **WHEN** the user drags the row of Beta onto the right edge of the grid
- **THEN** the grid has two cells side by side with Beta on the right and one divider

### Requirement: SPLIT-02 — L'anteprima è l'impronta della pane, con il suo nome

During a drag exactly one indicator SHALL be painted: on an edge, the area the pane will occupy, carrying the icon and name of the dragged item; on the centre, an outline of the cell without a fill. An edge that would exceed the column, row or stack cap (`constants.ts`) SHALL NOT be offered.

#### Scenario: impronta sul bordo destro
- **GIVEN** a grid with one cell
- **WHEN** the user holds a dragged row over the right edge
- **THEN** the preview covers the right half of the cell and shows the row's name

### Requirement: SPLIT-03 — Una cella divisa dice cosa contiene e chi ha il fuoco

When a surface holds more than one cell and the tabs are on the side, every cell SHALL carry a header with the pane's icon and name, the header of the focused cell SHALL be lit, a click on a header SHALL focus its cell, and the header SHALL drag like a tab. With one cell the header SHALL be lit for no cell and carry no cell commands. Cells SHALL be counted on screen: a cell the saved layout keeps for a closed pane SHALL NOT make a lone pane a split cell.

With the tabs on the side the title of the pane in front SHALL be its tab, in a split or alone: the same tab the strip draws, alone, so everything a tab shows comes with it (a browser's icon and commands, the countdown of a close, the loaders and badges); at rest it SHALL read as a title with no fill, under the pointer it SHALL take the tab's fill, and it SHALL drag into a split. A project's window SHALL then draw no bar of its own while it holds one group: its tabs are rows of the column, the project's commands SHALL sit on the title row with the column open or closed, with no "+" (the project's row in the column has it) and with their badges whole, and its body SHALL start under the title with no empty band. Divided into more than one group, each cell of the project SHALL carry only its tab in front, as a title, never the group's other tabs (they are rows of the column); with the tabs on top the cell's bar SHALL list every tab of its group. The column's sections SHALL be islands: each a card of its own, the column with no ground or edge of its own.

#### Scenario: due celle, due testate
- **GIVEN** a grid split in two with tabs on the side
- **THEN** each cell shows a header with its pane's name and only the focused one is lit

#### Scenario: a cell kept for a closed pane
- **GIVEN** one open chat and a saved layout that still names a cell for a closed one
- **THEN** no title is lit and none carries the cell commands

#### Scenario: a divided project names one tab per cell
- **GIVEN** a project with three chats, divided in two cells, the left one holding two of them
- **WHEN** the tabs are on the side
- **THEN** each cell's bar holds exactly one tab, the one in front
- **WHEN** the tabs are on top
- **THEN** the left cell's bar holds both its tabs and the right one its one

#### Scenario: a project's window has only its title
- **GIVEN** the tabs on the side and a project in front, with a chat open inside and its column closed
- **THEN** the title is the chat's tab after the project's (`LAYOUT-TITLE-02`), the project's commands sit on the title row and no "+" does
- **WHEN** the pointer is on the project's piece
- **THEN** it takes the tab's fill
- **WHEN** that piece is dragged to the right edge of a chat beside it
- **THEN** the project lands on the right of that chat

#### Scenario: the column open keeps the commands on the title
- **GIVEN** the tabs on the side and a project in front with its column open
- **THEN** the project's commands sit on the title row, the toggle says the column is open, and each section of the column is a rounded card
- **WHEN** a section's command is pressed
- **THEN** that section opens or closes

#### Scenario: the title is the real tab
- **GIVEN** the tabs on the side and a browser in front
- **THEN** its title carries the browser tab's menu and commands
- **WHEN** a chat is in front and its close is pressed on the title
- **THEN** the title keeps that chat and shows the countdown, and a second press cancels it
- **WHEN** the countdown runs out
- **THEN** the title moves to the tab left

### Requirement: SPLIT-04 — I divisori si usano da tastiera

Every split divider SHALL be focusable, expose its position as `aria-valuenow` (percent of the band), move by 5% per arrow key (1% with Shift) and even out its band on Enter, as it does on double-click.

#### Scenario: freccia destra
- **GIVEN** two cells side by side at 50%
- **WHEN** the divider has focus and the user presses ArrowRight
- **THEN** the left cell is at 55% and the divider reports 55

### Requirement: SPLIT-05 — Disposizione sta in ogni foglio

The sheet of a column row, a tab, the title and a cell header SHALL offer Split right, left, down and up, Zoom, Even out and Remove from split whenever the action applies; a row whose pane is not open SHALL offer Open on the right and Open below.

#### Scenario: foglio della riga
- **GIVEN** tabs on the side and an open chat that shares its cell
- **WHEN** the user opens the sheet of its row
- **THEN** the Layout level lists the four split directions, Zoom, Even out and Remove from split

### Requirement: SPLIT-06 — Il fuoco passa fra le celle da tastiera

Cmd+Option+Arrow SHALL move the focus to the nearest cell in that direction, measured on the cells' geometry; with no cell in that direction nothing SHALL change.

#### Scenario: a destra e poi sotto
- **GIVEN** two cells side by side and one below
- **WHEN** the user presses Cmd+Option+ArrowRight then Cmd+Option+ArrowDown
- **THEN** the focus moves to the right cell and then to the one below

### Requirement: SPLIT-07 — Gli split di un progetto hanno la loro mini mappa

A project row in the column SHALL show the mini map of the splits inside its project window, with the active cell lit, whenever that window holds more than one cell.

#### Scenario: progetto diviso in due
- **GIVEN** a project window split in two
- **THEN** the project's row shows a two-cell mini map with the active cell lit

### Requirement: TABROW-01 — Con le tab di lato la riga in alto ha un passo solo sui quattro lati

With the tabs at the side (the default), from 768px up, the top row of the
window SHALL be a tab button and one `ROW_INSET` (6px) above and below it: 34 +
2 × 6 = 46. Every command it holds SHALL be a tab button (34): in the sidebar
header the column toggle, the bell, Search and «+»; on a cell's title row the
title tab, the project's commands (its column toggle, File, Git, Processi), the
cell's zoom and reattach. Between two commands, and from the last one
to the row's edge, SHALL be the same 6px. The native traffic lights SHALL centre
on that row: the client sends the row's height to the shell
(`set_traffic_lights` with `row`), and the shell centres the disc, not its
frame. With the strip on top the row SHALL stay the strip's 40.

#### Scenario: a project in front, column open
- **GIVEN** tabs at the side, a git project with changes in front, at 768, 1440 and 3440 px
- **THEN** every header button and every title-row command SHALL be 34 tall, 6px from the row's top and bottom, 6px from its neighbour and from the row's end

### Requirement: ROWEXIT-01 — Una riga archiviata esce dalla colonna, non sparisce

A row archived from this window (a chat, or a closed terminal, browser, page or
project) SHALL count down like a close (the fill and the ring, with the rail
kept on screen) and, when the archive lands, SHALL leave as an inert copy that
slides towards the column's edge and fades over `MOTION.fast`, and the rows
below SHALL close the gap only after it, so the two never overprint. The copy
SHALL have no role, name, test id or focus.
Under prefers-reduced-motion nothing SHALL move. A row that stays after the
archive (shown archived, pinned) SHALL NOT play the exit.

#### Scenario: archive a chat from its menu
- **GIVEN** the column with a chat above other rows, ordinary motion preference
- **WHEN** the user archives the chat from its context menu
- **THEN** a copy of the row SHALL fade and slide left where it was, the row below SHALL travel up, and the copy SHALL be gone once played

### Requirement: LAYOUT-43 — Un progetto aperto è una card, e le tre voci di navigazione stanno su una riga

Nella barra laterale un progetto aperto SHALL avvolgere le sue righe figlie in una
card sola (il fondo e il rientro dei pannelli della sidebar di progetto). Il raggio
degli angoli di un progetto SHALL essere lo stesso chiuso e aperto, quello di una
riga (8 px). Le
figlie SHALL avere il nome sulla colonna del nome del progetto, «ora» su una sola
colonna destra. Dentro un progetto SHALL esserci UNA sola distanza fra ciò che è
disegnato, 3 px col mouse e 4 col dito: sotto l'intestazione, fra due righe qualsiasi
(aperta, chiusa, con anteprima, card annidata sotto una chat) e sotto l'ultima riga. Fra
una card e l'altra della colonna SHALL passare il passo della colonna (`COLUMN_GAP`,
6 px). Sul telefono le righe vanno da bordo a bordo come l'intestazione e il loro passo è
44 px, tutto bersaglio, come su ogni schermo toccato col dito. Le altezze sono quelle di
LAYOUT-47. Da 768 px in su il riquadro di una riga SHALL stare 4 px dentro la card per lato, e quello di una chat aperta SHALL essere
più chiaro dell'intestazione in tema chiaro (più tenue in tema scuro). Le righe della
card SHALL finire tutte sulla stessa linea a destra, quelle di primo livello iniziare
sulla stessa linea a sinistra, e una card annidata iniziare sotto il nome della sua
chat. La freccia dell'accordion SHALL stare a
sinistra del titolo (LAYOUT-48).
Un tastino Board SHALL comparire sulla riga del progetto, sulla STESSA linea del
nome (dal 23/12: né sotto-tab né seconda linea; l'altezza della riga non cambia),
a progetto aperto o chiuso, solo se il progetto ha task aperti sulla board. È una
pillola della riga (LAYOUT-47): al più due numeri, le card che
aspettano te e quelle al lavoro, altrimenti quelle aperte; il suo suggerimento dice
il totale e tutti gli stati e un clic apre la kanban filtrata su quel progetto. Un numero non SHALL mai essere tagliato, i comandi
della riga non SHALL mai coprire il tastino, e al tocco la sua area di 44 px non
SHALL prendere spazio al nome. Automazioni,
Agenti e Board SHALL stare su UNA riga di bersagli uguali, alti almeno 44 px col dito e
32 col mouse, 6 px fra l'uno e l'altro, senza andare a capo a 402 px; una voce vuota non
si disegna. Al tocco la freccia del progetto SHALL essere un bersaglio di 44 px.
Le card aperte (in coda, in lavorazione, in revisione) che una chat ha aperto
SHALL essere contate DENTRO la riga di quella chat, accanto al nome (dal
17/12: la chat resta una riga sola, nessuna riga figlia «card»). I suoi sotto-agenti
SHALL essere contati accanto, nella loro pillola (LAYOUT-47). Il conto delle card ha un
colore solo se una aspetta la persona.
Sotto-agenti e card sono i figli della chat e si aprono e chiudono insieme, dalla
freccia o da uno dei due conti: chiusa di partenza, la chat non mostra nessuna riga
figlia e sulla riga restano solo i conteggi; aperta, li mostra sotto la riga, un
livello più in dentro, dentro la card del progetto. Il passaggio SHALL essere
continuo (l'altezza passa per i valori intermedi, nessun salto di più di metà
strada in un frame) e la riga della chat SHALL tenere lo stesso raggio del bordo
aperta, chiusa e durante il passaggio. Una card chiusa, parcheggiata o fallita
non è contata. Ogni riga apre la sua card sulla board.
L'intestazione di un progetto aperto SHALL stare a filo della sua card, senza
margine, come l'intestazione di una sezione nella sidebar di progetto: stesso
bordo sinistro, stesso padding e stessa altezza, entro 1 px. Una voce di navigazione è UNA
riga: glifo, nome e poi i suoi numeri, nell'ordine di ogni riga della colonna, tutti sulla
stessa mezzeria entro 1 px, con il gruppo al centro della voce. Prima ciò che aspetta te e
poi ciò che gira; dove due numeri non ci stanno resta solo ciò che aspetta te, e le parole
stanno nel tooltip. Le voci SHALL essere larghe uguali e i numeri avere la stessa altezza e
forma. Con tre voci sulla riga il glifo torna sopra il nome. Il cerchio che chiude la voce
SHALL stare in fondo, sulla stessa mezzeria: col dito dopo il numero, col mouse al suo posto. Nessun indicatore SHALL
coprire il glifo, né il cerchio un numero.

#### Scenario: aprire un progetto non cambia il raggio
- **GIVEN** un progetto aperto e uno chiuso nella barra laterale
- **WHEN** si misura il raggio della riga chiusa e della card aperta
- **THEN** i due raggi SHALL essere uguali, 8 px

#### Scenario: un progetto con quattro chat e tre task, uno senza task

- **GIVEN** due progetti aperti, uno con quattro chat e tre task, uno senza task
- **WHEN** la barra laterale si disegna a 402, 768 e 1440 px
- **THEN** nessuna figlia esce dalla card del suo progetto, la freccia sta a sinistra
  del titolo, il tastino Board c'è solo nella riga del primo, e le tre voci di
  navigazione stanno alla stessa altezza, ognuna almeno 44x44
- **AND** l'intestazione del progetto aperto ha margine zero e sta a filo della
  card in alto, a sinistra e a destra, con lo stesso padding e la stessa altezza
  dell'intestazione «File» della sidebar di progetto
- **AND** glifo e nome di Automazioni, Agenti e Board stanno alla stessa altezza
  e i due numeri di Board stanno a destra del glifo a 402, 768 e 1440 px, e il
  cerchio di chiusura di Agenti sta accanto al suo glifo
- **AND** a 768 e 1440 px le chat aperte stanno 4 px dentro la card e hanno un fondo
  più chiaro dell'intestazione

#### Scenario: una sola distanza

- **GIVEN** tre progetti nella barra laterale, con chat aperte, chiuse e con anteprima,
  una chat con due card annidate aperte
- **WHEN** la barra laterale si disegna sul telefono (390 px) e sul desktop (1440 px)
- **THEN** ogni distanza verticale misura 6 px: tessere e primo progetto, progetto e
  progetto, intestazione e prima riga, riga e riga, ultima riga e fondo della card
- **AND** le righe della card finiscono sulla stessa linea a destra e le card annidate
  iniziano sotto il nome della loro chat

#### Scenario: una chat che ha aperto due card aperte e una chiusa

- **GIVEN** la prima chat del progetto ha aperto una card in lavorazione, una in coda e una chiusa
- **WHEN** la barra laterale si disegna e si apre il chip delle card di quella chat
- **THEN** c'è un solo chip di card in tutta la barra, nella riga di quella chat, che
  conta 2; aperto, mostra sotto la riga le due card aperte e non quella chiusa, e
  nessuna riga esce dalla card del progetto

### Requirement: LAYOUT-44 — Only main writes screen baselines, and a PR declares the screens it changes

A pull request SHALL NOT commit files under `tests/visual/__screenshots__`: its `screens` job SHALL be red when it does. When its screens differ from the committed baselines, the job SHALL compare the branch with main rendered in the same job, and SHALL be green only if every screen that differs from main is declared in a `tests/visual/expected/*.txt` file added or changed by that pull request (or the pull request carries `aggiorna-screenshot`). The before, after and diff of the branch's change SHALL be posted on the pull request. After a merge the CI SHALL rewrite on main only the declared baselines, SHALL leave an undeclared one untouched with a red run. The `aggiorna-screenshot` label SHALL declare on main only the screens its own pull request changed, as recorded by that pull request's `screens` job (none when there is no record); accepting every screen SHALL take a manual run. It SHALL push to main directly only while the merge queue is empty; with groups in the queue it SHALL enter the baselines as a pull request from `visual-baselines/main` through that queue (when a token whose pull requests start CI is configured), and SHALL NOT open a second one while it is open. That pull request, authored by the refresh bot, is the only one allowed to commit baselines: its `screens` job SHALL be green only if it changes nothing but baselines and consumed declarations, and every committed picture is what the code draws.

#### Scenario: Two pull requests change the same screen
- **GIVEN** two branches that change `visual-desktop/chat.png`, each with its own declaration file
- **WHEN** they are merged one after the other
- **THEN** git merges both without a conflict, and the refresh on main writes a baseline that carries both changes

#### Scenario: An undeclared change behind a stale baseline
- **GIVEN** main already draws a screen differently from its committed baseline
- **AND** a PR that changes another screen without declaring it
- **WHEN** the `screens` job runs
- **THEN** it is red and names only the screen the PR changed

#### Scenario: A branch behind nothing but stale baselines
- **GIVEN** committed baselines older than main and a PR that changes no screen
- **WHEN** the `screens` job runs
- **THEN** it is green

#### Scenario: A labelled pull request beside an undeclared change
- **GIVEN** a merged PR that changed `home.png` without declaring it, and a merged labelled PR that changed only `chat.png`
- **WHEN** the refresh runs on main
- **THEN** it rewrites `chat.png`, leaves `home.png` as it was and is red

#### Scenario: A busy merge queue
- **GIVEN** merge groups in flight
- **WHEN** the refresh has baselines to push
- **THEN** nothing is pushed to main: the baselines enter the queue as a pull request and reach main when it merges

#### Scenario: A hand-made change in the baseline pull request
- **GIVEN** a pull request from `visual-baselines/main` whose picture is not what the code draws, or that changes code
- **WHEN** the `screens` job runs
- **THEN** it is red

