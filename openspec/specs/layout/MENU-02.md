### Requirement: MENU-02 — I livelli di un menu si aprono al passaggio, e da ognuno si torna indietro di uno

Una riga che ha un livello SHALL aprirlo di lato quando il puntatore ci si ferma
100 ms, o al clic, che lo fissa. Mentre il puntatore va verso il livello, dentro
il triangolo fra il punto in cui ha lasciato la riga e il bordo vicino del
livello, le righe che attraversa NON SHALL aprire il loro; dopo 300 ms senza
avvicinarsi la riga sotto il puntatore SHALL valere come scelta.

Freccia destra, Invio e Spazio SHALL entrare nel livello; freccia sinistra ed Esc
SHALL tornare indietro di UNO e rendere il fuoco alla riga da cui si era partiti.
In un campo con del testo la freccia sinistra SHALL muovere il cursore.

Dove il livello non entra da nessuno dei due lati, e sul telefono, SHALL prendere
il posto delle righe dentro lo stesso pannello, alla stessa larghezza, con
«‹ Titolo» sempre in vista; lì SHALL aprirsi solo con un gesto (clic, tocco,
tastiera), mai al passaggio. Tornando, la lista SHALL essere come la si era
lasciata, scorrimento compreso.

#### Scenario: in diagonale verso il livello
- **GIVEN** il livello Disposizione aperto al passaggio
- **WHEN** porto il puntatore verso la sua ultima voce passando sopra la riga Sposta
- **THEN** resta aperto Disposizione, e Sposta non si apre
- **WHEN** mi fermo su Sposta
- **THEN** si apre Sposta e Disposizione si chiude

#### Scenario: andata e ritorno da tastiera
- **WHEN** entro in Sposta con freccia destra e premo Esc
- **THEN** il menu è ancora aperto e il fuoco è sulla riga Sposta

#### Scenario: una finestra di 390 px
- **WHEN** apro Sposta dal menu di una chat
- **THEN** le voci lasciano il posto alla lista, il pannello è largo come prima e «‹ Sposta» riporta alle voci

#### Scenario: col dito, a 375 px
- **WHEN** tengo premuta una chat, tocco Sposta e poi «‹ Sposta»
- **THEN** il livello sta nel menu alla stessa larghezza, e il ritorno è un bersaglio di almeno 44 px

#### Scenario: un livello sopra una pagina web nella app desktop
- **GIVEN** una scheda del browser accanto alla colonna, dipinta dalla vista nativa
- **WHEN** un livello di lato la attraversa
- **THEN** la vista si fa da parte e il livello si vede; chiuso il livello, la pagina torna
