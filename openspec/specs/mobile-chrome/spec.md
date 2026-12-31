## Purpose

La chrome del telefono dopo il giro di feedback del 05/10/2026 (change
`mobile-chrome-feedback`, msg 3862): la riga in alto ha una misura sola e le
sessioni le passano sotto (a riposo la prima sta sotto il titolo), il menu Topics vive nel menu
utente, la fila in basso tiene le sue misure e dentro una chat non c'è (`MOBILE-CHROME-17`), Cerca sta nel design system, «In
attesa» risponde sempre e la matita apre subito una chat nuova. Tutto sotto i
768px; sopra non cambia un pixel.

Sui numeri: le etichette di scenario `MOBILE-CHROME-01..09` di
`tests/e2e/mobile-chrome-bar.spec.ts` sono nate prima di questa capability e
nominano scenari loro (la legge concentrica, la pane Profilo, il velo in alto).
I requisiti qui sotto partono da `MOBILE-CHROME-07` e gli id si leggono nelle
annotazioni `spec` dei test, non nei titoli.

## Requirements

### Requirement: MOBILE-CHROME-07 — La home non ha la riga in alto, i suoi comandi stanno nel Profilo

Sotto i 768px la home SHALL NOT avere una riga in alto (dal 09/12, Attilio: come
l'app di Claude). La lista SHALL partire a `--sat`, con le due porte a filo
(44 px di bersaglio con l'aria dentro) e, scorrendo, le righe SHALL passare sotto la safe area, dietro il vetro
(`MOBILE-CHROME-15`). Nessun comando di quella riga SHALL sparire:
- il menu «Topics» (`sidebar-topics-menu`) e la campanella (`inbox-button`)
  SHALL stare in testa alla pane Profilo (`profile-home-tools`);
- il carico del Mac (`connection-status`) SHALL stare sotto di loro, detto a
  parole accanto al suo pallino; sulla faccia della porta Profilo NON SHALL
  esserci né numero né pallino (dal 25/12). La connessione persa ha la sua riga;
- il foglio dell'Inbox SHALL restare montato, così «Chat ferme» e ogni
  `OPEN_INBOX_EVENT` lo aprono ancora.
Il desktop non cambia.

Il foglio del titolo (che sul telefono È il menu utente) SHALL avere un piano
solo: le stesse quattro righe del menu del desktop, ognuna con la sua pagina (USERMENU-01).

#### Scenario: niente riga in alto, i comandi nel Profilo
- **GIVEN** un viewport da telefono sulla home
- **THEN** non c'è `sidebar-topics-menu`, la prima riga parte a `--sat` + un passo e sulla porta Profilo c'è solo la faccia
- **WHEN** si tocca la porta Profilo
- **THEN** in testa alla pane ci sono «Topics», la campanella e il carico del Mac a parole, e «Topics» apre il foglio del menu utente

#### Scenario: il menu Topics si raggiunge dal menu utente
- **GIVEN** il foglio aperto
- **THEN** la persona, Impostazioni, Sistema e Aiuto e versione si vedono insieme, senza scendere di piano

### Requirement: MOBILE-CHROME-08 — La fila in basso tiene raggi, aria e bilanciamento

Sotto i 768px, dove la fila c'è (`MOBILE-CHROME-17`), su 390x844 con la fascia dell'home indicator, la fila
(`MobileChromeBar`) SHALL tenere la geometria misurata: il primo e l'ultimo
tasto SHALL avere il raggio basso esterno sopra 12px (concentrico, da
`safeAreaArc`), fra i tasti e fra i due estremi e il bordo dello schermo
e fra i tasti e il fondo dello schermo SHALL esserci lo stesso PASSO (6px, dal
08/12; prima stavano a filo) e sopra i tasti l'aria SOPRA (6px), il glifo di ogni tasto SHALL stare al centro del tasto
(±1px su entrambi gli assi) e la parola SHALL stare sotto il glifo, fuori dal
flusso, con aria misurabile fra il glifo e il fondo del tasto.

#### Scenario: raggi, aria e glifi al centro
- **GIVEN** un viewport da telefono con la fascia forzata a 34px e il raggio a 55px
- **THEN** il basso esterno del primo e dell'ultimo tasto è sopra 12px
- **AND** fra un tasto e l'altro, ai due lati e sotto ci sono 6px (±1) e sopra i tasti 6px (±1)
- **AND** ogni glifo è al centro del suo tasto (±1px) con la parola sotto

### Requirement: MOBILE-CHROME-09 — Il toggle Cerca sta al passo degli altri tasti

Sotto i 768px la distanza del tasto Cerca dai vicini SHALL essere la distanza
fra gli altri tasti: un PASSO unico, misurato sia fra i bordi che fra i centri
dei glifi (±1px).

#### Scenario: Cerca equidistante
- **GIVEN** un viewport da telefono con la fascia forzata a 34px e il raggio a 55px
- **THEN** il buco fra Cerca e il vicino è il buco fra gli altri (±1px)
- **AND** il passo fra il centro del glifo di Cerca e quello del vicino è il passo fra gli altri centri (±1px)

### Requirement: MOBILE-CHROME-10 — Cerca sta nel design system e dentro la safe area

Sotto i 768px Cerca SHALL aprirsi nel foglio unico delle porte della barra
(`DoorSheet`, lo stesso di «Chat ferme» e «Nuova»), col campo di ricerca del
design system sotto l'header, e il contenuto SHALL stare dentro la safe area:
il foglio parte sotto `--sat`, l'ultima riga sta sopra l'indicatore (`--sab`).

#### Scenario: foglio delle porte e contenuto nella safe area
- **GIVEN** un viewport da telefono con `--sat` a 24px e `--sab` a 34px
- **WHEN** si apre Cerca
- **THEN** si apre il foglio delle porte (`data-door-sheet`), non una pagina a schermo pieno
- **AND** il fondo computato del foglio è quello della superficie del design system (`glass-surface`), mai un altro grigio
- **AND** il foglio sta a 6px dal vetro in basso e ai lati
- **AND** il foglio e il campo stanno sotto `--sat` e l'ultima riga sta sopra l'indicatore
- **AND** il foglio si chiude dal suo bottone di chiusura

### Requirement: MOBILE-CHROME-11 — «Chat ferme» risponde sempre, a coda vuota apre l'Inbox

Sotto i 768px la porta «Chat ferme» SHALL essere sempre abilitata: con la coda
fa il passo di ⌘J (CHAT-WAIT-04, provato lì), a coda vuota SHALL aprire la
pagina Da guardare (il Now dell'Inbox) invece di restare muta. A coda vuota la
porta SHALL chiamarsi «Da guardare» e portare il numero della campanella;
il Profilo non lo ripete mai (MOBILE-CHROME-16). Il nome accessibile SHALL portare il numero,
zero compreso.

#### Scenario: a coda vuota apre il Now
- **GIVEN** un viewport da telefono e nessuna chat in attesa
- **THEN** la porta è abilitata
- **WHEN** la si tocca
- **THEN** si apre il pannello Inbox sul Now

#### Scenario: a coda vuota dice quante cose ci sono dentro
- **GIVEN** un viewport da telefono, nessuna chat in attesa e due card in revisione che aspettano la persona
- **THEN** la porta dice «Da guardare» col numero della campanella, e il foglio che apre conta lo stesso numero

### Requirement: MOBILE-CHROME-14 — «Chat ferme» non resta mai vuota

Sotto i 768px il foglio che «Chat ferme» apre SHALL dire sempre in che fase è:
mentre il suo pezzo di codice viaggia SHALL mostrare lo stato di caricamento
del design system (`LoadingState`, `data-loading`), se il pezzo non arriva
SHALL mostrare l'errore (`ErrorState`, `data-error`) con un tasto Riprova che
ricarica, e a pezzo arrivato il Now; senza nulla in attesa lo stato vuoto del
design system (`EmptyState`, `data-empty`). Un foglio aperto senza nessuna di
queste fasi è il difetto.

#### Scenario: rete lenta, poi un errore, poi Riprova
- **GIVEN** un viewport da telefono e il pezzo del pannello rallentato
- **WHEN** si tocca «Chat ferme»
- **THEN** entro un secondo il foglio mostra lo stato di caricamento
- **WHEN** il pezzo fallisce
- **THEN** il foglio mostra l'errore con Riprova
- **WHEN** si tocca Riprova e il pezzo arriva
- **THEN** il foglio mostra il Now

### Requirement: MOBILE-CHROME-12 — La matita apre subito una chat, tenuta premuta apre il menu

Sotto i 768px la porta di creazione (`pane-add-menu-trigger`, glifo `Pencil`)
SHALL aprire subito una chat nuova al tap — il cassetto si chiude e davanti va
una chat senza righe (le bozze sono scratch locali e non si leggono dal
server: la prova è che ogni chat esistente ha una riga e questa no) — e SHALL
aprire l'intero menu «+» (lo stesso elenco del desktop, non un sottoinsieme)
alla pressione lunga, senza aprire nessuna chat.

#### Scenario: tap apre la bozza, pressione lunga apre il menu
- **GIVEN** un viewport da telefono col cassetto aperto e ogni chat con una riga
- **WHEN** si tocca la matita
- **THEN** il cassetto si chiude e davanti va una chat senza righe, senza menu
- **WHEN** invece la si tiene premuta
- **THEN** si apre il menu «+» con le sue righe e nessuna chat si apre

### Requirement: MOBILE-CHROME-13 — Il telefono non scorre mai di lato, e gli avvisi sopra la barra galleggiano

Sotto i 768px, a 375 e a 402 di larghezza, nessuna vista principale (home,
chat, progetto, task, in attesa, cerca, profilo, impostazioni) SHALL avere la
pagina più larga del vetro: `scrollWidth` del documento e del body SHALL
restare entro `clientWidth`, e nessun contenitore che scorre di lato SHALL
essere più largo del vetro. Una riga di codice più lunga dello schermo SHALL
scorrere dentro il suo blocco, non la pagina. Gli avvisi sopra la barra in basso
(limite dell'account, riconnessione, dati in cache) SHALL galleggiare da soli,
senza una lastra a tutta larghezza dietro, a un passo della barra (6px) dai
lati e dalla barra; in una chat, sopra il campo (`MOBILE-CHROME-17`).

#### Scenario: nessuna vista scorre di lato
- **GIVEN** un viewport da telefono largo 375 o 402
- **WHEN** si apre ciascuna vista principale
- **THEN** la pagina non è più larga del vetro

#### Scenario: il codice lungo scorre nel suo blocco
- **GIVEN** una chat con una riga di codice di 400 caratteri
- **WHEN** la si apre sul telefono
- **THEN** il blocco di codice scorre di lato e la pagina no

### Requirement: MOBILE-CHROME-15 — Il contenuto passa sotto il chrome senza sfumare, il titolo va a capo

Sotto i 768px ciò che scorre SHALL passare dietro la riga del titolo e dietro l'orologio, fino in cima allo schermo,
con lo stesso meccanismo del computer (`CHROME-UNDER-01`), in ogni pane e dentro un progetto. NON SHALL esserci
nessuna maschera né sfumatura verticale sotto la testata, sotto i tasti in basso o sopra il campo (30/12).
Il vetro della testata SHALL comparire solo mentre qualcosa passa dietro,
SHALL finire netto col piede della riga e a riposo NON SHALL notarsi (`CHROME-UNDER-02`). Il titolo SHALL restare almeno
a 4,5:1 anche sopra codice, in chiaro e in scuro. La lista della home, che non ha testata, SHALL avere lo stesso vetro
alto quanto la safe area.

In basso: dietro la fila dei tasti SHALL esserci lo stesso vetro, alto quanto la fila, così fra un tasto e l'altro non
si legge mezza riga; nella chat il testo SHALL passare dietro il campo e NON SHALL ricomparire sotto; nei fogli delle
porte la lista SHALL arrivare al bordo del foglio, con l'ultima riga sopra l'indicatore.

A riposo la prima riga SHALL essere intera sotto la testata, senza lo spazio che serviva alla sfumatura. Sul telefono la
ricerca della board resta ferma sotto il titolo, e le card SHALL passare dietro a lei e alla testata.

Restano le sfumature che dicono «c'è altro»: di lato (titoli lunghi, colonne della board, tasti su una riga) e in fondo
a un menu (`MENU-05`).

Il titolo SHALL cominciare dopo il tasto che apre la colonna, con nomi corti e lunghi. Il nome della superficie usato
come titolo sul telefono SHALL andare a capo invece di troncarsi, al massimo due righe e poi i puntini, senza far
crescere la riga. La tab-titolo della cella sul desktop SHALL stare su una riga (`LAYOUT-TITLE-01`).

#### Scenario: titolo lungo su due righe
- **GIVEN** un viewport 402x874 e una chat con un nome lungo
- **THEN** il titolo occupa due righe, non supera l'altezza della riga e finisce coi puntini oltre la seconda

#### Scenario: niente sfuma, e il vetro c'è solo con qualcosa dietro
- **GIVEN** una chat lunga, un file, la bacheca, il Profilo e Consumi su un telefono con l'orologio
- **THEN** nessun contenitore che scorre ha una maschera verticale, e in cima non c'è vetro
- **WHEN** si scorre
- **THEN** il testo passa dietro il titolo e dietro l'orologio, e il vetro li copre tutti e due fino al piede della riga
- **WHEN** si torna in cima
- **THEN** il vetro non c'è più

#### Scenario: sotto il campo di una chat
- **GIVEN** una chat scorsa a metà
- **THEN** sotto il campo non si vede testo

### Requirement: MOBILE-CHROME-18 — Un link aperto sul telefono mostra la cosa, non la colonna

Sotto i 768px l'apertura di un link a una tab (`/tab/…`, `/topic/…`, dalla barra
degli indirizzi, da una notifica o da una chat) SHALL chiudere la colonna, così
davanti resta ciò che il link indica: chat, terminale, progetto, file, pagina.
SHALL farlo una volta sola, alla prima apertura: le ripetizioni dell'avvio
(`BootDeepLinkResolver`) NON SHALL chiudere una colonna riaperta a mano. Un link
a qualcosa che non esiste più NON SHALL muovere la colonna.

#### Scenario: colonna rimasta aperta
- **GIVEN** un viewport da telefono con la colonna lasciata aperta, o un dispositivo al primo avvio
- **WHEN** si apre il link di una chat, di un progetto o di un file
- **THEN** la colonna è chiusa e il titolo in alto è quello della cosa

#### Scenario: colonna riaperta a mano
- **GIVEN** un link appena aperto e la colonna riaperta col dito
- **WHEN** arriva dal server un'altra onda di stato
- **THEN** la colonna resta aperta
