### Requirement: LAYOUT-46 — Il nome del progetto vince la riga

Sulla riga di un progetto il nome SHALL leggersi intero finché c'è spazio da
cedergli. SHALL cedere per prima la quota con i segni del programma esterno, poi
l'ora; ciascuna SHALL esserci intera o non esserci, mai tagliata. SHALL restare
sempre il tastino Board, le domande e i non letti. Ciò che ha ceduto SHALL
leggersi nel suggerimento del nome e nel menu del progetto. Decide il CSS, senza
misure in JavaScript, e al passaggio del puntatore il nome e il tastino NON SHALL
spostarsi; né SHALL spostarsi quando un numero arriva o viene letto: il nome tiene
sempre la larghezza di quando è acceso. I nomi letti ad alta voce della riga SHALL essere nella lingua dell'app.

In coda a ogni riga (progetto, chat, terminale, pagina) SHALL esserci il conto e
poi l'ora, con l'ora a filo destro; senza l'ora il conto SHALL prendere il suo
posto. Sul telefono la coda SHALL avere una larghezza sola, così i comandi stanno
in una colonna su tutte le righe. Un'età SHALL scriversi con lo spazio («5 min
fa», «3 h fa»), da una funzione sola (`ageText`).

#### Scenario: sette nomi veri, a 256 e a 390 px
- **GIVEN** sette progetti con quota, ora, una card in review e due non letti
- **THEN** ogni nome è intero, e quota e ora sono ciascuna intera o assente
- **AND** un nome corto le mostra entrambe

#### Scenario: il numero va e viene
- **GIVEN** una riga di progetto col suo numero, e il nome in grassetto
- **WHEN** la chat viene letta, o ne finisce un'altra
- **THEN** nome e tastino Board restano dov'erano, al decimo di pixel
