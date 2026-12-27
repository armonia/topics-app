### Requirement: SYSTEM-DISK-10 — Il guardiano del nodo toglie le compilazioni lasciate fuori dalle copie offload

Il guardiano del disco del nodo SHALL togliere, anche sopra la soglia, i `target` di Cargo
rimasti sotto `/srv/offload` fuori dalle copie di lavoro, quando nulla vi è scritto da 24 ore e nessun processo lavora nella
cartella che lo contiene. NON SHALL togliere sorgenti, risultati, registri o `node_modules`. SHALL trattare ogni
cartella `cestino*` come il cestino, e togliere la cache di build più vecchia di un giorno del Docker
rootless degli utenti dei runner, senza toccare immagini e volumi.

#### Scenario: un lavoro finito lascia la sua compilazione
- **GIVEN** un `target` di Cargo sotto la cartella di un lavoro, fermo da 25 ore
- **WHEN** gira il guardiano
- **THEN** il `target` viene tolto e i sorgenti e i risultati del lavoro restano

L'installazione sul nodo Topics SHALL spegnere la compilazione incrementale e ridurre i simboli di debug alle righe nelle build di sviluppo dell'utente `topics`, senza sovrascrivere una configurazione di Cargo già presente.
