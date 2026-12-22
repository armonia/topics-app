### Requirement: CTX-STABLE-02 — Il contesto condiviso sta nel prefisso in cache del motore nativo

Per il motore nativo le regole utente, l'elenco skill, l'indice di memoria e i file di progetto
SHALL viaggiare nel prompt di sistema, dentro il blocco che porta `cache_control`, e non nel
messaggio utente. Il testo che cambia da una chat all'altra (la frase col worktree, piano,
obiettivo, memoria del topic) SHALL restare nel messaggio. Gli slot inline restano deduplicati;
quello condiviso parte intero a ogni turno, anche dopo la ripresa dal database.

#### Scenario: Due chat sullo stesso progetto

- **GIVEN** due chat native sullo stesso progetto
- **WHEN** ognuna manda il primo messaggio
- **THEN** il prompt di sistema è identico byte per byte ed è marcato per la cache
- **AND** nessuno dei documenti condivisi compare nei messaggi

#### Scenario: Ripresa dopo un riavvio

- **GIVEN** una sessione ricostruita dalle righe del database
- **WHEN** parte il turno successivo
- **THEN** il prompt di sistema porta di nuovo il contesto condiviso

#### Scenario: Un invio senza contesto

- **GIVEN** una sessione viva che ha già il contesto condiviso
- **WHEN** arriva un invio che non lo porta, come `/compact`
- **THEN** il prefisso resta quello del turno precedente
