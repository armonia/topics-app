### Requirement: TEXTSCROLL-01 — Un testo tagliato scorre quando ci si ferma sopra

Quando il puntatore resta fermo circa 500 ms su una riga di testo tagliata, o in un punto
qualsiasi della riga che la contiene, il testo SHALL scorrere a velocità costante (circa
40 px al secondo) fino in fondo e fermarsi lì; all'uscita SHALL tornare all'inizio con un
solo movimento. Mentre scorre SHALL esserci un bordo sfumato al posto dei puntini, e NON
SHALL esserci un suggerimento: se il suggerimento dice altro, SHALL arrivare a
scorrimento finito. Le righe di testo di una stessa riga (il nome e la seconda riga) SHALL partire insieme, da
qualunque punto della riga, alla stessa velocità, e tornare insieme.
La riga, le icone e i chip accanto NON SHALL muoversi né cambiare
misura, e clic e trascinamento SHALL funzionare come prima. Un testo tagliato su più
righe, una riga che contiene un'icona e chi ha chiesto meno movimento SHALL avere il
suggerimento col testo intero. A riposo NON SHALL esserci misure né osservatori.

#### Scenario: un nome lungo nella barra laterale
- **GIVEN** una chat dal nome più lungo della colonna
- **WHEN** il puntatore si ferma in un punto qualsiasi della sua riga
- **THEN** il nome SHALL scorrere fino in fondo, e all'uscita SHALL tornare all'inizio

#### Scenario: nome e seconda riga tagliati tutti e due
- **GIVEN** una chat col nome e l'anteprima più lunghi della colonna
- **WHEN** il puntatore si ferma sul nome, sulla seconda riga o sul segno dello stato
- **THEN** i due testi SHALL partire nello stesso istante e scorrere alla stessa velocità

#### Scenario: meno movimento
- **GIVEN** il movimento ridotto attivo
- **WHEN** il puntatore si ferma su una riga tagliata
- **THEN** il testo NON SHALL scorrere e SHALL comparire il suggerimento col testo intero
