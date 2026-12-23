## ADDED Requirements

### Requirement: LAYOUT-USAB-01 — Una stima rivista si mostra come prima → dopo, con il progresso

Dove l'app mostra il tempo stimato di un lavoro (riga di lavoro della tab, conto alla rovescia della
card sulla board) e la stima è stata rivista, SHALL mostrare la stima di prima, quella di adesso e il
progresso attuale rispetto alla nuova stima (es. «40 → 65 min · 28 di 65»), con una barra o una
frazione, al posto del testo «stima rivista» (`workLine.revised`, `board.countdown.leftRevised`).
L'hover SHALL dire quando e perché la stima è cambiata, se il motivo è noto.

#### Scenario: Stima rivista sulla card
- **GIVEN** una card stimata 40 minuti, rivista a 65 minuti, in corso da 28 minuti
- **WHEN** la card è mostrata sulla board
- **THEN** il conto alla rovescia mostra «40 → 65 min» e il progresso «28 di 65»
- **AND** la parola «rivista» da sola non compare

#### Scenario: Stima rivista sulla tab
- **GIVEN** la stessa card aperta in una tab
- **WHEN** la riga di lavoro della tab è visibile
- **THEN** mostra lo stesso «40 → 65 min» e lo stesso progresso della card

### Requirement: LAYOUT-USAB-02 — Il titolo della tab usa lo spazio che c'è

Il titolo di una tab SHALL adattarsi allo spazio disponibile: con spazio libero nella barra SHALL essere intero su una riga; quando lo spazio manca SHALL ridursi togliendo prima i prefissi poco informativi e poi troncando in fondo, con il titolo intero all'hover. Una larghezza fissa che manda il titolo su due righe mentre la barra ha spazio libero SHALL NOT esistere.

#### Scenario: Titolo intero con spazio libero
- **GIVEN** una sola tab aperta, «Sotto-argomento: testata del turno», a 1440 px
- **WHEN** la barra è mostrata
- **THEN** il titolo è intero, su una riga, senza ellissi

#### Scenario: Riduzione ordinata quando lo spazio manca
- **GIVEN** dodici tab aperte a 1024 px
- **WHEN** la barra è mostrata
- **THEN** ogni titolo sta su una riga
- **AND** ogni titolo troncato ha il titolo intero nel suo tooltip

### Requirement: LAYOUT-USAB-03 — I sotto-livelli hanno un breadcrumb interattivo in alto

Una vista annidata (sotto-argomento, card figlia, sotto-agente aperto, file dentro cartelle) SHALL mostrare in alto un breadcrumb interattivo come quello di VS Code: un segmento per livello, ogni segmento tranne l'ultimo cliccabile, un menu dei fratelli sul separatore. SHALL essere lo stesso componente del breadcrumb del file explorer (`Editor/BreadcrumbNav.tsx`).

#### Scenario: Breadcrumb di un sotto-argomento
- **GIVEN** il sotto-argomento «Testata del turno» figlio di «Rifinitura usabilità chat e sidebar»
- **WHEN** il sotto-argomento è aperto
- **THEN** in alto compare «Rifinitura usabilità chat e sidebar › Testata del turno»
- **WHEN** si clicca «Rifinitura usabilità chat e sidebar»
- **THEN** si apre il genitore

#### Scenario: Stesso componente del file explorer
- **GIVEN** un file aperto in `client/src/components`
- **WHEN** il suo breadcrumb è mostrato
- **THEN** ha lo stesso componente, la stessa altezza e lo stesso separatore del breadcrumb del sotto-argomento

### Requirement: LAYOUT-USAB-04 — Le tab mostrano git, processi, file e budget quando c'è spazio

Una tab SHALL mostrare, quando la barra ha spazio, indicatori compatti di modifiche git, processi vivi, file aperti e uso del budget (es. «1%/30%»), ognuno con un tooltip che dice cosa conta. Al restringersi dello spazio SHALL cadere nell'ordine file, processi, git, budget per ultimo, senza spingere il titolo sotto la sua larghezza minima.

#### Scenario: Indicatori con spazio
- **GIVEN** una tab di un progetto con 3 file modificati, 2 processi vivi e budget speso all'1% su un limite del 30%
- **WHEN** la barra ha spazio a 1440 px
- **THEN** la tab mostra gli indicatori git «3», processi «2» e budget «1%/30%», ciascuno con tooltip

#### Scenario: Caduta ordinata
- **GIVEN** la stessa tab con dieci tab accanto
- **WHEN** lo spazio si restringe
- **THEN** cadono nell'ordine file, processi, git, e il budget resta finché il titolo ha la sua larghezza minima

### Requirement: LAYOUT-USAB-05 — I tre pulsanti in cima alla sidebar sono tre, uguali e allineati

In cima alla sidebar SHALL esserci sempre i tre accessi Automazioni, Agenti e Board, in quest'ordine, con larghezza e altezza uguali, icona ed etichetta sugli stessi assi e spaziature pari a un passo del design system. Un accesso senza contenuti SHALL restare al suo posto con il suo stato vuoto; con la sidebar stretta le etichette cadono tutte insieme.

#### Scenario: Tre tile uguali
- **GIVEN** la sidebar aperta a 1440 px, senza agenti configurati
- **WHEN** la cima della sidebar è mostrata
- **THEN** ci sono tre tile Automazioni, Agenti, Board, in quest'ordine
- **AND** hanno larghezza e altezza uguali entro 1 px e i centri delle icone sulla stessa riga

### Requirement: LAYOUT-USAB-06 — A 375 il titolo in testata non va sotto il pulsante della sidebar

A 375 px il titolo della testata SHALL cominciare dopo il pulsante della sidebar, con il passo del
design system fra i due, e SHALL NOT sovrapporsi al suo rettangolo. Oggi il titolo comincia dentro il
pulsante (riquadro D11, 375).

#### Scenario: Nessuna sovrapposizione
- **GIVEN** un topic dal titolo lungo aperto a 375 px
- **WHEN** la testata è mostrata
- **THEN** il rettangolo del titolo non interseca quello del pulsante della sidebar

### Requirement: LAYOUT-USAB-07 — La testata dice sempre in quale topic sei

Quando un topic legato a un progetto apre il pannello dei file, la testata SHALL continuare a mostrare
il titolo del topic; il nome del progetto o della cartella SHALL comparire come segmento del
breadcrumb (LAYOUT-USAB-03), non al posto del titolo. Oggi, con i File aperti, la testata dice
«notte» (il nome della cartella) e il titolo del topic sparisce (riquadro D12, a 1440 e 375).

#### Scenario: Titolo del topic con i file aperti
- **GIVEN** il topic «Rifinitura usabilità chat e sidebar» legato alla cartella `notte`
- **WHEN** si apre il pannello dei file
- **THEN** la testata mostra ancora «Rifinitura usabilità chat e sidebar»
- **AND** «notte» compare come segmento del breadcrumb

### Requirement: LAYOUT-USAB-08 — Nelle righe della sidebar l'ora sta sulla riga del titolo

Nelle righe della sidebar l'ora relativa («ora», «7 min fa») SHALL stare sulla stessa linea di base
del titolo, allineata a destra.

#### Scenario: Ora allineata
- **GIVEN** una riga della sidebar con titolo e anteprima
- **WHEN** la riga è mostrata
- **THEN** la linea di base dell'ora coincide con quella del titolo entro 1 px

### Requirement: LAYOUT-USAB-09 — Un sotto-argomento sta sotto il suo genitore nella sidebar

Un topic con un genitore SHALL comparire nella sidebar sotto il genitore, rientrato di un passo (salvo
quando è legato a un progetto diverso da quello del genitore: allora resta nel suo), con
il genitore che mostra quanti figli ha, anche quando il figlio non è legato allo stesso progetto. Oggi
il sotto-argomento compare come riga autonoma, staccata dal genitore (riquadro D15).

#### Scenario: Figlio sotto il genitore
- **GIVEN** il topic «Testata del turno» con genitore «Rifinitura usabilità chat e sidebar»
- **WHEN** la sidebar è mostrata e il genitore è aperto (chiuso in partenza, come ogni fisarmonica di figli: SUBAGENT-21)
- **THEN** «Testata del turno» compare subito sotto il genitore, rientrato
- **AND** il genitore mostra 1 figlio

#### Scenario: A genitore chiuso lo stato dei figli si vede
- **GIVEN** un genitore chiuso con un figlio che aspetta una risposta, uno non letto e uno al lavoro
- **WHEN** la sidebar è mostrata
- **THEN** la riga del genitore porta il colore dello stato più urgente (attesa, poi errore, poi non letto) e il segno di lavoro
- **AND** il numerino dice «sotto-argomenti», non «sotto-agenti»

#### Scenario: Nessuna chat visibile sparisce
- **GIVEN** un figlio fissato, uno il cui genitore sta in un altro progetto, e due chat genitore l'una dell'altra
- **WHEN** la sidebar è mostrata
- **THEN** il figlio fissato ha la sua tessera, il figlio dell'altro progetto resta nel suo, e le due chat in ciclo restano due righe

### Requirement: LAYOUT-USAB-10 — La tab della board di un progetto mostra i numeri per stato

La tab della board di un progetto, in barra e in sidebar, SHALL mostrare quando c'è spazio le card
per stato (da fare, in lavorazione, in review) con i colori della board globale; senza spazio i
numeri SHALL tornare nel tooltip dello slot (TABSLOT-02), mai sotto la larghezza minima del titolo.
Oggi la tab ha solo un numero nello slot e la riga in sidebar un totale «7» (riquadro P14).

#### Scenario: Numeri per stato con spazio
- **GIVEN** la board del progetto «topics-app» con 4 card da fare, 2 in lavorazione e 1 in review
- **WHEN** la sua tab è aperta da sola nella barra a 1440 px
- **THEN** la tab mostra «4», «2» e «1» con i colori degli stati della board globale, e ogni numero ha un tooltip con il nome dello stato
- **AND** la riga della board del progetto nella sidebar mostra gli stessi tre numeri

#### Scenario: Numeri che tornano nello slot
- **GIVEN** la stessa tab con dieci tab accanto, a 375 px
- **WHEN** lo spazio non basta per i tre numeri
- **THEN** i numeri spariscono dalla tab, il titolo resta alla sua larghezza minima e i conteggi si leggono nel tooltip dello slot

### Requirement: LAYOUT-USAB-11 — Il conteggio di una colonna filtrata dice che è filtrato

Con un filtro attivo («Per te») il conteggio di una colonna della board SHALL dire quante card
mostra e quante ne ha la colonna (es. «0 di 4»), con un tooltip che nomina il filtro. Oggi la
colonna «Todo» dice «0» mentre il progetto ha 4 card da fare (riquadro D16).

#### Scenario: Colonna vuota per il filtro
- **GIVEN** la board del progetto con 4 card da fare, nessuna assegnata a te, e il filtro «Per te» attivo
- **WHEN** la board è mostrata a 1440 px
- **THEN** l'intestazione di «Todo» mostra «0 di 4» e il tooltip nomina il filtro «Per te»

### Requirement: LAYOUT-USAB-12 — A 375 i filtri della board non sono tagliati al bordo

A 375 px la barra dei filtri della board SHALL andare a capo o scorrere con un'indicazione visibile,
senza tagliare un'etichetta a metà al bordo destro. Oggi il filtro «Progetto» si legge «Proge…»
(riquadro D17).

#### Scenario: Filtri interi a 375
- **GIVEN** la board di un progetto aperta a 375 px
- **WHEN** la barra dei filtri è mostrata
- **THEN** ogni filtro è intero dentro la larghezza della pagina oppure la barra scorre e mostra che c'è altro a destra

### Requirement: LAYOUT-USAB-13 — La riga di un progetto ha un raggio solo, aperta o chiusa

Nella sidebar il riquadro di un progetto SHALL avere lo stesso raggio da aperto e da chiuso, quello delle righe (8 px).

#### Scenario: aprire un progetto non cambia l'angolo
- **WHEN** chi usa l'app apre un progetto nella sidebar e poi lo richiude
- **THEN** il raggio misurato del riquadro è 8 px in tutti e due gli stati
