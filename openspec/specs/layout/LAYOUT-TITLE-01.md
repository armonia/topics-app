### Requirement: LAYOUT-TITLE-01 — Il titolo della finestra usa tutto lo spazio libero

Con le tab di lato il titolo di una cella SHALL essere largo quanto il suo nome,
fino a tutto lo spazio fra il bordo sinistro e i comandi a destra, che NON SHALL
spostarsi. Una pane browser tiene 300 px, una board 190. L'altezza SHALL restare
34 px a ogni larghezza. Quando lo spazio non basta SHALL accorciarsi prima ciò
che sta a sinistra (il progetto fino alla sola icona, poi la chat madre o la
cartella) e per ultimo il nome, su una riga coi puntini. In una cella sotto i
320 px i livelli prima del nome NON SHALL esserci: restano nella colonna.

Ciò che è tagliato si legge intero: col mouse nel suggerimento di quel pezzo, col
dito tenendo premuto il titolo, in cima al foglio che si apre.

Sul telefono il nome va a capo fino a due righe (`MOBILE-CHROME-15`), sta a 6 px
dal bottone che apre la colonna, e il progetto è la sua sola icona.

#### Scenario: un nome lungo in una finestra larga
- **GIVEN** una chat col nome di 120 caratteri a 1440 e 3440 px
- **THEN** il titolo mostra il nome intero, e i comandi stanno dove stanno con un nome di 5 caratteri

#### Scenario: due pannelli affiancati
- **GIVEN** una chat di un progetto col nome lungo in una di due celle
- **WHEN** il nome non ci sta
- **THEN** il progetto è già ridotto alla sua icona, e solo allora il nome finisce coi puntini
