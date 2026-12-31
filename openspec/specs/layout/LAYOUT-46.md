### Requirement: LAYOUT-46 — Il nome del progetto vince la riga

Sulla riga di un progetto il nome SHALL leggersi intero finché c'è spazio da
cedergli. La quota del progetto NON SHALL stare sulla riga: si legge nel suggerimento
del nome e nel menu. I segni del progetto (in pausa, ciò che dice il programma
esterno, lo spillo, «aperto in un'altra finestra») SHALL cedere al nome, ciascuno intero o assente, mai tagliato;
così le pillole, una alla volta, tranne quella che resta sempre. SHALL restare sempre anche il segno dello stato, che
sta subito dopo il nome (LAYOUT-47). L'orario NON SHALL prendere spazio: compare solo dove non ci sono pillole ed esce prima del nome.
Decide il CSS, senza misure in JavaScript. Il nome NON SHALL cambiare posto quando uno stato arriva o viene letto. Fra
l'ultima lettera e ciò che segue il nome SHALL restare almeno 6 px, anche quando il nome è tagliato dai puntini. I nomi letti
ad alta voce della riga SHALL essere nella lingua dell'app.

AL PASSAGGIO DEL MOUSE NIENTE SI SPOSTA E NIENTE SI ACCORCIA. Il cerchio che chiude SHALL comparire in fondo alla riga, dove finisce
l'orario o l'ultima pillola: quella SHALL spegnersi finché il cerchio c'è, e tornare quando il puntatore va via. Con due
comandi (un turno da fermare) si spengono le ultime due. Una cartella non ha comandi e le sue pillole restano. Ciò che
quella pillola apre SHALL essere anche nel menu della riga: la board di un progetto è la voce «Board di …». Il «+» di un
progetto aperto SHALL comparire subito prima delle pillole, e la fine del nome che ci arriva sotto SHALL sfumare. Dalla
tastiera i comandi SHALL comparire allo stesso modo; se il fuoco è su una pillola, quella SHALL restare in vista, il
cerchio aspettare, e Invio SHALL aprire ciò che la pillola apre, non la riga. Il fuoco lasciato da un clic NON SHALL tenerli accesi.

Un'età SHALL scriversi con lo spazio («5 min», «3 h»), da una funzione sola (`ageText`).

#### Scenario: sette nomi veri, a 256 e a 390 px
- **GIVEN** sette progetti con una quota, una card in review e una chat da leggere
- **THEN** ogni nome è intero, con le pillole e il segno, e nessuna riga dice la quota

#### Scenario: lo stato va e viene
- **GIVEN** una riga di progetto col segno «da leggere», e il nome in grassetto
- **WHEN** la chat viene letta, o ne finisce un'altra
- **THEN** il nome comincia dov'era e le pillole restano dov'erano, al decimo di pixel

#### Scenario: un nome che arriva alle pillole
- **GIVEN** progetti in una cartella, ciascuno con una pillola, coi nomi sempre più lunghi
- **THEN** le pillole finiscono tutte sulla stessa verticale, e un nome è tagliato solo se arriva alla sua pillola
- **WHEN** il puntatore o il fuoco arriva sulla riga
- **THEN** nome, segno e pillole restano dove sono, l'ultima pillola è spenta e il cerchio è al suo posto
