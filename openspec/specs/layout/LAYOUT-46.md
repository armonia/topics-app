### Requirement: LAYOUT-46 — Il nome del progetto vince la riga

Sulla riga di un progetto il nome SHALL leggersi intero finché c'è spazio da
cedergli. La quota del progetto NON SHALL stare sulla riga: si legge nel suggerimento
del nome e nel menu. I segni del progetto (in pausa, ciò che dice il programma
esterno, lo spillo, «aperto in un'altra finestra») SHALL cedere al nome, ciascuno intero o assente, mai tagliato.
SHALL restare sempre la prima pillola dei conti e il segno dello stato (LAYOUT-47); l'orario esce prima del nome. Col mouse
anche lo spazio vuoto in fondo alla riga SHALL cedere al nome, fino a quello del cerchio che chiude (una cartella non ha
comandi e lo cede tutto): dove il nome ci sta, le pillole SHALL restare in una colonna sola. Il «+» di un progetto
aperto SHALL comparire subito prima delle pillole e il cerchio in fondo; se lì il nome arriva alle pillole, SHALL
accorciarsi lui, e le pillole restano ferme. Decide il CSS, senza misure in JavaScript, e per il resto al passaggio del puntatore il nome e le pillole NON SHALL
spostarsi; né SHALL spostarsi quando uno stato arriva o viene letto: il nome tiene
sempre la larghezza di quando è acceso. Fra l'ultima lettera e il primo segno dopo il nome SHALL restare
almeno 6 px, anche quando il nome è tagliato dai puntini. I nomi letti ad alta voce della riga SHALL essere nella lingua dell'app.

In coda a ogni riga SHALL esserci il segno del suo stato e poi il tempo, a filo
destro (LAYOUT-47). Un'età SHALL scriversi con lo spazio («5 min»,
«3 h»), da una funzione sola (`ageText`).

#### Scenario: sette nomi veri, a 256 e a 390 px
- **GIVEN** sette progetti con una quota, una card in review e una chat da leggere
- **THEN** ogni nome è intero, con le pillole e il segno, e nessuna riga dice la quota

#### Scenario: lo stato va e viene
- **GIVEN** una riga di progetto col segno «da leggere», e il nome in grassetto
- **WHEN** la chat viene letta, o ne finisce un'altra
- **THEN** il nome resta dov'era, al decimo di pixel

#### Scenario: un nome che sta intero solo nello spazio in fondo
- **GIVEN** un progetto in una cartella, con una pillola, il cui nome è più lungo del posto prima della colonna delle pillole
- **THEN** il nome si legge intero e la sua pillola si sposta a destra di quanto serve
- **WHEN** il puntatore o il fuoco arriva sulla riga
- **THEN** la pillola resta dov'è, e nessun comando copre la pillola o il nome
