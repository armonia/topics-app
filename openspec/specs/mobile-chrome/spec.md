## Purpose

La chrome del telefono dopo il giro di feedback del 05/10/2026 (change
`mobile-chrome-feedback`, msg 3862): la riga in alto ha una misura sola e le
sessioni le passano sotto (a riposo la prima sta sotto il titolo), il menu Topics vive nel menu
utente, la fila in basso tiene le sue misure, Cerca sta nel design system, «In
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
l'app di Claude). La lista SHALL partire a `--sat` più un passo della colonna
(`COLUMN_GAP`) e, scorrendo, le righe SHALL passare sotto la safe area sfumando
(`MOBILE-CHROME-15`). Nessun comando di quella riga SHALL sparire:
- il menu «Topics» (`sidebar-topics-menu`) e la campanella (`inbox-button`)
  SHALL stare in testa alla pane Profilo (`profile-home-tools`);
- il pallino del carico (`connection-status`) SHALL stare sulla porta Profilo
  della fila in basso, sempre montato;
- il foglio dell'Inbox SHALL restare montato, così «In attesa» e ogni
  `OPEN_INBOX_EVENT` lo aprono ancora.
Il desktop non cambia.

Il foglio del titolo (che sul telefono È il menu utente) SHALL avere due
piani: la radice con l'identità, la voce «Topics» (`user-menu-topics-entry`) e
lo stato, e il piano Topics con le righe e la riga «Indietro»
(`user-menu-topics-back`). Una richiesta per Aspetto, Notifiche o Vista SHALL
aprire il foglio già sceso al piano Topics.

#### Scenario: niente riga in alto, i comandi nel Profilo
- **GIVEN** un viewport da telefono sulla home
- **THEN** non c'è `sidebar-topics-menu`, la prima riga parte a `--sat` + un passo e la porta Profilo porta `connection-status`
- **WHEN** si tocca la porta Profilo
- **THEN** in testa alla pane ci sono «Topics» e la campanella, e «Topics» apre il foglio del menu utente

#### Scenario: il menu Topics si raggiunge dal menu utente
- **GIVEN** il foglio aperto alla radice
- **WHEN** si tocca la voce «Topics»
- **THEN** si vedono la riga «Indietro» e le righe dei topics
- **WHEN** si tocca «Indietro»
- **THEN** si torna alla radice (voce «Topics» e stato visibili)

### Requirement: MOBILE-CHROME-08 — La fila in basso tiene raggi, aria e bilanciamento

Sotto i 768px, su 390x844 con la fascia dell'home indicator, la fila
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
(`DoorSheet`, lo stesso di «In attesa» e «Nuova»), col campo di ricerca del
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

#### Scenario: niente dentro il foglio esce dai lati, niente sezioni vuote in Cerca
- **GIVEN** un viewport da telefono a 375 e a 402, con progetti e una coda In attesa piena
- **WHEN** si apre una delle tre porte (Cerca, In attesa, Nuova)
- **THEN** nessun bersaglio (chip, bottone, riga) attraversa i lati del foglio e nessuna striscia scorre di lato
- **AND** Cerca mostra i progetti che conosce e mai una sezione «Ultimi progetti» vuota con «Nessun progetto»

### Requirement: MOBILE-CHROME-11 — «In attesa» risponde sempre, a coda vuota apre l'Inbox

Sotto i 768px la porta «In attesa» SHALL essere sempre abilitata: con la coda
fa il passo di ⌘J (CHAT-WAIT-04, provato lì), a coda vuota SHALL aprire la
pagina In attesa (il Now dell'Inbox) invece di restare muta. Il nome
accessibile SHALL portare il numero, zero compreso.

#### Scenario: a coda vuota apre il Now
- **GIVEN** un viewport da telefono e nessuna chat in attesa
- **THEN** la porta è abilitata
- **WHEN** la si tocca
- **THEN** si apre il pannello Inbox sul Now

### Requirement: MOBILE-CHROME-14 — «In attesa» non resta mai vuota

Sotto i 768px il foglio che «In attesa» apre SHALL dire sempre in che fase è:
mentre il suo pezzo di codice viaggia SHALL mostrare lo stato di caricamento
del design system (`LoadingState`, `data-loading`), se il pezzo non arriva
SHALL mostrare l'errore (`ErrorState`, `data-error`) con un tasto Riprova che
ricarica, e a pezzo arrivato il Now; senza nulla in attesa lo stato vuoto del
design system (`EmptyState`, `data-empty`). Un foglio aperto senza nessuna di
queste fasi è il difetto.

#### Scenario: rete lenta, poi un errore, poi Riprova
- **GIVEN** un viewport da telefono e il pezzo del pannello rallentato
- **WHEN** si tocca «In attesa»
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
lati e dalla barra.

#### Scenario: nessuna vista scorre di lato
- **GIVEN** un viewport da telefono largo 375 o 402
- **WHEN** si apre ciascuna vista principale
- **THEN** la pagina non è più larga del vetro

#### Scenario: il codice lungo scorre nel suo blocco
- **GIVEN** una chat con una riga di codice di 400 caratteri
- **WHEN** la si apre sul telefono
- **THEN** il blocco di codice scorre di lato e la pagina no

### Requirement: MOBILE-CHROME-15 — Il contenuto sfuma sotto il chrome, il titolo va a capo

Sotto i 768px ogni lista che scorre sotto il chrome (trascritto della chat,
lista della home, `.scroll-under-chrome`: Profilo, Dashboard, Board) SHALL
portare una maschera a gradiente (`mask-image`) che nasconde il contenuto sotto
il chrome e lo sfuma con una curva ammorbidita per `--edge-fade` (10 passi di
`--spacing`), invece di tagliarlo o lasciarlo leggibile a metà. Riferimento:
l'app iOS di Claude (header e compositore come pillole senza lastra, il
trascritto che sfuma sotto). La riga delle pane SHALL NOT avere un fondo: il
trascritto sotto il titolo è già a trasparenza zero.

Il nome della superficie usato come titolo (la riga sul telefono, la tab-titolo
della cella sul desktop) SHALL andare a capo invece di troncarsi, al massimo
due righe e poi i puntini, senza far crescere la riga.

#### Scenario: titolo lungo su due righe e sfumatura presente
- **GIVEN** un viewport 402x874 e una chat con un nome lungo
- **THEN** il titolo occupa due righe, non supera l'altezza della riga e finisce coi puntini oltre la seconda
- **AND** il trascritto ha una `mask-image` a gradiente che è trasparente in cima, e la riga delle pane ha fondo trasparente
