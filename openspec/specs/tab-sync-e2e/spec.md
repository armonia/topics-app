## ADDED Requirements

### Requirement: TAB-SYNC-01 — Tab State Persistence Across Reload

The system SHALL persist open tabs to the server and restore them after page reload, ensuring no tab loss.

#### Scenario: Open tabs survive page reload
- **GIVEN** the user has multiple tabs open in the tab bar
- **WHEN** the user reloads the page
- **THEN** all previously open tabs reappear in the tab bar
- **AND** the active tab is restored to the one that was active before reload

#### Scenario: Closing a tab persists after reload
- **GIVEN** the user closes a tab from the tab bar
- **WHEN** the user reloads the page
- **THEN** the closed tab does not reappear
- **AND** only the remaining tabs are shown

#### Scenario: Tab order persists after reload
- **GIVEN** the user has reordered tabs via drag-and-drop
- **WHEN** the user reloads the page
- **THEN** the tabs appear in the reordered sequence

#### Scenario: Server receives tab state update via API
- **GIVEN** the user opens a new tab
- **WHEN** the debounced sync fires
- **THEN** a PUT request is sent to `/api/ui-state` with the updated panel state

### Requirement: TAB-SYNC-02 — WebSocket Cross-Client Tab Sync

The system SHALL broadcast tab state changes via WebSocket so that other connected clients receive updates.

#### Scenario: Tab opened in one context appears in another
- **GIVEN** two browser contexts are connected to the app
- **WHEN** context A opens a new pane tab
- **THEN** context B receives a `ui-state:updated` WebSocket message
- **AND** context B's tab bar reflects the new tab

#### Scenario: Tab closed in one context is removed in another
- **GIVEN** two browser contexts are connected to the app with the same tabs open
- **WHEN** context A closes a tab
- **THEN** context B receives the updated state via WebSocket
- **AND** context B no longer shows the closed tab

### Requirement: TAB-SYNC-03 — Preview (Transient) Tab Behavior

The system SHALL support preview tabs that are replaced when opening another item, and can be pinned by double-clicking.

#### Scenario: Single-click opens a preview tab
- **GIVEN** the user single-clicks a topic in the sidebar
- **WHEN** the topic opens as a tab
- **THEN** the tab appears with italic styling indicating it is a preview tab

#### Scenario: Preview tab is replaced by next single-click
- **GIVEN** a preview tab is open for topic A
- **WHEN** the user single-clicks topic B in the sidebar
- **THEN** the preview tab switches to topic B
- **AND** topic A's tab is no longer visible

#### Scenario: Double-click pins a preview tab
- **GIVEN** a preview tab is open for a topic
- **WHEN** the user double-clicks the tab
- **THEN** the tab loses its italic preview styling
- **AND** opening another topic creates a new preview tab instead of replacing the pinned one

### Requirement: PRESENCE-10 — «Aperto altrove» esclude ME, e una finestra non è mai vuota

L'elenco di ciò che è aperto ALTROVE SHALL ESCLUDERE questa finestra: un discorso
aperto QUI non è aperto altrove.

L'esclusione SHALL avvenire per identificativo E per ETICHETTA: l'identificativo
vive in una memoria che si svuota, e la stessa finestra può annunciarsi con
identificativi diversi — è così che la sezione delle finestre ne mostrava quattro
dove ce n'era una. Un'etichetta assente o vuota NON SHALL filtrare niente, o
tutto collasserebbe.

Una finestra SHALL essere descritta da OGNI scheda che annuncia, non solo dalle
chat: alcune finestre annunciavano zero discorsi e la riga si disegnava come un
titolo sopra il nulla. Una finestra che NON annuncia schede SHALL ripiegare sui
suoi discorsi, non sul nulla; un elenco di schede VUOTO SHALL valere «non ha
annunciato», non «finestra vuota».

L'insieme annunciato SHALL SOSTITUIRE il precedente, non fondersi.

Quando lo stesso discorso è aperto in due altre finestre SHALL vincere la prima
vista. Una finestra senza etichetta NON SHALL essere raggiungibile.

#### Scenario: la stessa finestra con due identificativi
- **GIVEN** un annuncio con la mia etichetta e un altro identificativo
- **THEN** NON SHALL essere considerata un'altra finestra

#### Scenario: una finestra di soli terminali
- **GIVEN** una finestra che non annuncia chat
- **THEN** SHALL comunque essere descritta

### Requirement: PRESENCE-11 — Due avvisi in pagina con lo STESSO segnale si sostituiscono

Due avvisi in pagina che portano lo STESSO segnale SHALL SOSTITUIRSI, e il nuovo
SHALL andare in fondo: sono UNA cosa da guardare — la stessa regola che le
notifiche di sistema applicano — e senza la sostituzione una conversazione lunga
lascia in pagina una colonna di cartelli identici.

Segnali DIVERSI SHALL restare avvisi diversi. Senza segnale ogni avviso SHALL
essere suo: due anonimi NON SHALL mangiarsi a vicenda.

Chiudere un avviso SHALL togliere SOLO quello.

#### Scenario: due fine-turno dello stesso discorso
- **GIVEN** lo stesso segnale due volte
- **THEN** SHALL restare un avviso solo, in fondo

#### Scenario: due avvisi anonimi
- **GIVEN** nessun segnale dichiarato
- **THEN** SHALL restare entrambi

### Requirement: PRESENCE-14 — Ogni avviso in pagina ha il SUO tempo, e la colonna ha un tetto

Ogni avviso in pagina SHALL avere una scadenza PROPRIA: due segnali arrivati a
mezzo secondo di distanza SHALL sparire a mezzo secondo di distanza. L'arrivo di
un avviso NUOVO NON SHALL rimettere in vita quelli già in corsa — con una
scadenza sola per l'intera lista, tre avvisi a t=0/3/6 morivano tutti insieme a
t=14 invece che a 8/11/14, e un avviso vecchio di quasi otto secondi tornava ad
averne otto ogni volta che ne arrivava un altro.

Uno STESSO segnale mostrato di nuovo SHALL ripartire da capo: è una notizia
nuova, non il residuo della precedente.

Un avviso CHIUSO — a mano o dal suo tempo — NON SHALL lasciare una scadenza che
scatta a vuoto, e chiudere la pagina NON SHALL lasciare niente a ticchettare.

La colonna SHALL avere un TETTO: una raffica di avvisi con etichetta per-task non
ha nulla che la freni, e senza tetto la lista cresce finché copre la finestra.
Oltre il tetto SHALL restare i più recenti.

#### Scenario: tre avvisi a distanza di tre secondi
- **GIVEN** tre avvisi mostrati a t=0, t=3 e t=6 con scadenza di otto secondi
- **THEN** SHALL sparire a 8, 11 e 14, uno per volta

#### Scenario: raffica oltre il tetto
- **GIVEN** più avvisi del tetto
- **THEN** SHALL restare il numero massimo, e SHALL essere gli ultimi arrivati

### Requirement: PRESENCE-12 — Quattro socket con la stessa etichetta sono UNA finestra

I socket che non hanno mai ANNUNCIATO un identificativo di finestra SHALL essere
saltati. Identificativi DUPLICATI — la corsa di una riconnessione — SHALL
collassare sul primo. Ogni voce SHALL portare il client, l'etichetta, se è
staccata, i suoi argomenti e il fuoco. Togliere un socket dall'ingresso SHALL
toglierlo dall'istantanea: si guarisce da sé.

Un socket NON VIVO NON SHALL essere una finestra.

**Più socket vivi con la STESSA etichetta di finestra SHALL essere UNA finestra
sola**, e fra gli omonimi SHALL vincere quello dichiarato. Il collasso SHALL
tenere i dati del sopravvissuto, e un socket MORTO NON SHALL tenere in vita
l'etichetta di uno vivo.

**Il ramo web NON SHALL collassare**: senza etichetta, più schede SONO più
finestre davvero. Etichette DIVERSE SHALL restare finestre diverse — una staccata
è una finestra vera.

Le tab SHALL attraversare l'istantanea INTATTE, e un socket che non ne annuncia
nessuna SHALL riportare «non dichiarato», non un elenco vuoto: sono due cose
diverse.

#### Scenario: quattro socket, una etichetta
- **GIVEN** quattro socket vivi con la stessa etichetta
- **THEN** SHALL uscire una finestra sola

#### Scenario: più schede web senza etichetta
- **GIVEN** socket senza etichetta di finestra
- **THEN** SHALL restare finestre distinte

### Requirement: PRESENCE-13 — Due superfici, UN numero: non possono divergere per costruzione

La presenza esterna diceva «sedici sessioni aperte» contando righe di argomenti
non archiviati, che sono CONTENITORI; la barra di stato mostrava le sessioni
della flotta, che sono PROCESSI con un identificativo. E le sessioni avviate
FUORI da qui non comparivano in nessuna delle due.

**Nessuno dei due numeri era sbagliato per conto suo**, ed è esattamente per
questo che nessuna prova poteva prenderlo: ognuno era coerente con sé stesso, e
solo guardandoli insieme si vedeva che rispondevano a due domande diverse con lo
stesso nome.

Entrambe le superfici SHALL leggere la STESSA funzione, con gli STESSI ingressi.
La garanzia SHALL essere STRUTTURALE e non una coincidenza di valori: «oggi i due
numeri coincidono» si può provare solo accendendo il servizio esterno, mentre
«non possono divergere» si prova qui.

NESSUN secondo CONTEGGIO degli argomenti aperti SHALL esistere fuori dalla fonte
comune: è la forma esatta in cui il difetto tornerebbe. Una lettura che non è un
conteggio — una pulizia che seleziona degli identificativi — NON SHALL essere
scambiata per un secondo contatore: un cancello che grida sul falso insegna a
ignorarlo.

I contenitori e i processi SHALL restare due numeri con due nomi, e NON SHALL
sommarsi: sommare processi a un conteggio di contenitori peggiora una misura
sbagliata invece di correggerla.

#### Scenario: una superficie smette di leggere la fonte comune
- **GIVEN** un conteggio locale al posto della chiamata condivisa
- **THEN** la verifica SHALL fallire

#### Scenario: una pulizia che seleziona argomenti non archiviati
- **GIVEN** una query che legge senza contare
- **THEN** NON SHALL essere segnalata come secondo contatore

### Requirement: PANE-STORE-CRASH-01 — A close the server never received survives a WebContent crash

A pane close that could not reach the server (server unreachable, write retries exhausted) SHALL stay closed after the renderer crashes and the app is reopened. The page SHALL keep a durable marker that a local edit is owed to the server and, at the next boot, SHALL push the local snapshot once the server has hydrated it, instead of showing the server's older copy with the tab back. A conflict answer (409) SHALL clear the marker.

#### Scenario: Close with the server down, crash, reopen
- **GIVEN** a browser tab closed while every pane-store write fails for 30 s
- **WHEN** the WebContent crashes and the app is reopened with the server back
- **THEN** the closed tab SHALL NOT reappear and its sibling SHALL still be there
