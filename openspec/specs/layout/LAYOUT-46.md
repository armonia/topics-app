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

AL PASSAGGIO DEL MOUSE NIENTE SI SPOSTA, E UN COMANDO NON STA MAI SOPRA UNA PILLOLA: chi va a premerne una non deve chiudere
la riga. Su una riga con pillole il cerchio che chiude SHALL stare subito prima di loro: al posto dei puntini di chi lavora, che
non aprono niente e si spengono finché c'è; sulla fine del nome, che sfuma; oppure, dopo un numero colorato, in una corsia sua,
riservata anche a riposo. Ogni pillola, compreso il numero colorato, resta in vista e si preme per intero. Senza pillole SHALL stare in fondo, al posto dell'orario; se
il nome è lungo e in fondo c'è il numero colorato, subito prima del numero, sulla fine del nome, senza togliergli lettere a riposo. «Ferma», su
un turno al lavoro, SHALL prendere il posto dei puntini, e il cerchio la corsia. Il «+» di un progetto
aperto SHALL comparire subito prima del cerchio, con la stessa regola; su uno chiuso, e col dito, «Nuova tab» SHALL stare nel menu della riga. Una cartella non ha
comandi e non ha corsia. Dalla tastiera i comandi SHALL comparire allo stesso modo, e Invio su una pillola SHALL aprire ciò che
la pillola apre, non la riga. Il fuoco lasciato da un clic NON SHALL tenerli accesi. Col dito il cerchio è solo sulla riga
davanti, dopo l'ultima pillola, e nemmeno lì la copre.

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
- **THEN** nome, segno e pillole restano dove sono e in vista, e il cerchio sta prima delle pillole, mai sopra una di loro
