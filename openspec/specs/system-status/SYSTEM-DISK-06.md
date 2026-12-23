### Requirement: SYSTEM-DISK-06 — Sotto soglia il guardiano del nodo toglie le copie offload ferme da 6 ore, dalla più vecchia

Con il disco del nodo sotto soglia il guardiano SHALL togliere le copie di lavoro in
`/srv/offload/w` senza processi dentro e senza nulla di scritto o creato da 6 ore, dalla
più vecchia, e SHALL fermarsi appena il disco torna sopra l'obiettivo. SHALL togliere la
copia intera, mai singoli file. Processi e scritture SHALL essere riletti subito prima
della rimozione. Se `du`, `find` o `df` falliscono, la copia SHALL restare. La creazione
SHALL contare quanto la scrittura, così un archivio appena estratto con date vecchie
resta; un hard link fatto altrove a un file della copia NON SHALL contare come scrittura.
Sopra soglia NON SHALL cambiare nulla.

#### Scenario: sotto soglia
- **GIVEN** copie ferme da 7 ore e da 5, una con un processo dentro, una con una misura che fallisce e una appena estratta con date vecchie
- **THEN** SHALL uscire solo quella ferma da 7 ore

#### Scenario: l'obiettivo è raggiunto
- **GIVEN** tre copie ferme
- **WHEN** dopo la prima rimozione il disco è sopra l'obiettivo
- **THEN** SHALL uscire solo la più vecchia

#### Scenario: sopra soglia
- **THEN** le copie condivise SHALL restare 7 giorni, come prima
