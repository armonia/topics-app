### Requirement: LAYOUT-TABS-01: Ogni tab è larga quanto il suo nome

Su desktop una tab SHALL essere larga quanto serve al suo nome intero, fra 96 e
320 px (una tab browser almeno 200, una board 190). Un nome più lungo SHALL
crescere oltre i 320, fino a 480 px, con lo spazio che nella fila avanza: se non
basta per tutti i nomi lunghi, crescono insieme fino a una larghezza comune. Una
tab aperta accanto SHALL riprendersi per prima quello spazio; finché ne avanza, le
altre NON SHALL muoversi, né all'apertura né alla chiusura, e quando finisce
SHALL cedere solo i nomi oltre i 320. Quando le tab non ci stanno nemmeno a 320
SHALL stringersi insieme togliendo spazio prima ai nomi più lunghi: un nome corto
NON SHALL essere tagliato finché uno più lungo può ancora cedere. Fra quelle che
cedono, SHALL perderne di più quella usata meno di recente.

NESSUNA SHALL scendere sotto i 144 px (o sotto il suo nome intero, se è più
corto): ci stanno le prime due parole di quasi ogni nome. In una fila più stretta
di 600 px il minimo SHALL essere 96: icona, inizio del nome e posto del segnale, mai la
sola lettera, e un numero di domande tiene la larghezza che gli serve
(`LAYOUT-TABS-02`). Un riquadro di 340 px ne mostra così tre e non due. Quando non bastano, la
fila SHALL scorrere di lato, anche con la rotella di un mouse, e la tab in primo
piano SHALL restare in vista; chi ha fatto scorrere la fila a mano NON SHALL
essere riportato indietro finché non cambia tab. Perché: a venti tab le
iniziali, tutte dello stesso colore, non dicevano più quale chat fosse quale.
Cambiare tab NON SHALL cambiare le larghezze, e nemmeno il passaggio del
puntatore. Sul telefono
le larghezze restano quelle di `LAYOUT-42`.

Una chat che riceve il suo nome SHALL prenderne subito la larghezza: capita poche
volte nella sua vita. Il titolo di una pagina web o di un terminale, che cambia da
solo di continuo, NON SHALL cambiare la larghezza di nessuna tab: più lungo si
tronca con i puntini, più corto lascia lo spazio. Le larghezze SHALL ricalcolarsi quando si apre, si
chiude o si sposta una tab e quando la barra cambia larghezza; quando è la
persona a rinominare una tab, SHALL ricalcolarsi subito. Il testo provvisorio di
una tab che sta ancora caricando il suo nome non conta come titolo.

#### Scenario: tre nomi di lunghezza diversa
- **GIVEN** tre chat con nomi di lunghezza diversa in una barra larga
- **THEN** le tre tab hanno larghezze diverse e nessun nome che ci starebbe è tagliato

#### Scenario: un nome lungo con mezza fila vuota
- **GIVEN** due tab a 1440 px, una col nome di 110 caratteri
- **THEN** il nome si legge intero
- **WHEN** si aprono altre tab finché lo spazio finisce
- **THEN** si accorcia solo quel nome, senza scatti, e gli altri restano fermi

#### Scenario: la barra si riempie
- **GIVEN** più tab di quante ne stiano al loro nome intero
- **THEN** si stringono insieme, e quella usata meno di recente è la più stretta a parità di nome

#### Scenario: venti chat in una finestra da 1024
- **GIVEN** venti tab a 1024 px
- **THEN** ognuna è larga almeno 144 px col suo nome scritto, nessuna è un quadratino, e la fila scorre fino all'ultima
- **WHEN** la persona la fa scorrere e una domanda arriva in una tab fuori vista
- **THEN** la fila resta dov'è

#### Scenario: un riquadro stretto
- **GIVEN** un riquadro di 340 px con sei tab
- **THEN** se ne vedono almeno tre, ognuna con l'icona e l'inizio del nome, e la fila scorre fino all'ultima
- **WHEN** la fila arriva a 600 px
- **THEN** nessuna tab è più stretta di 144 px, o del suo nome intero

#### Scenario: un nome corto fra nomi lunghi
- **GIVEN** una barra stretta con nomi corti e lunghi
- **THEN** i lunghi si stringono e i corti restano interi

#### Scenario: il puntatore passa sulle tab
- **WHEN** il puntatore passa su ogni tab
- **THEN** nessuna larghezza cambia

#### Scenario: una chat nuova riceve il nome
- **GIVEN** una chat appena aperta, con la tab larga quanto il testo provvisorio
- **WHEN** la chat riceve il suo nome, più lungo
- **THEN** la tab si allarga e il nome si legge intero, se nella barra c'è posto

#### Scenario: il titolo di una pagina web cambia da solo
- **GIVEN** più tab, in una barra larga o stretta
- **WHEN** il titolo di una pagina passa da 130 a 300 px senza che la persona la rinomini
- **THEN** nessuna larghezza cambia e il titolo è troncato con i puntini
- **AND** chiudendo un'altra tab le larghezze si ricalcolano sul titolo nuovo

#### Scenario: la persona rinomina una tab
- **WHEN** la persona dà a una tab un nome più lungo
- **THEN** la tab prende subito la larghezza del nome nuovo

#### Scenario: il divisore fra due pannelli si muove
- **WHEN** la persona trascina il divisore e la barra cambia larghezza a ogni movimento
- **THEN** le tab si stringono con la barra senza un ridisegno per movimento, nessun nome esce dalla sua tab, e al rilascio le larghezze sono quelle della barra ferma
