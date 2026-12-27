### Requirement: KEYBOARD-04 — In orizzontale sul telefono il campo viene prima

Con meno di 240 px liberi sopra la tastiera la riga di comandi sotto il campo SHALL lasciare
il posto, e il campo SHALL prendere quello che resta sotto la testata, mai meno di una riga
(44 px), con la riga del cursore in vista.

#### Scenario: otto righe col telefono girato
- **GIVEN** un telefono in orizzontale con 126 px liberi sopra la tastiera
- **WHEN** scrivo otto righe
- **THEN** il campo sta fra la testata e la tastiera e si vede la riga che sto scrivendo
