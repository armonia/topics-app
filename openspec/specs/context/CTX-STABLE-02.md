### Requirement: CTX-STABLE-02 — Il contesto condiviso sta nel prefisso in cache del motore nativo

Per il motore nativo le regole utente, l'elenco skill, l'indice di memoria e i file di progetto
SHALL viaggiare nel prompt di sistema, dentro il blocco che porta `cache_control`, e non nel
messaggio utente. Il testo che cambia da una chat all'altra (la frase col worktree, piano,
obiettivo, memoria del topic) SHALL restare nel messaggio. Il contesto condiviso nel prompt di
sistema SHALL restare quello con cui la conversazione è partita: un documento cambiato o tolto
viaggia nel messaggio, col dedup per slot. La copia si rifissa solo quando la cronologia viene
ricostruita (sessione ricostruita dal database, riavvio): una compattazione la tiene, e dopo di
essa un documento già corretto in un messaggio viaggia di nuovo nella versione attuale. Un turno
di ripresa senza contesto (lean) non la tocca e non dichiara ritirato nulla. Se la copia non c'è
più (riavvio, sessione uscita dalla memoria) il turno lean SHALL portare il contesto intero.
La memoria di ciò che è stato inviato SHALL tenere le chat usate più di recente; una chat uscita da
quella memoria che riprende SHALL ricevere nel messaggio la versione attuale dei documenti che le
erano già stati corretti.

#### Scenario: Due chat sullo stesso progetto

- **GIVEN** due chat native sullo stesso progetto
- **WHEN** ognuna manda il primo messaggio
- **THEN** il prompt di sistema è identico byte per byte ed è marcato per la cache
- **AND** nessuno dei documenti condivisi compare nei messaggi

#### Scenario: Un documento cambia a chat aperta

- **GIVEN** una chat nativa che ha già mandato il primo messaggio
- **WHEN** l'indice di memoria cambia e parte il turno successivo
- **THEN** il prompt di sistema è identico byte per byte al precedente
- **AND** il nuovo indice viaggia nel messaggio, una volta sola

#### Scenario: Ripresa dopo un riavvio

- **GIVEN** una sessione ricostruita dalle righe del database
- **WHEN** parte il turno successivo
- **THEN** il prompt di sistema porta di nuovo il contesto condiviso

#### Scenario: Un invio senza contesto

- **GIVEN** una sessione viva che ha già il contesto condiviso
- **WHEN** arriva un invio che non lo porta, come `/compact`
- **THEN** il prefisso resta quello del turno precedente

#### Scenario: Compattazione e poi ripresa di una card

- **GIVEN** una chat nativa che ha compattato la cronologia
- **WHEN** parte un turno di ripresa senza contesto
- **THEN** il prompt di sistema è identico byte per byte a quello di prima
- **AND** nessun documento è dichiarato ritirato

#### Scenario: Un documento cambia due volte attorno a una compattazione

- **GIVEN** un documento corretto in un messaggio (B) e cambiato ancora (C) mentre il turno compatta
- **WHEN** parte il turno successivo
- **THEN** il messaggio porta C e il prompt di sistema resta quello di partenza

#### Scenario: Più chat di quante la memoria degli invii ne tenga

- **GIVEN** una chat con un documento corretto in un messaggio (B) che continua a lavorare
- **WHEN** nel frattempo passano più di 256 altre chat e il documento cambia (C)
- **THEN** il messaggio porta C e il prompt di sistema resta quello di partenza

#### Scenario: Una card ferma da più di un'ora riprende

- **GIVEN** una chat nativa la cui sessione è uscita dalla memoria, o un server riavviato
- **WHEN** il dispatcher la riprende con un turno lean
- **THEN** il prompt di sistema porta le regole, le skill, la memoria e i file di progetto

#### Scenario: Una chat dimenticata riprende

- **GIVEN** una chat con un documento corretto in un messaggio (B), ferma mentre ne passano più di 256
- **WHEN** il documento cambia (C) e la chat riprende, anche con un turno lean prima
- **THEN** C viaggia nel messaggio, dopo ogni versione precedente
