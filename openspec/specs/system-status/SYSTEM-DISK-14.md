### Requirement: SYSTEM-DISK-14 — Il guardiano del nodo tiene sotto controllo il Cestino di Topics e vede ogni nome nei cestini di offload

Topics sposta nel Cestino del suo utente le cartelle delle card chiuse, e su Linux nessuno lo svuota. Una volta al
giorno il guardiano del nodo SHALL unire in hard link i file uguali del Cestino, senza cambiarne il contenuto, e
SHALL togliere le voci buttate da almeno 14 giorni, contati dalla data scritta nel Cestino, insieme alla loro scheda.
Una voce senza data leggibile SHALL restare.

Dai cestini di offload SHALL togliere le voci messe lì da oltre 2 giorni (2 ore sotto soglia), contando da quando sono
state spostate e non da quando erano state scritte, anche se il nome comincia con un punto. Con `NODE_DISK_DRY=1` NON
SHALL togliere né unire nulla.

#### Scenario: il Cestino di Topics
- **GIVEN** tre voci con un file uguale: una buttata da 15 giorni, una da 13, una senza data
- **WHEN** gira il guardiano
- **THEN** SHALL uscire solo quella di 15 giorni, e le altre due SHALL avere una copia sola del file uguale

#### Scenario: un cestino di offload
- **GIVEN** una voce vecchia il cui nome comincia con un punto, e una cartella scritta 9 giorni fa ma spostata lì adesso
- **THEN** SHALL uscire la prima e restare la seconda
