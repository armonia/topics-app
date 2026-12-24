### Requirement: SETPAGE-07 — Le copie di lavoro mostrano tre scelte e chiudono il resto in una riga

La sezione Copie di lavoro SHALL mostrare lo spazio libero da lasciare sul disco come
barra, col segno di quanto è libero adesso, le copie per progetto e dopo quanti giorni
un ramo è fermo. Le altre opzioni SHALL stare chiuse in «Pulizia e cartelle», che dice
quante sono; una ricerca o un indirizzo che porta a una di loro SHALL aprirla. Le frasi
che archiviano una chat e le cartelle cancellabili SHALL essere elenchi con «Aggiungi» e
una X per voce; una voce rifiutata dal server SHALL restare nel campo, col motivo.
Togliere l'ultima frase SHALL spegnere l'archiviazione, non riportare quelle di partenza.
Un valore trascinato SHALL arrivare al server quando si ferma, non a ogni passo.

#### Scenario: La ricerca apre la riga chiusa
- **GIVEN** «Pulizia e cartelle» chiusa
- **WHEN** cerco «cargo» e premo Invio
- **THEN** la riga si apre e «Build di Rust» è in vista ed evidenziata

#### Scenario: Una cartella rifiutata
- **GIVEN** nessuna cartella cancellabile
- **WHEN** aggiungo «/»
- **THEN** l'elenco resta vuoto, il campo tiene «/» e sotto c'è il motivo
