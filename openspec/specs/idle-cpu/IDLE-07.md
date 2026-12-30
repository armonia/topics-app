### Requirement: IDLE-07 - Mentre degli agenti lavorano, la finestra non lavora a vuoto

Un indicatore di lavoro assestato e sotto i 24px avanza al massimo 30 volte al secondo: l'orologio comune
NON SHALL chiedere i fotogrammi in cui nessun indicatore avanza, perché il motore impagina e compone anche
un fotogramma in cui non si disegna niente. Un passo che lascia l'immagine uguale a quella già dipinta NON
SHALL ridipingerla. Ritmo, forme e colori SHALL restare quelli di prima.

Un movimento del mouse NON SHALL obbligare il motore ad aggiornare stile e impaginazione per cercare un
suggerimento che lì non può esserci, né percorrere tutta la pagina con un selettore.

Un elemento montato in ogni riga e in ogni scheda per un segno che adesso non c'è (la brina di una sessione
congelata) NON SHALL contare fra gli strati della finestra.

#### Scenario: otto indicatori assestati
- **GIVEN** otto indicatori da 12px assestati su uno schermo a 60 Hz
- **WHEN** passano due secondi
- **THEN** i fotogrammi chiesti SHALL essere tanti quanti i passi, negli stessi istanti di prima

#### Scenario: un passo che non cambia l'immagine
- **GIVEN** un indicatore sui pixel interi
- **WHEN** un passo non sposta nessun quadrato di un pixel e non ne cambia la luce
- **THEN** la tela NON SHALL essere ridipinta

#### Scenario: il mouse passa su un elemento senza comandi spenti
- **GIVEN** un elemento senza suggerimento e che non è il genitore di un comando disattivato
- **WHEN** il puntatore ci entra
- **THEN** NON SHALL partire nessuna ricerca dell'elemento sotto il puntatore

#### Scenario: nessuna sessione congelata
- **GIVEN** righe, schede e card senza brina
- **THEN** i due elementi della brina SHALL stare fuori dal disegno
- **AND** al gelo SHALL tornare, e restare fino alla fine dello scioglimento
